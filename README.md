# database-tuple-version-chain-repair-validator

修复 tuple 版本链、可见性和旧更新

> **模拟声明**：本项目中的所有页面（page）、tuple、事务（xid）、终止标记、
> undo、快照（snapshot）与 vacuum 事件均为模拟数据，不对应任何真实数据库、
> 磁盘页面或 WAL。工具只做确定性的链/可见性/回收校验与修复排序。

运行环境：Node.js 24.16.0（`engines.node >=24`，纯 ESM、零依赖）。

## 场景

`data/incident-false-abort-middle-chain.json` 复现事故
`incident-false-abort-middle-chain`：链中间 update 事务（xid=140）被缺陷路径
错误后写 aborted 标记，旧快照与新事务因此沿不同后继遍历，清理器又回收了仍被
受保护快照引用的版本。场景同时覆盖：

- 断链：vacuum 回收导致的 `reclaimed-target` 与悬空 `t_ctid`（`missing-target`）
- 重复版本：同一版本身份 `rowKey#xmin` 的多份 header
- HOT 更新：同页后继边标记 `hot`，跨页边与终态自环不标记
- 旧 undo 晚到：undo 事件的 `deliveredAt` 晚于 vacuum，回收候选被阻塞

## 输入模型

输入是一个 JSON 对象，关键字段：

- `meta.name` / `meta.nowSeq`：事件名与分析基准 seq；`meta.eventCount` 可声明
  逻辑事件总数（输入只列出与裁决相关的终止/undo 事件）；`meta.rowOrder` 声明
  快照报告中行的展示顺序。
- `tuples[]`：模拟 tuple header，每项包含
  `id`、`loc`（`page:slot`）、`rowKey`、`rel`、`xmin`、`xmax`、
  `nextLoc`（版本指针，终态自指或 `null`）、`hotOnly`、`payload`。
- `events[]`：事务事件，`type` 为 `commit` / `abort` / `undo`，带 `seq`；
  undo 额外带 `deliveredAt` 与 `applied`。
- `snapshots[]`：`id`、`atSeq`、`xmin`、`xmax`、`xip`。
- `vacuumEvents[]`：`id`、`atSeq` 与实际 `reclaimed`（`ref` + `loc`）记录。

### 裁决策略

- **canonical（规范）**：按首个终止标记裁决；可见性只考虑 `seq <= snapshot.atSeq`
  的事件，之后才提交的事务对该快照表现为 `in-progress`。
- **last（故障管线）**：最后标记获胜，错误后写的 abort 会覆盖真实 commit，
  用于复现误判可见链与可见性分歧。

## 输出

`validate(input)` 返回完整报告：

- `statuses`：每个 xid 的 canonical/observed 裁决、矛盾标记与 late-undo
- `graph`：版本边、按行链组件、重复版本、环与图异常
- `snapshots` / `buggySnapshots`：两种策略下每个快照的逐跳可见链、
  断链 walk 与正确可见 tip
- `wronglyVisible` / `divergences`：故障策略误判可见的 tuple 与分歧明细
- `vacuum`：保护快照、pin 集合、可回收候选（含阻塞原因）、回收分类
- `orphans`：错误回收、失联后继、无入边版本、重复 header、aborted 残留
- `anomalies`：按类别与严重度排序的异常清单
- `repairPlan`：带依赖的修复步骤与拓扑 `order`

## 使用

```bash
# 运行内置事故场景并打印报告
npm run validate:incident

# 或直接指定任意输入文件
node bin/validator.js data/incident-false-abort-middle-chain.json

# 测试
node --test
```

程序化调用：

```js
import { validate } from "./lib/index.js";
import { readFileSync } from "node:fs";

const input = JSON.parse(readFileSync("./data/incident-false-abort-middle-chain.json"));
const report = validate(input);
console.log(report.repairPlan.order);
```

## 模块结构

- `lib/loc.js`：模拟位置 `page:slot` 解析与同页判定
- `lib/status.js`：终止标记裁决与快照时刻的事务状态
- `lib/graph.js`：指针解析、HOT 边、链组件、重复与断链
- `lib/visibility.js`：逐快照 MVCC 可见链（canonical / last）
- `lib/vacuum.js`：地平线、pin、可回收候选与回收分类
- `lib/anomalies.js`：异常、可见性分歧与孤立 tuple
- `lib/repair.js`：修复步骤生成与拓扑排序
- `lib/index.js`：编排入口与计数

## 修复顺序语义

修复计划先冻结现场（`R0`），再裁决矛盾状态（`R1`）、补投晚到 undo（`R2`）、
恢复错误回收版本（`R3`）、重建 HOT 链（`R4`）、修正悬空指针（`R5`）、
隔离重复 header（`R6`）、清理 aborted 残留（`R7`），最后用修正后的地平线重跑
vacuum（`R8`）并闭环复验（`R9`）。`order` 满足全部 `dependsOn` 约束。
