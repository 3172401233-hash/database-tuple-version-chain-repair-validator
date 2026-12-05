#!/usr/bin/env node
// 命令行：node bin/validator.js <incident.json>，输出完整校验报告 JSON。

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { validate } from "../lib/index.js";

async function main() {
  const inputPath = process.argv[2];
  if (!inputPath) {
    console.error("用法: node bin/validator.js <incident.json>");
    process.exitCode = 1;
    return;
  }
  const raw = await readFile(resolve(inputPath), "utf8");
  const report = validate(JSON.parse(raw));
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
