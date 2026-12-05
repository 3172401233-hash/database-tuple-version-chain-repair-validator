import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { validate } from "../lib/index.js";
import { loadIncident } from "./helpers.js";

const here = dirname(fileURLToPath(import.meta.url));

test("报告主体与参考 incident 报告逐字段一致（动态 meta 除外）", async () => {
  const input = await loadIncident();
  const report = validate(input);
  const reference = JSON.parse(
    await readFile(resolve(here, "../artifacts/incident-report.json"), "utf8")
  );

  for (const key of Object.keys(reference)) {
    if (key === "meta") continue;
    assert.deepEqual(report[key], reference[key], `section ${key}`);
  }

  assert.equal(report.meta.simulated, true);
  assert.equal(report.meta.name, reference.meta.name);
  assert.equal(report.meta.nowSeq, reference.meta.nowSeq);
  assert.match(report.meta.nodeVersion, /^v\d+/);
});

test("计数与输入规模一致", async () => {
  const report = validate(await loadIncident());
  assert.deepEqual(report.counts, {
    pages: 7,
    tuples: 12,
    events: 24,
    snapshots: 5,
    vacuumEvents: 1,
    anomalies: 11,
    orphans: 5,
    wronglyVisible: 4,
    divergences: 4,
  });
});
