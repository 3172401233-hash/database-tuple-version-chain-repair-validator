// 每个快照的 MVCC 可见链遍历，支持 canonical 与故障 last-marker 两种策略。

import { REASON, DIRECT_TIP_REASON } from "./strings.js";
import { xactDecision } from "./status.js";

function creatorGate(snapshot, statuses, xmin, policy) {
  const decision = xactDecision(statuses, xmin, policy, snapshot.atSeq);
  let reason;
  let visible;
  if (decision.decision === "aborted") {
    visible = false;
    reason = REASON.creatorAborted(xmin);
  } else if (decision.decision === "in-progress") {
    if (snapshot.xip.includes(xmin)) {
      visible = false;
      reason = REASON.creatorInXip(xmin);
    } else {
      visible = false;
      reason = REASON.creatorBeyondXmax(xmin);
    }
  } else {
    visible = true;
  }
  return { ...decision, visible, reason };
}

function deleterGate(snapshot, statuses, xmax, policy) {
  if (!xmax) {
    return {
      decision: null,
      conflict: false,
      gate: "none",
      visible: true,
      reason: REASON.tipNoXmax(),
      directReason: DIRECT_TIP_REASON.terminal,
    };
  }

  const decision = xactDecision(statuses, xmax, policy, snapshot.atSeq);
  if (decision.decision === "committed") {
    if (xmax < snapshot.xmin) {
      return {
        ...decision,
        gate: "committed",
        visible: false,
        reason: REASON.superseded(xmax),
      };
    }
    if (xmax >= snapshot.xmax) {
      return {
        ...decision,
        gate: "in-progress",
        visible: true,
        reason: REASON.tipInProgress(xmax),
        directReason: DIRECT_TIP_REASON.deleterInProgress,
      };
    }
    return {
      ...decision,
      gate: "committed",
      visible: false,
      reason: REASON.superseded(xmax),
    };
  }

  if (decision.decision === "aborted") {
    return {
      ...decision,
      gate: "aborted",
      visible: true,
      reason: REASON.tipAborted(xmax),
      directReason: DIRECT_TIP_REASON.deleterAborted,
    };
  }

  if (snapshot.xip.includes(xmax)) {
    return {
      ...decision,
      gate: "in-xip",
      visible: true,
      reason: REASON.tipInXip(xmax),
      directReason: DIRECT_TIP_REASON.deleterInXip,
    };
  }
  return {
    ...decision,
    gate: "in-progress",
    visible: true,
    reason: REASON.tipInProgress(xmax),
    directReason: DIRECT_TIP_REASON.deleterInProgress,
  };
}

function tupleState(tuple, vacuumEvents) {
  const reclaimedEvent = vacuumEvents.find((event) =>
    (event.reclaimed ?? []).some((record) => record.loc === tuple.loc)
  );
  const reclaimedBy = reclaimedEvent?.id ?? null;
  return {
    physicallyPresent: reclaimedBy === null,
    reclaimedBy,
  };
}

function stepEdge(edge) {
  return {
    toId: edge.toId,
    toLoc: edge.toLoc,
    state: edge.state,
    hot: edge.hot,
    targetReclaimed: edge.targetReclaimed,
  };
}

function fullStep({ tuple, edge, decision, reason, creator, deleter, vacuumEvents, policy }) {
  const state = tupleState(tuple, vacuumEvents);
  const step = {
    id: tuple.id,
    loc: tuple.loc,
    rowKey: tuple.rowKey,
    rel: tuple.rel,
    xmin: tuple.xmin,
    xmax: tuple.xmax,
    payload: tuple.payload,
    physicallyPresent: state.physicallyPresent,
    reclaimedBy: state.reclaimedBy,
    hotOnly: Boolean(tuple.hotOnly),
    decision,
    reason,
    creator: { decision: creator.decision, conflict: Boolean(creator.conflict) },
    edge: stepEdge(edge),
  };
  if (
    policy === "canonical" &&
    edge.state === "resolved" &&
    edge.targetReclaimed &&
    decision === "superseded-pass"
  ) {
    step.note = "后继槽位已被 vacuum 回收，逻辑链仍按 header 记录继续";
  }
  if (deleter) {
    const deleterEntry = {
      decision: deleter.decision,
      conflict: Boolean(deleter.conflict),
      gate: deleter.gate,
    };
    // 参考输出仅在存在 xmax（非 none）时携带 deleter 段。
    if (deleter.gate !== "none") step.deleter = deleterEntry;
  }
  return step;
}

