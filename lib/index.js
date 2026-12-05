// 模拟 tuple 版本链修复校验器入口（所有页面、tuple、事务与快照均为模拟数据）。

import { adjudicateStatuses } from "./status.js";
import { buildGraph } from "./graph.js";
import { analyzeAllSnapshots } from "./visibility.js";
import { analyzeVacuum } from "./vacuum.js";
import {
  buildLateUndoAnomalies,
  buildOrphans,
  buildStatusConflicts,
  buildVacuumAnomalies,
  buildVisibilityDivergences,
  buildWronglyVisible,
} from "./anomalies.js";
import { buildRepairPlan } from "./repair.js";

export { parseLoc, samePage, pageOf } from "./loc.js";
export { adjudicateStatuses } from "./status.js";
export { buildGraph } from "./graph.js";
export { analyzeAllSnapshots, analyzeSnapshot } from "./visibility.js";
export { analyzeVacuum } from "./vacuum.js";
export { buildRepairPlan } from "./repair.js";

export function validate(input) {
  validateShape(input);

  const statuses = adjudicateStatuses(input.events ?? []);
  const graph = buildGraph(input, statuses);
  const { snapshots, buggySnapshots } = analyzeAllSnapshots(
    input,
    graph,
    statuses
  );
  const vacuum = analyzeVacuum(input, graph, statuses, snapshots);

  const { divergences, anomalies: divergenceAnomalies } =
    buildVisibilityDivergences(snapshots, buggySnapshots);
  const wronglyVisible = buildWronglyVisible(
    snapshots,
    buggySnapshots,
    graph
  );
  const orphans = buildOrphans(input, graph, snapshots, vacuum, statuses);

  const anomalies = orderAnomalies([
    ...graph.graphAnomalies,
    ...buildStatusConflicts(statuses),
    ...buildVacuumAnomalies(vacuum),
    ...divergenceAnomalies,
    ...buildLateUndoAnomalies(statuses),
  ]);

  const repairPlan = buildRepairPlan({
    statuses,
    orphans,
    input,
  });

  const tupleIndex = Object.fromEntries(
    input.tuples.map((tuple) => [
      tuple.id,
      {
        id: tuple.id,
        xmin: tuple.xmin,
        xmax: tuple.xmax,
        rowKey: tuple.rowKey,
        loc: tuple.loc,
      },
    ])
  );

  const counts = {
    pages: countPages(input.tuples),
    tuples: input.tuples.length,
    events: input.meta?.eventCount ?? (input.events ?? []).length,
    snapshots: (input.snapshots ?? []).length,
    vacuumEvents: (input.vacuumEvents ?? []).length,
    anomalies: anomalies.length,
    orphans: orphans.length,
    wronglyVisible: wronglyVisible.length,
    divergences: divergences.length,
  };

  return {
    meta: {
      name: input.meta?.name ?? "incident",
      description: input.meta?.description ?? null,
      simulated: true,
      nowSeq: input.meta?.nowSeq ?? null,
      nodeVersion: process.version,
      analyzedAt: new Date().toISOString(),
    },
    counts,
    statuses,
    graph: {
      edges: graph.edges,
      chains: graph.chains,
      duplicates: graph.duplicates,
      cycles: graph.cycles,
    },
    graphAnomalies: graph.graphAnomalies,
    snapshots,
    buggySnapshots,
    wronglyVisible,
    divergences,
    vacuum,
    orphans,
    anomalies,
    tupleIndex,
    repairPlan,
  };
}

function countPages(tuples) {
  return new Set(tuples.map((tuple) => tuple.loc.split(":")[0])).size;
}

const ANOMALY_RANK = [
  ["broken-chain", "critical"],
  ["status-conflict", "critical"],
  ["vacuum-wrongly-reclaimed", "critical"],
  ["broken-chain", "major"],
  ["duplicate-version", "major"],
  ["late-undo-arrival", "major"],
  ["visibility-divergence", "major"],
  ["vacuum-blocked-candidate", "minor"],
];

function orderAnomalies(anomalies) {
  const rankOf = (anomaly) =>
    ANOMALY_RANK.findIndex(
      ([code, severity]) =>
        code === anomaly.code && severity === anomaly.severity
    );
  const visibilityIndex = new Map(
    anomalies
      .filter((anomaly) => anomaly.code === "visibility-divergence")
      .map((anomaly, index) => [anomaly, index])
  );
  return anomalies.slice().sort((left, right) => {
    const rankDelta = rankOf(left) - rankOf(right);
    if (rankDelta !== 0) return rankDelta;
    if (left.code === "visibility-divergence") {
      return visibilityIndex.get(right) - visibilityIndex.get(left);
    }
    return 0;
  });
}

function validateShape(input) {
  if (!input || typeof input !== "object") {
    throw new Error("输入必须是对象");
  }
  if (!Array.isArray(input.tuples) || input.tuples.length === 0) {
    throw new Error("输入 tuples 必须是非空数组");
  }
  for (const tuple of input.tuples) {
    for (const field of ["id", "loc", "rowKey", "rel", "xmin"]) {
      if (tuple[field] === undefined) {
        throw new Error(`tuple 缺少字段 ${field}`);
      }
    }
  }
}
