// 版本指针图：解析 t_ctid、HOT 边、链组件、重复版本与断链。

import { samePage } from "./loc.js";

export function buildGraph(input, statuses) {
  const tuples = input.tuples;
  const tupleById = new Map(tuples.map((tuple) => [tuple.id, tuple]));
  const tupleByLoc = new Map(tuples.map((tuple) => [tuple.loc, tuple]));
  const reclaimedLoc = new Set(
    (input.vacuumEvents ?? [])
      .flatMap((event) => event.reclaimed ?? [])
      .map((record) => record.loc)
  );

  const edges = tuples.map((tuple) => buildEdge(tuple, tupleByLoc, reclaimedLoc));
  const edgeByFrom = new Map(edges.map((edge) => [edge.fromId, edge]));

  const rows = buildRows(tuples, edges, tupleById);
  const duplicates = findDuplicates(tuples);
  const cycles = findCycles(tuples, edgeByFrom);
  const graphAnomalies = buildGraphAnomalies(rows, duplicates, input.vacuumEvents ?? []);

  return {
    edges,
    edgeByFrom,
    tupleById,
    tupleByLoc,
    chains: rows,
    duplicates,
    cycles,
    graphAnomalies,
  };
}

function buildEdge(tuple, tupleByLoc, reclaimedLoc) {
  const ref = tuple.nextLoc ?? null;
  if (ref === null) {
    return {
      fromId: tuple.id,
      fromLoc: tuple.loc,
      rowKey: tuple.rowKey,
      ref: null,
      toLoc: null,
      toId: null,
      state: "no-pointer",
      hot: false,
      targetReclaimed: false,
      candidates: null,
    };
  }

  const target = tupleByLoc.get(ref);
  if (!target) {
    return {
      fromId: tuple.id,
      fromLoc: tuple.loc,
      rowKey: tuple.rowKey,
      ref,
      toLoc: ref,
      toId: null,
      state: "missing-target",
      hot: false,
      targetReclaimed: false,
      candidates: null,
    };
  }

  const targetReclaimed = reclaimedLoc.has(target.loc);
  const hot = target.id !== tuple.id && samePage(tuple.loc, target.loc);
  return {
    fromId: tuple.id,
    fromLoc: tuple.loc,
    rowKey: tuple.rowKey,
    ref,
    toLoc: target.loc,
    toId: target.id,
    state: "resolved",
    hot,
    targetReclaimed,
    candidates: null,
  };
}

function buildRows(tuples, edges, tupleById) {
  const rowKeys = [];
  const byRow = new Map();
  for (const tuple of tuples) {
    if (!byRow.has(tuple.rowKey)) {
      byRow.set(tuple.rowKey, []);
      rowKeys.push(tuple.rowKey);
    }
    byRow.get(tuple.rowKey).push(tuple);
  }

  const edgeByFrom = new Map(edges.map((edge) => [edge.fromId, edge]));
  const incoming = new Map(tuples.map((tuple) => [tuple.id, []]));
  for (const edge of edges) {
    if (edge.toId && incoming.has(edge.toId) && edge.toId !== edge.fromId) {
      incoming.get(edge.toId).push(edge);
    }
  }

  return rowKeys.map((rowKey) => {
    const rowTuples = byRow.get(rowKey);
    const roots = rowTuples
      .filter((tuple) => (incoming.get(tuple.id) ?? []).length === 0)
      .map((tuple) => tuple.id);

    const components = roots.map((rootId) =>
      buildComponent(rootId, edgeByFrom, tupleById)
    );

    const duplicateKeys = new Set(
      rowTuples
        .map((tuple) => `${tuple.rowKey}#xmin=${tuple.xmin}`)
        .filter((key) =>
          rowTuples.filter((tuple) => `${tuple.rowKey}#xmin=${tuple.xmin}` === key)
            .length > 1
        )
    );

    return {
      rowKey,
      rel: rowTuples[0].rel,
      tupleIds: rowTuples.map((tuple) => tuple.id),
      roots,
      components,
      duplicates: Array.from(duplicateKeys),
    };
  });
}

function buildComponent(rootId, edgeByFrom, tupleById) {
  const nodes = [];
  const componentEdges = [];
  const issues = [];
  let current = rootId;
  const seen = new Set();

  while (current && !seen.has(current)) {
    seen.add(current);
    nodes.push(current);
    const edge = edgeByFrom.get(current);
    componentEdges.push(stripEdge(edge));

    if (edge.state === "missing-target") {
      issues.push({
        code: "dangling-pointer",
        fromId: edge.fromId,
        toId: null,
        toLoc: edge.toLoc,
      });
      current = null;
    } else if (edge.state === "no-pointer") {
      issues.push({
        code: "no-pointer",
        fromId: edge.fromId,
        toId: null,
        toLoc: null,
      });
      current = null;
    } else if (edge.targetReclaimed) {
      issues.push({
        code: "reclaimed-target",
        fromId: edge.fromId,
        toId: edge.toId,
        toLoc: edge.toLoc,
      });
      current = edge.toId;
    } else if (edge.toId === current) {
      current = null;
    } else {
      current = edge.toId;
    }
  }

  return {
    rootId,
    nodes,
    edges: componentEdges,
    intact: issues.length === 0,
    issues,
  };
}

