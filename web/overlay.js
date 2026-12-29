/* 游戏上的透明小窗（Windows）：这里只决定显示什么字，窗口由服务端的 overlay.py 画。 */
const OV_POS = "jcc-overlay-pos";
$("#ovPos").value = localStorage.getItem(OV_POS) || "tl";
$("#ovPos").onchange = (e) => { localStorage.setItem(OV_POS, e.target.value); if (e.target.value === "off") postOverlay({ rows: [] }); else sendOverlay(readState()); };

const postOverlay = (m) => fetch("/api/overlay", { method: "POST", body: JSON.stringify(m) }).catch(() => {});

/* 选海克斯：每张牌下面贴一条，左上角只说选哪张 */
function overlayHexes(p, s) {
  const bad = (p.pick || []).map((n, i) => (n ? 0 : i + 1)).filter(Boolean), unread = bad.map((i) => ({ i: i - 1, t: "没认出来", c: "" }));       // 没认出来的照实说，不当它不存在
  if (p.pick && p.hexes.length < 2) return { head: ["海克斯还没认全", ""], rows: [], picks: unread };
  const hx = rankHexes(p.hexes, s.stage, currentComp()), best = hx[0], next = hx[1], avg = (h) => (h.cur?.sample ? `平均 ${h.cur.avg.toFixed(2)} 名` : "没有统计"), rows = [];
  const swap = (p.rolls || []).map((n, i) => (n > 0 && p.pick[i] && p.pick[i] !== best.n ? i + 1 : 0)).filter(Boolean);      // 不选的牌还能换：先换，换到更好的再说
  if (best.inComp) rows.push([["因为", "key"], ["这套阵容常拿它", ""]]);
  else if (best.cur?.sample && next?.cur?.sample && next.cur.avg - best.cur.avg >= 0.005) rows.push([["因为", "key"], [`平均 ${best.cur.avg.toFixed(2)} 名，比第二好的靠前 ${(next.cur.avg - best.cur.avg).toFixed(2)} 名`, ""]]);
  if (swap.length) rows.push([["先换", "key"], [`第 ${swap.join("、")} 张还能刷新，换完再选`, "hold"]]);
  if (!p.pick) for (const h of hx) rows.push([[h === best ? "选" : "", "key"], [h.n, h === best ? "buy" : ""], ["  " + avg(h), "dim"]]);       // 不是电脑版的画面：不知道牌在哪，只能列出来
  const picks = (p.pick || []).map((n, i) => { const h = hx.find((x) => x.n === n); return h && { i, t: h === best ? `选这张 · ${avg(h)}` : `${avg(h)}${p.rolls?.[i] > 0 ? " · 还能换" : ""}`, c: h === best ? "buy" : p.rolls?.[i] > 0 ? "hold" : "" }; }).filter(Boolean);
  if (bad.length) rows.push([["注意", "key"], [`第 ${bad.join("、")} 张没认出来，没算进去`, "hold"]]);
  return { head: [`选 ${best.n}`, "buy"], rows, picks: [...picks, ...unread] };
}

