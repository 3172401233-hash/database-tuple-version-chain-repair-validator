// 所有判定文案集中管理，保证报告与测试输出稳定。

export const REASON = {
  creatorBeyondXmax: (xmin) => `xmin=${xmin} beyond-xmax`,
  creatorInXip: (xmin) => `xmin=${xmin} in-xip`,
  creatorAborted: (xmin) => `xmin=${xmin} aborted`,
  superseded: (xmax) =>
    `xmax=${xmax} 已提交且对快照可见，版本被更新，沿 t_ctid 前进`,
  tipNoXmax: () => "xmax=0，无删除/更新者",
  tipInXip: (xmax) => `xmax=${xmax} 对快照无效（in-xip），本次更新未生效`,
  tipInProgress: (xmax) =>
    `xmax=${xmax} 对快照无效（in-progress），本次更新未生效`,
  tipAborted: (xmax) => `xmax=${xmax} 对快照无效（aborted），本次更新未生效`,
  brokenLink: (toLoc) => `后继指针 ${toLoc} 无法解析`,
};

export const DIRECT_TIP_REASON = {
  terminal: "terminal",
  deleterInXip: "deleter-in-xip",
  deleterInProgress: "deleter-in-progress",
  deleterAborted: "deleter-aborted",
};

export const SEVERITY = {
  critical: "critical",
  major: "major",
  minor: "minor",
};
