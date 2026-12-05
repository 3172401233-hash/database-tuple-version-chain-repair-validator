// 异常汇总、孤立 tuple 识别与拓扑修复计划。

import { SEVERITY } from "./strings.js";

export function buildStatusConflicts(statuses) {
  const anomalies = [];
  for (const status of Object.values(statuses)) {
    if (!status.conflict) continue;
    anomalies.push({
      code: "status-conflict",
      severity: SEVERITY.critical,
      message: `xid=${status.xid} 同时存在 commit 与 abort 标记（canonical=${status.canonical}，observed-last=${status.observed}）；可疑后写标记 abort@${status.suspectMarker.seq}`,
      refs: {
        xid: status.xid,
        suspectMarker: status.suspectMarker,
        canonical: status.canonical,
        observed: status.observed,
      },
      kind: "contradictory-terminal-markers",
    });
  }
  return anomalies;
}

export function buildLateUndoAnomalies(statuses) {
  const anomalies = [];
  for (const status of Object.values(statuses)) {
    const lateUndo = status.lateUndo;
    if (!lateUndo) continue;
    anomalies.push({
      code: "late-undo-arrival",
      severity: SEVERITY.major,
      message: `xid=${status.xid} 的 undo 事件 seq=${lateUndo.seq} 延迟到 deliveredAt=${lateUndo.deliveredAt} 才到达维护管线`,
      refs: {
        xid: status.xid,
        seq: lateUndo.seq,
        deliveredAt: lateUndo.deliveredAt,
        type: "undo",
      },
      kind: "late-event",
    });
  }
  return anomalies;
}

export function buildVisibilityDivergences(canonicalSnapshots, buggySnapshots) {
  const divergences = [];
  const anomalies = [];
  for (const [index, canonicalSnapshot] of canonicalSnapshots.entries()) {
    const buggy = buggySnapshots[index];
    for (const canonicalRow of canonicalSnapshot.rows) {
      const buggyRow = buggy.rows.find((row) => row.rowKey === canonicalRow.rowKey);
      const correct = canonicalRow.correctTipIds;
      const buggyTips = buggyRow.correctTipIds;
      const falselyVisible = buggyTips.filter((id) => !correct.includes(id));
      const missingVisible = correct.filter((id) => !buggyTips.includes(id));
      if (falselyVisible.length === 0 && missingVisible.length === 0) continue;

      const divergence = {
        snapshotId: canonicalSnapshot.id,
        atSeq: canonicalSnapshot.atSeq,
        rowKey: canonicalRow.rowKey,
        correctTipIds: correct,
        buggyTipIds: buggyTips,
        falselyVisibleIds: falselyVisible,
        missingVisibleIds: missingVisible,
      };
      divergences.push(divergence);
      anomalies.push({
        code: "visibility-divergence",
        severity: SEVERITY.major,
        message: `快照 ${canonicalSnapshot.id} 行 ${canonicalRow.rowKey}：规范可见 ${correct.join(",")}，故障解析可见 ${buggyTips.join(",")}`,
        refs: {
          snapshotId: canonicalSnapshot.id,
          rowKey: canonicalRow.rowKey,
          atSeq: canonicalSnapshot.atSeq,
          correctTipIds: correct,
          buggyTipIds: buggyTips,
          falselyVisibleIds: falselyVisible,
          missingVisibleIds: missingVisible,
        },
        kind: "mvcc-divergence",
      });
    }
  }
  return { divergences, anomalies };
}

export function buildWronglyVisible(canonicalSnapshots, buggySnapshots, graph) {
  const records = [];
  for (const [index, canonicalSnapshot] of canonicalSnapshots.entries()) {
    const buggy = buggySnapshots[index];
    for (const canonicalRow of canonicalSnapshot.rows) {
      const buggyRow = buggy.rows.find((row) => row.rowKey === canonicalRow.rowKey);
      for (const tupleId of buggyRow.correctTipIds) {
        if (canonicalRow.correctTipIds.includes(tupleId)) continue;
        const tuple = graph.tupleById.get(tupleId);
        records.push({
          tupleId,
          loc: tuple.loc,
          rowKey: canonicalRow.rowKey,
          rel: canonicalRow.rel,
          snapshotId: canonicalSnapshot.id,
          atSeq: canonicalSnapshot.atSeq,
          reportedBy: "faulty-last-marker",
          correctTipIds: canonicalRow.correctTipIds,
          reason: `故障状态解析使 ${tupleId} 在快照 ${canonicalSnapshot.id} 中被误判为可见`,
        });
      }
    }
  }
  return records;
}