function walkComponent(rootId, snapshot, ctx, policy) {
  const { edgeByFrom, tupleById, statuses, vacuumEvents } = ctx;
  const steps = [];
  let currentId = rootId;
  const visited = new Set();

  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const tuple = tupleById.get(currentId);
    const edge = edgeByFrom.get(currentId);
    const creator = creatorGate(snapshot, statuses, tuple.xmin, policy);

    if (!creator.visible) {
      steps.push(
        fullStep({
          tuple,
          edge,
          decision: "creator-not-visible",
          reason: creator.reason,
          creator,
          policy,
          vacuumEvents,
        })
      );
      return {
        rootId,
        steps,
        outcome:
          creator.decision === "aborted"
            ? "creator-aborted"
            : creator.reason.includes("in-xip")
              ? "creator-in-progress"
              : "creator-beyond-xmax",
        tipId: null,
        intact: true,
      };
    }

    const deleter = deleterGate(snapshot, statuses, tuple.xmax, policy);
    if (deleter.visible) {
      steps.push(
        fullStep({
          tuple,
          edge,
          decision: "visible-tip",
          reason: deleter.reason,
          creator,
          deleter,
          policy,
          vacuumEvents,
        })
      );
      return { rootId, steps, outcome: "visible", tipId: tuple.id, intact: true };
    }

    steps.push(
      fullStep({
        tuple,
        edge,
        decision: "superseded-pass",
        reason: deleter.reason,
        creator,
        deleter,
        policy,
        vacuumEvents,
      })
    );

    if (edge.state === "missing-target") {
      steps.push({
        id: tuple.id,
        decision: "broken-link",
        reason: REASON.brokenLink(edge.toLoc),
        edge: stepEdge(edge),
      });
      return { rootId, steps, outcome: "broken", tipId: null, intact: false };
    }
    currentId = edge.toId;
  }

  return { rootId, steps, outcome: "broken", tipId: null, intact: false };
}

function directTipsForRow(tuplesOfRow, snapshot, ctx, policy) {
  const { statuses } = ctx;
  const tips = [];
  for (const tuple of tuplesOfRow) {
    const creator = creatorGate(snapshot, statuses, tuple.xmin, policy);
    if (!creator.visible) continue;
    const deleter = deleterGate(snapshot, statuses, tuple.xmax, policy);
    if (deleter.visible) {
      tips.push({ id: tuple.id, loc: tuple.loc, reason: deleter.directReason });
    }
  }
  return tips;
}

export function analyzeSnapshot(snapshot, graph, statuses, vacuumEvents, policy, rowOrder = null) {
  const ctx = { ...graph, statuses, vacuumEvents };
  const chains = orderChains(graph.chains, rowOrder);
  const rows = chains.map((chain) => {
    const tuplesOfRow = chain.tupleIds.map((id) => graph.tupleById.get(id));
    const walks = chain.roots.map((rootId) =>
      walkComponent(rootId, snapshot, ctx, policy)
    );
    const directTips = directTipsForRow(tuplesOfRow, snapshot, ctx, policy);
    const visibleWalks = walks.filter((walk) => walk.outcome === "visible");
    let correctTipIds =
      policy === "last"
        ? Array.from(new Set(directTips.map((tip) => tip.id)))
        : Array.from(new Set(visibleWalks.map((walk) => walk.tipId)));
    // 同一版本身份的重复 header 只保留规范版本。
    const duplicateCopyIds = new Set(
      graph.duplicates.flatMap((duplicate) => duplicate.copyIds)
    );
    correctTipIds = correctTipIds.filter((id) => !duplicateCopyIds.has(id));
    return {
      rowKey: chain.rowKey,
      rel: chain.rel,
      walks,
      directTips,
      correctTipIds,
      correctTipId: correctTipIds[0] ?? null,
      primaryWalkTipId: visibleWalks[0]?.tipId ?? null,
      chainIntact: walks.every((walk) => walk.intact),
    };
  });

  return {
    id: snapshot.id,
    atSeq: snapshot.atSeq,
    xmin: snapshot.xmin,
    xmax: snapshot.xmax,
    xip: snapshot.xip,
    note: snapshot.note,
    policy,
    rows,
  };
}

function orderChains(chains, rowOrder) {
  if (!rowOrder) return chains;
  const rank = new Map(rowOrder.map((rowKey, index) => [rowKey, index]));
  return chains
    .slice()
    .sort((chainA, chainB) => rank.get(chainA.rowKey) - rank.get(chainB.rowKey));
}

export function analyzeAllSnapshots(input, graph, statuses) {
  const vacuumEvents = input.vacuumEvents ?? [];
  const rowOrder = input.meta?.rowOrder ?? null;
  const snapshots = (input.snapshots ?? []).map((snapshot) =>
    analyzeSnapshot(snapshot, graph, statuses, vacuumEvents, "canonical", rowOrder)
  );
  const buggySnapshots = (input.snapshots ?? []).map((snapshot) =>
    analyzeSnapshot(snapshot, graph, statuses, vacuumEvents, "last", rowOrder)
  );
  return { snapshots, buggySnapshots };
}
