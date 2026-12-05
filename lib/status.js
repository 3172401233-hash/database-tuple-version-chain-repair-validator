// 事务终止状态裁决。
// canonical：按首个终止标记裁决（真实事件流）。
// observed(last)：故障管线“最后标记获胜”，错误后写标记会覆盖真实状态。

function terminalType(marker) {
  return marker.type === "commit" ? "committed" : "aborted";
}

export function adjudicateStatuses(events = []) {
  const terminal = new Map();
  const undoByXid = new Map();

  for (const event of events) {
    if (event.type === "commit" || event.type === "abort") {
      if (!terminal.has(event.xid)) terminal.set(event.xid, []);
      terminal.get(event.xid).push(event);
    } else if (event.type === "undo") {
      if (!undoByXid.has(event.xid)) undoByXid.set(event.xid, []);
      undoByXid.get(event.xid).push(event);
    }
  }

  const result = {};
  const xids = Array.from(terminal.keys()).sort((a, b) => a - b);

  for (const xid of xids) {
    const markers = terminal
      .get(xid)
      .slice()
      .sort((a, b) => a.seq - b.seq);

    const canonical = terminalType(markers[0]);
    const observed = terminalType(markers[markers.length - 1]);
    const conflict = canonical !== observed;
    const suspectMarker = conflict
      ? {
          seq: markers[markers.length - 1].seq,
          type: markers[markers.length - 1].type,
          marker: markers[markers.length - 1].marker ?? null,
        }
      : null;

    const undo = (undoByXid.get(xid) ?? []).map((event) => ({
      seq: event.seq,
      deliveredAt: event.deliveredAt,
      applied: event.applied ?? false,
    }));

    const lateUndo = undo.length
      ? (() => {
          const latest = undo.slice().sort((a, b) => b.deliveredAt - a.deliveredAt)[0];
          return { seq: latest.seq, deliveredAt: latest.deliveredAt, pendingAtVacuum: null };
        })()
      : null;

    result[xid] = {
      xid,
      canonical,
      observed,
      conflict,
      markers: markers.map((event) => ({
        seq: event.seq,
        type: event.type,
        marker: event.marker ?? null,
        note: event.note ?? null,
      })),
      suspectMarker,
      undo,
      lateUndo,
    };
  }

  return result;
}

// 某策略下事务在快照时刻的可见性裁决：committed / aborted / in-progress
// canonical：首个终止标记裁决（且要求标记在快照取得前已写入）。
// last：故障管线“最后标记获胜”。
export function xactDecision(statuses, xid, policy, atSeq) {
  const status = statuses[xid];
  if (!status) return { decision: "in-progress", conflict: false };

  const visibleMarkers = status.markers.filter((marker) => marker.seq <= atSeq);
  if (visibleMarkers.length === 0) {
    return { decision: "in-progress", conflict: false };
  }

  if (policy === "last") {
    const marker = visibleMarkers[visibleMarkers.length - 1];
    return {
      decision: marker.type === "commit" ? "committed" : "aborted",
      conflict: status.conflict,
    };
  }

  const marker = visibleMarkers[0];
  return {
    decision: marker.type === "commit" ? "committed" : "aborted",
    conflict: status.conflict,
  };
}
