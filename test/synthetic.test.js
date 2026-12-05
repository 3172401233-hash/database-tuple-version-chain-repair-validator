import { test } from "node:test";
import assert from "node:assert/strict";

import { validate } from "../lib/index.js";

function baseInput() {
  return {
    meta: { name: "synthetic", simulated: true, nowSeq: 10 },
    tuples: [
      {
        id: "t0",
        loc: "p1:1",
        rowKey: "r1",
        rel: "t",
        xmin: 10,
        xmax: 20,
        nextLoc: "p1:2",
        payload: { v: 0 },
      },
      {
        id: "t1",
        loc: "p1:2",
        rowKey: "r1",
        rel: "t",
        xmin: 20,
        xmax: 0,
        nextLoc: "p1:2",
        hotOnly: true,
        payload: { v: 1 },
      },
    ],
    events: [
      { seq: 1, type: "commit", xid: 10 },
      { seq: 2, type: "commit", xid: 20 },
    ],
    snapshots: [
      { id: "A", atSeq: 3, xmin: 10, xmax: 21, xip: [], note: "" },
    ],
    vacuumEvents: [],
  };
}

test("干净 HOT 链：快照看到链尾且无异常/孤儿", () => {
  const report = validate(baseInput());
  const row = report.snapshots[0].rows[0];
  assert.deepEqual(row.correctTipIds, ["t1"]);
  assert.equal(report.anomalies.length, 0);
  assert.equal(report.orphans.length, 0);
  assert.equal(report.graph.cycles.length, 0);
  assert.equal(report.graph.edges[0].hot, true);
});

test("快照早于 update 提交：旧版本保持可见", () => {
  const input = baseInput();
  input.snapshots[0] = { id: "A", atSeq: 1, xmin: 10, xmax: 11, xip: [], note: "" };
  const report = validate(input);
  assert.deepEqual(report.snapshots[0].rows[0].correctTipIds, ["t0"]);
});

test("悬空指针产生断链异常且不抛错", () => {
  const input = baseInput();
  input.tuples[0].nextLoc = "p9:9";
  const report = validate(input);
  assert.ok(
    report.anomalies.some(
      (anomaly) =>
        anomaly.code === "broken-chain" && anomaly.kind === "dangling-pointer"
    )
  );
  assert.equal(report.graph.edges[0].state, "missing-target");
});

test("缺少 tuples 时抛出校验错误", () => {
  assert.throws(() => validate({ tuples: [] }), /tuples/);
});

test("aborted 插入且 undo 已送达：可立即回收", () => {
  const input = baseInput();
  input.tuples = [
    {
      id: "t0",
      loc: "p1:1",
      rowKey: "r1",
      rel: "t",
      xmin: 30,
      xmax: 0,
      nextLoc: null,
      payload: { v: 0 },
    },
  ];
  input.events = [
    { seq: 1, type: "abort", xid: 30 },
    { seq: 2, type: "undo", xid: 30, deliveredAt: 3, applied: true },
  ];
  input.vacuumEvents = [{ id: "V1", atSeq: 5, reclaimed: [] }];
  const report = validate(input);
  const candidate = report.vacuum[0].reclaimable[0];
  assert.equal(candidate.id, "t0");
  assert.equal(candidate.ready, true);
});
