// 模拟页面位置：形如 "pa:2"（page=pa, slot=2）。所有页面均为模拟。

export function parseLoc(loc) {
  if (loc === null || loc === undefined) return null;
  const match = /^([^:]+):(\d+)$/.exec(String(loc));
  if (!match) {
    throw new Error(`非法位置描述: ${loc}`);
  }
  return { page: match[1], slot: Number(match[2]) };
}

export function pageOf(loc) {
  const parsed = parseLoc(loc);
  return parsed ? parsed.page : null;
}

export function samePage(locA, locB) {
  if (!locA || !locB) return false;
  return pageOf(locA) === pageOf(locB);
}
