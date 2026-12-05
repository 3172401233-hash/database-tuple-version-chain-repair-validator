import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

export async function loadIncident() {
  const path = resolve(here, "../data/incident-false-abort-middle-chain.json");
  return JSON.parse(await readFile(path, "utf8"));
}

export function findRow(snapshot, rowKey) {
  return snapshot.rows.find((row) => row.rowKey === rowKey);
}

export function findSnapshot(report, id) {
  return report.snapshots.find((snapshot) => snapshot.id === id);
}

export function findOrphan(report, id) {
  return report.orphans.find((orphan) => orphan.id === id);
}

export function findStep(walk, id) {
  return walk.steps.find((step) => step.id === id);
}
