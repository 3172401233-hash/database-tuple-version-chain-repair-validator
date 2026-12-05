import { test } from "node:test";
import assert from "node:assert/strict";

import { validate } from "../lib/index.js";
import { loadIncident, findOrphan } from "./helpers.js";

test("V1 地平线：受保护快照与 oldestXmin 正确", async () => {
  const report = validate(await loadIncident());
  const vacuum = report.vacuum[0];
  assert.equal(vacuum.horizon.oldestXmin, 110);
  assert.deepEqual(vacuum.protectedSnapshotIds, [
    "S_old",
    "S_new",
    "S_mid",
    "S_late",
  ]);
});

test("可回收候选：r10-q0 立即可回收，r8-w0 被晚到 undo 阻塞", async () => {
  const report = validate(await loadIncident());
  const candidates = report.vacuum[0].reclaimable;
  const ready = candidates.find((candidate) => candidate.id === "r10-q0");
  const blocked = candidates.find((candidate) => candidate.id === "r8-w0");
  assert.equal(ready.ready, true);
  assert.equal(ready.kind, "superseded");
  assert.equal(blocked.ready, false);
  assert.equal(blocked.kind, "aborted-insert");
  assert.match(blocked.blockers[0], /undo/);
});

test("回收分类：r7-v1 错误回收、r10-q0 正确回收", async () => {
  const report = validate(await loadIncident());
  const vacuum = report.vacuum[0];
  assert.deepEqual(
    vacuum.wronglyReclaimed.map((record) => record.tupleId),
    ["r7-v1"]
  );
  assert.deepEqual(
    vacuum.correctlyReclaimed.map((record) => record.tupleId),
    ["r10-q0"]
  );
  assert.deepEqual(vacuum.wronglyReclaimed[0].protectedBy, ["S_mid", "S_new"]);
});

test("孤立 tuple 五类全部识别且映射到修复步骤", async () => {
  const report = validate(await loadIncident());
  const expected = {
    "r7-v1": "wrongly-reclaimed-version",
    "r7-v2": "stranded-successor",
    "r11-m1": "unlinked-version",
    "r9-z1-dup": "duplicate-version",
    "r8-w0": "aborted-stray-version",
  };
  for (const [id, kind] of Object.entries(expected)) {
    assert.equal(findOrphan(report, id).kind, kind);
    assert.match(findOrphan(report, id).repairStepId, /^R\d+-/);
  }
});

test("修复顺序满足拓扑依赖且以 verify 收尾", async () => {
  const report = validate(await loadIncident());
  const { order, steps } = report.repairPlan;
  const byId = new Map(steps.map((step) => [step.id, step]));
  for (const id of order) {
    for (const dependency of byId.get(id).dependsOn) {
      assert.ok(
        order.indexOf(dependency) < order.indexOf(id),
        `${dependency} 必须先于 ${id}`
      );
    }
  }
  assert.deepEqual(order[0], "R0-freeze");
  assert.deepEqual(order.at(-1), "R9-verify");
  assert.deepEqual(order, [
    "R0-freeze",
    "R1-status-140",
    "R2-undo-110",
    "R3-restore-r7-v1",
    "R4-chain-acct:7",
    "R5-relink-acct:11",
    "R6-dedupe-r9-z1-dup",
    "R7-cleanup-r8-w0",
    "R8-revacuum",
    "R9-verify",
  ]);
  assert.equal(report.repairPlan.clean, false);
});

test("事务 140 矛盾标记：canonical=committed，observed=aborted", async () => {
  const report = validate(await loadIncident());
  const status = report.statuses[140];
  assert.equal(status.canonical, "committed");
  assert.equal(status.observed, "aborted");
  assert.equal(status.conflict, true);
  assert.equal(status.suspectMarker.seq, 19);
});
