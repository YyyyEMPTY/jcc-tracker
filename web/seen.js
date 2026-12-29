/* 画面上直接看到的：场上和备战席每个棋子几星、带什么装备。
 *   服务端 pc_units.py 读出血条、星级、装备和长相；units.js 把它们和名字对上；这里拿结果去更新“我的棋子”和身上的装备。
 *   读数要稳定一会儿才采用；人数对不上、有人认不出来时，只往上加，不往下减。
 */
"use strict";
const LOOKS = "looks";
function unitState({ looks: ver, known }) {
  if (S.units?.ver !== ver) { const o = LS.get(LOOKS, null); S.units = Object.assign(UnitNames.create(o && o.ver === ver ? o.gal : {}, known), { ver }); }
  return S.units;
}
function resetUnits() { S.unlocked = {}; S.guessId = null; S.sight = {}; S.gained = []; S.asks = []; S.byLook = {}; if (S.units) Object.assign(S.units, UnitNames.create(S.units.gal, S.units.known)); }
const worth3 = (star) => 3 ** (star - 1);
/* 反推场上是谁之前先看一眼长相 */
function glanceUnits(res) { return res.units?.length && res.looks ? UnitNames.glance(unitState(res), res.units) : {}; }

function readUnits(res) {
  if (!res.units || !$("#autoLedger").checked) return;
  const now = S.boardNow, raw = S.boardRaw, same = raw && now && raw.length === now.names.length && raw.every((n) => now.names.includes(n));
  if (!res.looks) return;                                        // 没有长相模型：不知道是谁，先不用
  const st = unitState(res), told = (n) => S.mine[n] && !S.seenOnly[n] && !S.byLook?.[n];
  const r = UnitNames.observe(st, { units: res.units, board: same ? now.names : null, sure: now?.sure, own: Object.keys(S.mine), bench: !!S.boardBench, stars: Object.fromEntries(Object.keys(S.mine).filter(told).map((n) => [n, S.mine[n]])) });
  if (st.dirty) { st.dirty = false; LS.set(LOOKS, { ver: st.ver, gal: st.gal }); }
  S.sight = { units: res.units.map((u, i) => ({ x: u.x, y: u.y, star: u.star, bench: u.bench, items: u.items, name: r[i].sure ? r[i].name : null })), full: r.full };
  if (same) keepPictures(res.units, r, now.names);
  // 战斗中、在别人场地上时颜色和位置都会变，星级和装备容易看错：人数对得上、都站在自己半场才采用
  const home = same && r.full && res.units.every((u) => u.y > 235);
  if (!S.live || home) applyUnits(r, res.units);
}
/* 棋子不在了，装备退回来：要是同一件刚在别人身上出现过，就是已经转过去了，不算在手上 */
function giveBack(name) {
  const l = S.equipped[name] || [];
  for (const it of l.includes("秘法手套") ? ["秘法手套"] : l) {
    const k = (S.gained || []).findIndex((g) => g.it === it && g.n !== name && Date.now() - g.t < 180000 && S.equipped[g.n]?.includes(it));
    if (k >= 0) S.gained.splice(k, 1); else S.finished[it] = (S.finished[it] || 0) + 1;
  }
  delete S.equipped[name]; saveGear();
}
/* 看到的 → 张数、星级、装备 */
function applyUnits(r, units) {
  const by = {}; units.forEach((u, i) => { if (r[i].sure && r[i].name) (by[r[i].name] ||= []).push(u); });
  const whole = r.full && units.every((u, i) => r[i].sure && r[i].name);     // 每个人都认出来了，才能说“谁不在了”
  const look = (n, count, why) => {
    const old = S.copies[n] || 0, blind = S.seenOnly[n];
    if (count === old && !blind) return;
    (S.byLook ||= {})[n] = true; S.copies[n] = count; delete S.seenOnly[n]; LS.set("copies", S.copies); syncMine();
    if (starOf(count) !== starOf(old) || blind) logEvent(`画面上看到 <b>${esc(n)}</b> 是 ${starOf(count)}★${why || ""}`, { name: n, d: count - old });
  };
  for (const [n, us] of Object.entries(by)) {
    const count = us.reduce((a, u) => a + worth3(u.star), 0), old = S.copies[n] || 0;
    if (S.noAuto[n] && !old) continue;
    if (S.seenOnly[n] || count > old ? !S.live || steady("u:" + n, count, old && !S.seenOnly[n] ? old : -1, 1000) : whole && count < old && S.live && steady("d:" + n, count, old, 6000)) look(n, count, count < old && starOf(count) < starOf(old) ? "（买牌记录多记了，已改）" : "");
    if (count >= old) delete S.waits?.["d:" + n];
    const top = us.filter((u) => u.items.length).sort((a, b) => b.items.length - a.items.length || b.star - a.star)[0], items = top ? top.items : [], was = S.equipped[n] || [];
    if (items.includes("?") && was.length >= items.length) continue;         // 有认不出来的装备，原来记的更全就不动
    const key = (l) => [...l].sort().join("|"), got = items.filter((x) => x !== "?");
    if (us.some((u) => !u.bench) && (!S.live || steady("i:" + n, key(got), key(was), was.every((x) => got.includes(x) || units.some((v) => !us.includes(v) && v.items.includes(x))) ? 1000 : 10000)) && key(got) !== key(was)) {
      const left = [...was]; for (const it of got) { const k = left.indexOf(it); if (k >= 0) left.splice(k, 1); else if (S.finished[it]) { if (S.finished[it] > 1) S.finished[it]--; else delete S.finished[it]; } else if (!got.includes("秘法手套")) (S.gained ||= []).push({ it, n, t: Date.now() }); }
      if (got.length) S.equipped[n] = got; else delete S.equipped[n];
      saveGear();
    }
  }
  // 分不清谁是谁，但剩下几个星级都一样：星级还是知道的
  for (const [n, star] of Object.entries(r.stars || {})) if (S.seenOnly[n] && (!S.live || steady("u:" + n, worth3(star), -1, 1500))) look(n, worth3(star));
  if (whole && S.live) for (const n of Object.keys(S.copies)) if (!by[n] && !S.boardNow?.names.includes(n)) { if (steady("g:" + n, "gone", "", 8000)) { const c = S.copies[n]; addCopies(n, -c, null); logEvent(`画面上已经没有 <b>${esc(n)}</b> 了，去掉`, { name: n, d: -c }); } } else if (S.waits) delete S.waits["g:" + n];
}
/* 还不认识的长相：存一张小图，让用户点一下名字（认过一次以后都认识） */
function keepPictures(units, r, names) {
  const img = S.lastImage, k = img ? img.width / 1600 : 0; S.asks ||= [];
  units.forEach((u, i) => {
    const l = u.look; if (!l || u.bench) return;
    if (r[i].sure) { S.asks = S.asks.filter((a) => a.look !== l); return; }
    if (!r[i].maybe.length || !k || l.n < 2) return;
    let a = S.asks.find((x) => x.look === l);
    if (!a) {
      const c = document.createElement("canvas"); c.width = c.height = 115; c.getContext("2d").drawImage(img, (u.x - 30) * k, (u.y + 12) * k, 115 * k, 115 * k, 0, 0, 115, 115);
      S.asks.push(a = { look: l, pic: c.toDataURL("image/jpeg", 0.9) }); if (S.asks.length > 12) S.asks.shift();
    }
    a.names = r[i].maybe.filter((n) => names.includes(n)); a.star = u.star;
  });
}
function asksHtml() {
  const l = (S.asks || []).filter((a) => a.names.length); if (!l.length) return "";
  return `<details class="small asks"><summary>有 ${l.length} 个棋子第一次见，不知道是谁。点一下名字，以后就认识了</summary>${l.map((a) => `<div class="ask"><img src="${a.pic}" alt=""><div>${a.names.map((n) => `<button data-ask="${a.look.id}|${esc(n)}">${esc(n)}</button>`).join("")}</div></div>`).join("")}</details>`;
}
$("#nowOut").addEventListener("click", (e) => {
  const q = e.target.dataset?.ask; if (!q || !S.units) return;
  const [id, n] = q.split("|"), a = S.asks.find((x) => x.look.id === +id); if (!a) return;
  UnitNames.teach(S.units, a.look, n); S.units.dirty = false; LS.set(LOOKS, { ver: S.units.ver, gal: S.units.gal });
  S.asks = S.asks.filter((x) => x !== a); for (const x of S.asks) x.names = x.names.filter((m) => m !== n);
  fetch("/api/unitpic", { method: "POST", body: JSON.stringify({ name: n, pic: a.pic }) }).catch(() => {});     // 留给以后训练
  renderAll();
});
