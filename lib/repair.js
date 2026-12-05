// 修复步骤生成与拓扑依赖排序。

import { SEVERITY } from "./strings.js";

export function buildRepairPlan({
  statuses,
  orphans,
  input,
}) {
  const steps = [];

  steps.push({
    id: "R0-freeze",
    action: "freeze",
    kind: "safety-gate",
    title: "暂停 vacuum/清理与写入，冻结现场",
    target: {},
    dependsOn: [],
    rationale: "错误标记与错误回收仍在影响链遍历，先停止清理器避免二次破坏。",
    severity: SEVERITY.critical,
  });

  const conflictStatuses = Object.values(statuses).filter((status) => status.conflict);
  for (const status of conflictStatuses) {
    steps.push({
      id: `R1-status-${status.xid}`,
      action: "reconcile-status",
      kind: "status-reconcile",
      title: `裁决 xid=${status.xid} 的矛盾终止标记，恢复真实提交状态（${status.canonical}）`,
      target: {
        xid: status.xid,
        suspectEventSeq: status.suspectMarker.seq,
        canonical: status.canonical,
      },
      dependsOn: ["R0-freeze"],
      rationale:
        "同一事务存在 commit/abort 双标记；后写的 abort@" +
        status.suspectMarker.seq +
        " 是错误标记，按首个真实终止事件裁决并隔离可疑标记。",
      severity: SEVERITY.critical,
    });
  }

  const lateUndoStatuses = Object.values(statuses).filter((status) => status.lateUndo);
  for (const status of lateUndoStatuses) {
    steps.push({
      id: `R2-undo-${status.xid}`,
      action: "deliver-undo",
      kind: "late-undo-delivery",
      title: `送达并应用 xid=${status.xid} 晚到的旧 undo（seq=${status.lateUndo.seq}，deliveredAt=${status.lateUndo.deliveredAt}）`,
      target: {
        xid: status.xid,
        undoSeq: status.lateUndo.seq,
        deliveredAt: status.lateUndo.deliveredAt,
      },
      dependsOn: ["R0-freeze"],
      rationale: "旧 undo 晚于 vacuum 到达，先补投递/应用，才能安全清理其 aborted 版本。",
      severity: SEVERITY.major,
    });
  }

  const restoreOrphans = orphans.filter(
    (orphan) => orphan.kind === "wrongly-reclaimed-version"
  );
  for (const orphan of restoreOrphans) {
    const vacuumId = orphan.evidence.vacuumFindings[0]?.vacuumId;
    steps.push({
      id: orphan.repairStepId,
      action: "restore-tuple",
      kind: "restore-reclaimed-version",
      title: `从模拟备份/WAL 恢复被错误回收的版本 ${orphan.id}（${orphan.loc}）`,
      target: {
        tupleId: orphan.id,
        loc: orphan.loc,
        rowKey: orphan.rowKey,
        vacuumId,
      },
      dependsOn: ["R0-freeze", ...conflictStatuses.map((status) => `R1-status-${status.xid}`)],
      rationale: "该版本仍是受保护快照的正确可见 tip；恢复 header、payload 与版本指针。",
      severity: SEVERITY.critical,
    });
  }

  const stranded = orphans.filter((orphan) => orphan.kind === "stranded-successor");
  for (const orphan of stranded) {
    const restoreStep = restoreOrphans.find(
      (candidate) => candidate.rowKey === orphan.rowKey
    )?.repairStepId;
    const chainPath = chainPathOf(orphan.rowKey, input);
    steps.push({
      id: orphan.repairStepId,
      action: "repair-chain",
      kind: "relink-hot-chain",
      title: `校验并重建行 ${orphan.rowKey} 的版本链指针（${chainPath}）`,
      target: {
        rowKey: orphan.rowKey,
        strandedTupleId: orphan.id,
        brokenEdge: orphan.evidence.brokenEdge,
      },
      dependsOn: ["R0-freeze", ...(restoreStep ? [restoreStep] : [])],
      rationale: "中间版本恢复后，确认 t_ctid 链与 HOT 同页关系完整，链尾重新可达行根。",
      severity: SEVERITY.critical,
    });
  }

  const unlinked = orphans.filter((orphan) => orphan.kind === "unlinked-version");
  for (const orphan of unlinked) {
    const dangling = orphan.evidence.danglingEdges[0];
    steps.push({
      id: orphan.repairStepId,
      action: "relink-pointer",
      kind: "fix-dangling-ctid",
      title: `修正行 ${orphan.rowKey} 的悬空版本指针，将 ${dangling.fromId} 重指到真正后继 ${orphan.id}（${orphan.loc}）`,
      target: {
        rowKey: orphan.rowKey,
        tupleId: orphan.id,
        pointerFixes: [{ tupleId: dangling.fromId, next: orphan.loc }],
      },
      dependsOn: ["R0-freeze"],
      rationale: "指针被改写为不存在的位置；按直接可见性与版本身份把 t_ctid 接回规范后继。",
      severity: SEVERITY.major,
    });
  }

  const duplicates = orphans.filter((orphan) => orphan.kind === "duplicate-version");
  for (const orphan of duplicates) {
    steps.push({
      id: orphan.repairStepId,
      action: "dedupe",
      kind: "quarantine-duplicate",
      title: `核对并隔离重复版本 ${orphan.id}（${orphan.loc}），保留规范版本 ${orphan.evidence.canonicalId}`,
      target: {
        tupleId: orphan.id,
        rowKey: orphan.rowKey,
        removeIds: [orphan.id],
        canonicalId: orphan.evidence.canonicalId,
      },
      dependsOn: ["R0-freeze"],
      rationale: "同一版本身份/同一槽位存在多份 header，先比对 payload 与指针再隔离副本，避免链分叉与重复计数。",
      severity: SEVERITY.major,
    });
  }

  const stray = orphans.filter((orphan) => orphan.kind === "aborted-stray-version");
  for (const orphan of stray) {
    steps.push({
      id: orphan.repairStepId,
      action: "apply-undo-cleanup",
      kind: "apply-late-undo-cleanup",
      title: `应用 xid=${orphan.evidence.xid} 的回滚并清理 aborted 残留 ${orphan.id}（${orphan.loc}）`,
      target: {
        tupleId: orphan.id,
        loc: orphan.loc,
        rowKey: orphan.rowKey,
        xid: orphan.evidence.xid,
        reclaimLoc: orphan.loc,
      },
      dependsOn: [
        "R0-freeze",
        ...lateUndoStatuses.map((status) => `R2-undo-${status.xid}`),
      ],
      rationale: "undo 送达后该插入版本才具备物理清理条件；标记回收并交给下一轮 vacuum。",
      severity: SEVERITY.minor,
    });
  }

  const revacuumDeps = steps
    .filter((step) => step.id !== "R0-freeze" && !step.id.startsWith("R8") && !step.id.startsWith("R9"))
    .map((step) => step.id);
  steps.push({
    id: "R8-revacuum",
    action: "revacuum",
    kind: "corrected-vacuum",
    title: "用修正后的状态与快照地平线重跑 vacuum/prune",
    target: {
      vacuumId: "V2-repair",
      atSeq: (input.meta?.nowSeq ?? 0) + 10,
    },
    dependsOn: revacuumDeps,
    rationale: "所有状态裁决、恢复、重链、去重与 undo 清理完成后，再回收真正的死版本；仍受旧快照保护的版本必须保留。",
    severity: SEVERITY.critical,
  });

  steps.push({
    id: "R9-verify",
    action: "verify",
    kind: "re-analysis",
    title: "重新运行校验器，确认可见链、错误可见版本与孤儿输出全部收敛",
    target: {},
    dependsOn: ["R8-revacuum"],
    rationale: "闭环验证：wronglyVisible 为空、链无断环/重复、新 vacuum 无误回收、无 open 孤儿。",
    severity: SEVERITY.critical,
  });

  const order = topoSort(steps);
  return { steps, order, clean: false };
}

function topoSort(steps) {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const visited = new Set();
  const order = [];

  const visit = (id) => {
    if (visited.has(id)) return;
    visited.add(id);
    for (const dependency of byId.get(id).dependsOn) visit(dependency);
    order.push(id);
  };

  for (const step of steps) visit(step.id);
  return order;
}

function chainPathOf(rowKey, input) {
  return input.tuples
    .filter((tuple) => tuple.rowKey === rowKey)
    .map((tuple) => tuple.id)
    .join(" -> ");
}
