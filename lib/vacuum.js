// Vacuum 事件评估：快照地平线、pin 集合、可回收候选与回收分类。

function committedAt(statuses, xid, atSeq) {
  const status = statuses[xid];
  if (!status) return false;
  return status.markers.some(
    (marker) => marker.type === "commit" && marker.seq <= atSeq
  );
}

function abortedAt(statuses, xid, atSeq) {
  const status = statuses[xid];
  if (!status) return false;
  return status.markers.some(
    (marker) => marker.type === "abort" && marker.seq <= atSeq
  );
}

function isProtected(snapshot, event) {
  return snapshot.atSeq <= event.atSeq;
}

function tipsBySnapshot(snapshots) {
  const map = new Map();
  for (const snapshot of snapshots) {
    const tips = new Set();
    for (const row of snapshot.rows) {
      for (const tipId of row.correctTipIds) tips.add(tipId);
    }
    map.set(snapshot.id, tips);
  }
  return map;
}

export function analyzeVacuum(input, graph, statuses, canonicalSnapshots) {
  const tipMap = tipsBySnapshot(canonicalSnapshots);

  return (input.vacuumEvents ?? []).map((event) => {
    const protectedSnapshots = (input.snapshots ?? []).filter((snapshot) =>
      isProtected(snapshot, event)
    );
    const protectedSnapshotIds = protectedSnapshots.map((snapshot) => snapshot.id);
    const oldestXmin = protectedSnapshots.reduce(
      (min, snapshot) => Math.min(min, snapshot.xmin),
      Infinity
    );

    const pinned = buildPinned(protectedSnapshotIds, tipMap);
    const protectedTupleIds = new Set(pinned.map((record) => record.tupleId));

    const reclaimable = buildReclaimable(
      input,
      graph,
      statuses,
      event,
      protectedTupleIds
    );

    const reclaimed = (event.reclaimed ?? []).map((record) =>
      classifyReclaim(record, graph, tipMap, protectedSnapshotIds)
    );
    const wronglyReclaimed = reclaimed.filter(
      (record) => record.classification === "wrongly-reclaimed"
    );
    const correctlyReclaimed = reclaimed.filter(
      (record) => record.classification === "correctly-reclaimed"
    );

    return {
      id: event.id,
      atSeq: event.atSeq,
      horizon: {
        oldestXmin: Number.isFinite(oldestXmin) ? oldestXmin : null,
        protect: protectedSnapshotIds,
        note: event.horizonNote ?? null,
      },
      protectedSnapshotIds,
      protectedSnapshotCount: protectedSnapshotIds.length,
      pinned,
      reclaimable,
      reclaimed,
      wronglyReclaimed,
      correctlyReclaimed,
      unresolvedRefs: [],
      blockedReclaimed: [],
      missedReclaim: [],
      blockedCandidates: reclaimable.filter((candidate) => !candidate.ready),
    };
  });
}

function buildPinned(protectedSnapshotIds, tipMap) {
  const byTuple = new Map();
  for (const snapshotId of protectedSnapshotIds) {
    for (const tupleId of tipMap.get(snapshotId) ?? []) {
      if (!byTuple.has(tupleId)) byTuple.set(tupleId, []);
      byTuple.get(tupleId).push(snapshotId);
    }
  }
  return Array.from(byTuple.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([tupleId, ids]) => ({
      tupleId,
      snapshotIds: ids.slice().sort(),
    }));
}

function buildReclaimable(input, graph, statuses, event, protectedTupleIds) {
  const candidates = [];

  for (const tuple of input.tuples) {
    if (protectedTupleIds.has(tuple.id)) continue;
    const status = statuses[tuple.xmin];

    if (abortedAt(statuses, tuple.xmin, event.atSeq) && tuple.xmax === 0) {
      const blockers = [];
      const lateUndo = status.lateUndo;
      if (lateUndo && lateUndo.deliveredAt > event.atSeq) {
        blockers.push(
          `旧 undo 晚到：xid=${tuple.xmin} 的 undo 记录 seq=${lateUndo.seq} 在 ${lateUndo.deliveredAt} 才送达（vacuum atSeq=${event.atSeq}）`
        );
      }
      candidates.push({
        id: tuple.id,
        loc: tuple.loc,
        rowKey: tuple.rowKey,
        rel: tuple.rel,
        kind: "aborted-insert",
        reasons: [`xmin=${tuple.xmin} 已 abort，插入版本对所有快照不可见`],
        blockers,
        ready: blockers.length === 0,
      });
    } else if (
      tuple.xmax > 0 &&
      committedAt(statuses, tuple.xmax, event.atSeq) &&
      graph.edgeByFrom.get(tuple.id)?.state === "resolved"
    ) {
      candidates.push({
        id: tuple.id,
        loc: tuple.loc,
        rowKey: tuple.rowKey,
        rel: tuple.rel,
        kind: "superseded",
        reasons: [
          `xmax=${tuple.xmax} 已提交，版本被后继更新/删除取代`,
        ],
        blockers: [],
        ready: true,
      });
    }
  }

  return candidates;
}

function classifyReclaim(record, graph, tipMap, protectedSnapshotIds) {
  const tuple = graph.tupleByLoc.get(record.loc);
  const protectedByUnsorted = protectedSnapshotIds.filter((snapshotId) =>
    (tipMap.get(snapshotId) ?? new Set()).has(tuple?.id)
  );
  const protectedBy = protectedByUnsorted.slice().sort();

  if (protectedBy.length > 0) {
    return {
      ref: record.ref ?? record.loc,
      loc: record.loc,
      tupleId: tuple?.id ?? null,
      classification: "wrongly-reclaimed",
      protectedBy,
      detail: `该版本仍是受保护快照 ${protectedBy.join(", ")} 的正确可见 tip`,
    };
  }

  return {
    ref: record.ref ?? record.loc,
    loc: record.loc,
    tupleId: tuple?.id ?? null,
    classification: "correctly-reclaimed",
    detail: "死版本且无受保护快照引用，回收正确",
  };
}