const OV_RANK = { bad: 0, warn: 1, good: 2, info: 3 };
/* 阶段、金币、等级没读全，算不出节奏时，用运营提示里最要紧的两条 */
const econShort = () => { const l = (S.econ || []).filter((a) => a.short), m = l.filter((a) => !a.short.startsWith("利息已满")); return (m.length ? m : l).sort((a, b) => OV_RANK[a.cls] - OV_RANK[b.cls]); };      // “利息满了”和“该升级了”说的是同一笔钱
/* 第一行大字：这回合的钱怎么花 */
function overlayHead() {
  const x = S.tempoRes || econShort()[0];
  return x ? [x.short, OV_RANK[x.cls] < 2 ? x.cls : x.cls === "good" ? "buy" : ""] : null;
}
/* 下面几行，最多 5 行：先留马上能做的 */
function overlayRows(s) {
  const R = S.advRes, has = R && Object.keys(S.copies).length, T = S.tempoRes, rows = [], join = (xs, f) => xs.flatMap((x, i) => [...(i ? [["　", ""]] : []), ...f(x)]);
  const add = (keep, key, ...parts) => rows.push({ keep, row: [[key, "key"], ...parts] });
  if (T?.because) add(1, "因为", [T.because, "dim"]);
  const more = T ? null : econShort()[1]; if (more) add(1, "运营", [more.short, ""]);
  if (has) {
    const sw = R.im.swap, put = R.cards.filter((c) => c.verdict === "buy" && c.replace?.length && canBuy(c, s.gold)).slice(0, 2);
    if (sw) add(6, "换阵", [`上 ${sw.add.join("、")}${sw.off.length ? `，下 ${sw.off.join("、")}` : ""}`, ""], [`  战力 +${Math.round(sw.pct * 100)}%`, "buy"]);
    if (put.length) add(3, "换人", ...join(put, (c) => [[c.name, "buy"], [` 换下 ${c.replace.join("、")}`, "dim"]]));       // 买哪张看商店里贴的小条，这里只说换下谁
    const fin = { ...S.finished }, give = R.plan.give.map((g) => ({ ...g, ready: fin[g.item]-- > 0 })).sort((a, b) => b.v - a.v).slice(0, 2);
    give.forEach((g, i) => add(i ? 2.5 : 5, i ? "" : "装备", [g.ready ? "上 " : "合 ", "dim"], [g.item, "item"], [" → ", "dim"], [plainStar(g.hero), ""]));      // 一件一行：装备名字长，挤在一行会被截掉
    if (R.plan.want.length) add(4, "散件", [R.plan.want.slice(0, 3).map((w) => w.part).join(" > "), ""]);
  }
  if (S.newVer) add(0.5, "提示", ["工具有新版，打完这局再刷新网页", "dim"]);      // 打到一半不能顶掉推荐
  const e = T && earlyRow(); if (e) rows.push({ keep: 2, row: e });
  const cut = rows.map((r) => r.keep).sort((a, b) => b - a)[4] ?? 0;
  return rows.filter((r) => r.keep >= cut).map((r) => r.row);
}
/* 这回合要升级的话，升完还买得起才提；能升星的照样提 */
const canBuy = (c, gold) => c.up || gold == null || !S.tempoRes?.spend || gold - S.tempoRes.spend >= c.cost;
const plainStar = (n) => `${S.seenOnly[n] || !S.mine[n] ? "" : S.mine[n] + "★"}${n}`;

/* 商店里值得买的牌，在卡面顶上贴一小条。带上名字：刚刷新那一下还是旧的，也不会看错牌 */
function overlayTags(p, gold) {
  const cards = S.advRes?.cards || [], out = [];
  const top = new Set(cards.filter((c) => c.verdict === "buy").slice(0, 2));      // 几张都能变强时只标最好的两张，再加上能升星的
  const maybe = cards.filter((c) => c.verdict === "hold" && c.blind && c.pct >= 0.08).sort((a, b) => b.pct - a.pct)[0];
  const lane = maybe ? null : cards.filter((c) => c.verdict === "hold" && c.toLane).sort((a, b) => b.way - a.way)[0];      // 现在用不上、后面用得上的，只标一张
  for (const x of p.shop) {
    const i = Math.floor((x.x * 1600 - 490) / 171), c = cards.find((k) => k.name === x.name);
    if (i < 0 || i > 4 || !c || (gold != null && gold < c.cost)) continue;
    if (!canBuy(c, gold)) continue;
    if (c.verdict === "buy" ? !top.has(c) && !c.up : !(c.verdict === "hold" && (c.have > 0 || c === maybe || c === lane))) continue;   // “可留”只标已经有一张的，和吃不准的里面最强的一张；全标就成了干扰
    const why = c.up ? ` 升${c.star}★` : c.toGoal ? " 凑阵" : c.verdict === "buy" && c.pct >= 0.005 ? ` +${Math.round(c.pct * 100)}%` : c === lane ? " 后面用" : "";
    out.push({ i, t: `${c.verdict === "buy" ? "买" : "可留"} ${c.name}${why}`, c: c.verdict });
  }
  return out;
}

function sendOverlay(s) {
  const pos = $("#ovPos").value, p = S.lastOcr, inset = S.lastInset;
  if (!S.status?.overlay || pos === "off" || !S.live?.stream || !p) return;
  const now = Date.now(), v = S.live;
  if (p.fast || p.hexes.length || (p.pcOther && (p.stage || p.rows.length))) { v.ovSeen = now; v.ovMatch = true; }   // 是对局画面
  if (!v.ovMatch) { v.ovFrom ??= now; return postOverlay({ pos, rows: now - v.ovFrom < 60000 ? [[["铲铲助手已连接，进对局后在这里显示推荐", "dim"]]] : [] }); }
  if (now - v.ovSeen > 2000) return postOverlay({ rows: [] });                                      // 大厅、结算：收起来
  if (p.hexes.length) return postOverlay({ pos, inset, ...overlayHexes(p, s) });
  postOverlay({ pos, inset, head: overlayHead(), rows: overlayRows(s), tags: p.fast && Object.keys(S.copies).length ? overlayTags(p, s.gold) : [] });
}