export function buildVacuumAnomalies(vacuumReports) {
  const anomalies = [];
  for (const report of vacuumReports) {
    for (const record of report.wronglyReclaimed) {
      anomalies.push({
        code: "vacuum-wrongly-reclaimed",
        severity: SEVERITY.critical,
        message: `${report.id} 在 atSeq=${report.atSeq} 回收了仍可达版本 ${record.tupleId}(${record.loc})，受保护快照 ${record.protectedBy.join(", ")} 仍以其为可见 tip`,
        refs: {
          vacuumId: report.id,
          tupleId: record.tupleId,
          loc: record.loc,
          snapshotIds: record.protectedBy,
        },
        kind: "wrong-reclaim",
      });
    }
    for (const candidate of report.blockedCandidates) {
      anomalies.push({
        code: "vacuum-blocked-candidate",
        severity: SEVERITY.minor,
        message: `${report.id} 时刻 ${candidate.id}(${candidate.loc}) 可回收但被阻塞: ${candidate.blockers.join("; ")}`,
        refs: {
          vacuumId: report.id,
          tupleId: candidate.id,
          blockers: candidate.blockers,
        },
      });
    }
  }
  return anomalies;
}

export function buildOrphans(input, graph, canonicalSnapshots, vacuumReports, statuses) {
  const orphans = [];

  for (const report of vacuumReports) {
    for (const record of report.wronglyReclaimed) {
      const tuple = graph.tupleById.get(record.tupleId);
      orphans.push({
        id: tuple.id,
        loc: tuple.loc,
        rowKey: tuple.rowKey,
        rel: tuple.rel,
        kind: "wrongly-reclaimed-version",
        severity: SEVERITY.critical,
        status: "open",
        reason: `vacuum ${report.id} 回收了仍被快照 ${record.protectedBy.slice().sort().join(", ")} 当作可见版本的 tuple`,
        evidence: {
          vacuumFindings: [
            {
              vacuumId: report.id,
              protectedBy: record.protectedBy.slice().sort(),
            },
          ],
          snapshotIds: record.protectedBy.slice().sort(),
        },
        suggestedAction: "restore-tuple",
        repairStepId: `R3-restore-${tuple.id}`,
      });
    }
  }

  for (const edge of graph.edges) {
    if (edge.state === "resolved" && edge.targetReclaimed) {
      const stranded = findStrandedSuccessor(edge, graph, canonicalSnapshots);
      if (stranded) orphans.push(stranded);
    }
  }

  for (const edge of graph.edges) {
    if (edge.state !== "missing-target") continue;
    const realSuccessor = findUnlinkedSuccessor(edge, graph, canonicalSnapshots);
    if (realSuccessor) orphans.push(realSuccessor);
  }

  for (const duplicate of graph.duplicates) {
    for (const copyId of duplicate.copyIds) {
      const tuple = graph.tupleById.get(copyId);
      orphans.push({
        id: tuple.id,
        loc: tuple.loc,
        rowKey: tuple.rowKey,
        rel: tuple.rel,
        kind: "duplicate-version",
        severity: SEVERITY.major,
        status: "open",
        reason: `与规范版本 ${duplicate.canonicalId} 同属版本身份 ${duplicate.versionKey} 的重复 header`,
        evidence: {
          versionKey: duplicate.versionKey,
          canonicalId: duplicate.canonicalId,
        },
        suggestedAction: "dedupe",
        repairStepId: `R6-dedupe-${tuple.id}`,
      });
    }
  }

  for (const tuple of input.tuples) {
    const status = statuses[tuple.xmin];
    if (status?.canonical === "aborted" && status.lateUndo && tuple.xmax === 0) {
      orphans.push({
        id: tuple.id,
        loc: tuple.loc,
        rowKey: tuple.rowKey,
        rel: tuple.rel,
        kind: "aborted-stray-version",
        severity: SEVERITY.minor,
        status: "open",
        reason: `xmin=${tuple.xmin} 已 abort，但旧 undo（seq=${status.lateUndo.seq}）晚至 ${status.lateUndo.deliveredAt} 才送达，物理回滚/清理尚未执行`,
        evidence: {
          xid: tuple.xmin,
          lateUndo: status.lateUndo,
          undo: status.undo,
        },
        suggestedAction: "apply-late-undo",
        repairStepId: `R7-cleanup-${tuple.id}`,
      });
    }
  }

  return orphans;
}

