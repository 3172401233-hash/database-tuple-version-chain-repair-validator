import { test } from "node:test";
import assert from "node:assert/strict";

import { validate } from "../lib/index.js";
import { loadIncident, findRow, findSnapshot, findStep } from "./helpers.js";

test("旧快照 S_old：xid=140 在 xip 中，r7-v0 保持可见 tip", async () => {
  const report = validate(await loadIncident());
  const snapshot = findSnapshot(report, "S_old");
  const row = findRow(snapshot, "acct:7");
  assert.deepEqual(row.correctTipIds, ["r7-v0"]);
  const step = row.walks[0].steps[0];
  assert.equal(step.decision, "visible-tip");
  assert.equal(step.deleter.gate, "in-xip");
});

test("新快照 S_new/S_mid：canonical 沿 HOT 链看到 r7-v1", async () => {
  const report = validate(await loadIncident());
  for (const id of ["S_new", "S_mid"]) {
    const row = findRow(findSnapshot(report, id), "acct:7");
    assert.deepEqual(row.correctTipIds, ["r7-v1"]);
    const walk = row.walks[0];
    assert.equal(findStep(walk, "r7-v0").decision, "superseded-pass");
    assert.equal(findStep(walk, "r7-v1").decision, "visible-tip");
  }
});

test("S_late/S_edge：canonical 跨过被回收槽位看到 r7-v2", async () => {
  const report = validate(await loadIncident());
  for (const id of ["S_late", "S_edge"]) {
    const row = findRow(findSnapshot(report, id), "acct:7");
    assert.deepEqual(row.correctTipIds, ["r7-v2"]);
    const walk = row.walks[0];
    const v1 = findStep(walk, "r7-v1");
    assert.equal(v1.physicallyPresent, false);
    assert.equal(v1.reclaimedBy, "V1");
  }
});

test("故障 last-marker 策略：错误 abort 让 r7-v0 被误判可见", async () => {
  const report = validate(await loadIncident());
  const buggy = report.buggySnapshots.find((s) => s.id === "S_new");
  const row = findRow(buggy, "acct:7");
  assert.deepEqual(row.correctTipIds, ["r7-v0"]);
  assert.equal(row.walks[0].steps[0].deleter.decision, "aborted");
  assert.equal(row.walks[0].steps[0].deleter.conflict, true);
});

test("断链：r11-m0 悬空指针在 S_edge 产生 broken  walk，但直接可见性仍找到 r11-m1", async () => {
  const report = validate(await loadIncident());
  const snapshot = findSnapshot(report, "S_edge");
  const row = findRow(snapshot, "acct:11");
  const broken = row.walks.find((walk) => walk.outcome === "broken");
  assert.equal(broken.intact, false);
  assert.equal(broken.steps.at(-1).decision, "broken-link");
  assert.deepEqual(row.correctTipIds, ["r11-m1"]);
  assert.equal(row.chainIntact, false);
});

test("重复版本：canonical 只保留规范 r9-z1，副本 r9-z1-dup 被隔离", async () => {
  const report = validate(await loadIncident());
  const row = findRow(findSnapshot(report, "S_edge"), "acct:9");
  assert.deepEqual(row.correctTipIds, ["r9-z1"]);
  assert.ok(
    report.graph.duplicates.some(
      (duplicate) =>
        duplicate.versionKey === "acct:9#xmin=310" &&
        duplicate.canonicalId === "r9-z1" &&
        duplicate.copyIds.includes("r9-z1-dup")
    )
  );
});

test("HOT：同页更新边标记 hot，跨页与自环边不标记", async () => {
  const report = validate(await loadIncident());
  const edge = (fromId) =>
    report.graph.edges.find((candidate) => candidate.fromId === fromId);
  assert.equal(edge("r7-v0").hot, true);
  assert.equal(edge("r7-v1").hot, false);
  assert.equal(edge("r7-v2").hot, false);
  assert.equal(edge("r10-q0").hot, true);
});

test("晚到 undo：xid=110 在 S_old 时刻仍是 in-progress，之后才是 aborted", async () => {
  const report = validate(await loadIncident());
  const oldRow = findRow(findSnapshot(report, "S_old"), "acct:8");
  assert.equal(oldRow.walks[0].outcome, "creator-in-progress");
  const newRow = findRow(findSnapshot(report, "S_new"), "acct:8");
  assert.equal(newRow.walks[0].outcome, "creator-aborted");
  assert.equal(report.statuses[110].lateUndo.deliveredAt, 48);
});

test("错误可见版本与可见性分歧只出现在 acct:7", async () => {
  const report = validate(await loadIncident());
  assert.equal(report.wronglyVisible.length, 4);
  assert.ok(
    report.wronglyVisible.every((record) => record.rowKey === "acct:7")
  );
  assert.equal(report.divergences.length, 4);
});