function stripEdge(edge) {
  return {
    fromId: edge.fromId,
    fromLoc: edge.fromLoc,
    toLoc: edge.toLoc,
    toId: edge.toId,
    state: edge.state,
    hot: edge.hot,
    targetReclaimed: edge.targetReclaimed,
  };
}

function findDuplicates(tuples) {
  const groups = new Map();
  for (const tuple of tuples) {
    const versionKey = `${tuple.rowKey}#xmin=${tuple.xmin}`;
    if (!groups.has(versionKey)) groups.set(versionKey, []);
    groups.get(versionKey).push(tuple);
  }

  const duplicates = [];
  for (const [versionKey, group] of groups) {
    if (group.length < 2) continue;
    const canonical = group[0];
    const copies = group.slice(1);
    duplicates.push({
      versionKey,
      rowKey: canonical.rowKey,
      xmin: canonical.xmin,
      canonicalId: canonical.id,
      copyIds: copies.map((tuple) => tuple.id),
      tupleIds: group.map((tuple) => tuple.id),
    });
  }
  return duplicates;
}

function findCycles(tuples, edgeByFrom) {
  // 自环（终态 tuple 的 t_ctid 指向自身）按约定不是环；
  // 仅检测长度 >=2 的真实环。
  const cycleEntries = new Set();
  for (const tuple of tuples) {
    const seen = new Set();
    const stack = [tuple.id];
    while (stack.length) {
      const current = stack.pop();
      if (seen.has(current)) {
        cycleEntries.add(current);
        break;
      }
      seen.add(current);
      const edge = edgeByFrom.get(current);
      if (!edge || edge.state !== "resolved" || edge.toId === current) continue;
      stack.push(edge.toId);
    }
  }
  return Array.from(cycleEntries).map((entryId) => {
    const tuple = tuples.find((item) => item.id === entryId);
    return { rowKey: tuple.rowKey, entryId };
  });
}

function buildGraphAnomalies(chains, duplicates, vacuumEvents) {
  const anomalies = [];

  for (const chain of chains) {
    for (const component of chain.components) {
      for (const issue of component.issues) {
        if (issue.code === "reclaimed-target") {
          const vacuumId = vacuumEvents.find((event) =>
            (event.reclaimed ?? []).some((record) => record.loc === issue.toLoc)
          )?.id;
          anomalies.push({
            code: "broken-chain",
            severity: "critical",
            message: `tuple ${issue.fromId}(${chain.components
              .flatMap((c) => c.edges)
              .find((edge) => edge.fromId === issue.fromId)?.fromLoc}) 的后继 ${issue.toId}(${issue.toLoc}) 已被 vacuum 回收，链在当前页面上断开`,
            refs: { tupleIds: [issue.fromId, issue.toId], vacuumId },
            kind: "reclaimed-target",
            rowKey: chain.rowKey,
            fromId: issue.fromId,
            toId: issue.toId,
            toLoc: issue.toLoc,
            vacuumId,
          });
        } else if (issue.code === "dangling-pointer") {
          anomalies.push({
            code: "broken-chain",
            severity: "major",
            message: `tuple ${issue.fromId}(${component.edges[0].fromLoc}) 的版本指针指向不存在的位置 ${issue.toLoc}（断链/悬空指针）`,
            refs: { tupleIds: [issue.fromId], edge: { from: issue.fromId, toLoc: issue.toLoc } },
            kind: "dangling-pointer",
            rowKey: chain.rowKey,
            fromId: issue.fromId,
            toLoc: issue.toLoc,
          });
        }
      }
    }
  }

  for (const duplicate of duplicates) {
    anomalies.push({
      code: "duplicate-version",
      severity: "major",
      message: `版本 ${duplicate.versionKey} 存在 ${duplicate.tupleIds.length} 份 header: ${duplicate.tupleIds.join(",")}；规范版本 ${duplicate.canonicalId}`,
      refs: {
        tupleIds: duplicate.tupleIds,
        canonicalId: duplicate.canonicalId,
      },
      versionKey: duplicate.versionKey,
      canonicalId: duplicate.canonicalId,
      copyIds: duplicate.copyIds,
      rowKey: duplicate.rowKey,
      xmin: duplicate.xmin,
    });
  }

  return anomalies;
}