function snapshotIdsWhereTip(tupleId, canonicalSnapshots) {
  const found = new Set();
  for (const snapshot of canonicalSnapshots) {
    for (const row of snapshot.rows) {
      if (row.correctTipIds.includes(tupleId)) found.add(snapshot.id);
    }
  }
  return Array.from(found).sort();
}

function findStrandedSuccessor(brokenEdge, graph, canonicalSnapshots) {
  let current = graph.edgeByFrom.get(brokenEdge.toId);
  while (current && current.state === "resolved" && current.toId !== current.fromId) {
    current = graph.edgeByFrom.get(current.toId);
  }
  if (!current) return null;
  const terminalId = current.fromId;
  const snapshotIds = snapshotIdsWhereTip(terminalId, canonicalSnapshots);
  if (snapshotIds.length === 0) return null;
  const tuple = graph.tupleById.get(terminalId);
  return {
    id: tuple.id,
    loc: tuple.loc,
    rowKey: tuple.rowKey,
    rel: tuple.rel,
    kind: "stranded-successor",
    severity: SEVERITY.critical,
    status: "open",
    reason: `前驱版本 ${brokenEdge.toId} 被错误回收/链断开，${tuple.id} 虽仍是快照 ${snapshotIds.join(", ")} 的正确可见 tip，但在当前物理链上与行根失联`,
    evidence: {
      brokenEdge: {
        fromId: brokenEdge.fromId,
        toId: brokenEdge.toId,
        toLoc: brokenEdge.toLoc,
        kind: "reclaimed-target",
      },
      snapshotIds,
    },
    suggestedAction: "repair-chain",
    repairStepId: `R4-chain-${tuple.rowKey}`,
  };
}

function findUnlinkedSuccessor(danglingEdge, graph, canonicalSnapshots) {
  const rowTuples = graph.chains.find(
    (chain) => chain.rowKey === danglingEdge.rowKey
  ).tupleIds;
  const incomingIds = new Set(
    graph.edges.filter((edge) => edge.toId && edge.toId !== edge.fromId).map((edge) => edge.toId)
  );
  for (const tupleId of rowTuples) {
    if (tupleId === danglingEdge.fromId || incomingIds.has(tupleId)) continue;
    const tuple = graph.tupleById.get(tupleId);
    const snapshotIds = snapshotIdsWhereTip(tupleId, canonicalSnapshots);
    if (snapshotIds.length === 0) continue;
    return {
      id: tuple.id,
      loc: tuple.loc,
      rowKey: tuple.rowKey,
      rel: tuple.rel,
      kind: "unlinked-version",
      severity: SEVERITY.major,
      status: "open",
      reason: `指针被改写为悬空位置，真正的后继 ${tuple.id} 没有任何入边，快照可经直接可见性找到它但链遍历不可达`,
      evidence: {
        snapshotIds,
        danglingEdges: [
          {
            kind: "dangling-pointer",
            fromId: danglingEdge.fromId,
            toLoc: danglingEdge.toLoc,
          },
        ],
      },
      suggestedAction: "relink-pointer",
      repairStepId: `R5-relink-${tuple.rowKey}`,
    };
  }
  return null;
}
