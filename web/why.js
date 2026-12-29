/* 这把怎么打、为什么：把 tempo.js 的计算接到页面上，再讲清楚这套阵容靠什么赢。用到 app.js 里的 S、esc 等。 */

/* ---------------- 解锁：有些棋子要先满足条件，商店里才会刷出来 ---------------- */
/* 官方条件文字 → 每一条现在做到多少。看不懂的条件 need 为空，只显示原文 */
function unlockParts(cond) {
  const board = (S.boardNow?.names || Object.keys(S.mine)).filter((n) => S.rosterByName[n]), level = readState().level || 0;
  return String(cond || "").replace(/，且未解锁【[^】]+】/, "").split(/[;；]/).map((t) => t.trim()).filter(Boolean).map((text) => {
    const names = [...text.matchAll(/【([^】]+)】/g)].map((m) => m[1]), hit = board.filter((n) => S.rosterByName[n].traits.some((t) => names.includes(t)));
    let m = /^(\d+)级起/.exec(text); if (m) return { text: `${m[1]} 级以后`, now: Math.min(level, +m[1]), need: +m[1], level: true };
    if ((m = /(\d+)个不同的【/.exec(text))) return { text: text.replace(/。$/, ""), now: hit.length, need: +m[1] };
    if ((m = /^(\d+)独特星级总数的【/.exec(text))) return { text: text.replace(/(\d+)独特星级总数的(.*?)(弈子)?。?$/, "场上$2的星级加起来到 $1"), now: hit.reduce((a, n) => a + (S.mine[n] || 1), 0), need: +m[1] };
    if ((m = /^(\d)星【([^】]+)】携带着(\d)件装备/.exec(text))) { const ok = S.mine[m[2]] >= +m[1], it = S.equipped[m[2]]?.length || 0; return { text: text.replace(/。$/, ""), now: (ok ? 1 : 0) + (it >= +m[3] ? 1 : 0), need: 2 }; }
    if ((m = /^(\d)星【[^】]+】(或【[^】]+】)*。?$/.exec(text))) return { text: text.replace(/。$/, ""), now: Math.max(0, ...names.map((n) => S.mine[n] || 0)), need: +m[1] };
    if ((m = /^(\d)件装备配备在1个【/.exec(text))) return { text: text.replace(/(\d)件装备配备在1个(.*?)弈子身上。?/, "一个$2弈子身上带满 $1 件装备"), now: Math.max(0, ...hit.map((n) => S.equipped[n]?.length || 0)), need: +m[1] };
    if ((m = /^1个【.*携带着?(\d)件装备/.exec(text))) return { text: text.replace(/。$/, ""), now: Math.max(0, ...hit.map((n) => S.equipped[n]?.length || 0)), need: +m[1] };
    return { text: text.replace(/。$/, "") };
  });
}
/* 已经解锁的：手上有过，或者商店里刷出来过 */
function noteUnlocked() { S.unlocked ||= {}; for (const n of [...(S.shopNow || []), ...Object.keys(S.mine)]) if (S.rosterByName?.[n]?.unlock) S.unlocked[n] = 1; }
const locked = (n) => { const h = S.rosterByName[n]; return h?.unlock && !S.unlocked?.[n] ? h : null; };
const unlockTxt = (h) => unlockParts(h.cond).map((p) => esc(p.text) + (p.need && p.now < p.need ? `<b>（现在 ${p.now}/${p.need}）</b>` : p.need ? "（已满足）" : "")).join("；");

/* ---------------- 前中期：照着真实棋盘凑 ---------------- */
/* “第 2 阶段选秀前刷新 4 次”这类条件，过了时间就再也解锁不了 */
function missed(n) {
  const m = /第(\d)阶段选秀前/.exec(locked(n)?.cond || ""), sn = stageNum(readState().stage);
  return !!(m && sn && (sn[0] > +m[1] || (sn[0] === +m[1] && sn[1] > 4)));
}
function buildEarly() {
  const kinds = (c) => S.roster.filter((h) => h.cost === c && !locked(h.name)).length || 10;
  S.early = S.adv ? Early.create({
    boards: S.earlyBoards?.length ? S.earlyBoards : Early.fromComps(S.comps), comps: S.comps, resolve: (n) => S.rosterByName[n] || S.roster.find((x) => x.key === heroKey(n)),
    power: S.adv.rawPower, odds: S.tempo.odds, kinds, locked: (n) => !!locked(n), never: missed, cfg: S.strat.early || {},
  }) : null;
  S.adv?.setEarly(S.early?.ok ? S.early : null); S.goalId = null;
}
/* 现在该凑哪一套、凑出来赢多少、以后通常走哪几套。只管前 3 个阶段、6 级以内 */
function earlyNow(s, comp) {
  const E = S.early, sn = stageNum(s.stage), field = S.boardNow?.names || [], lv = s.level;
  S.goal = null; S.lanes = []; S.earlyRes = null; S.lean = null;
  if (!E?.ok || !sn || sn[0] > 3 || !lv || lv > 6) return;
  noteUnlocked();
  const copies = { ...activeCopies() }; for (const n of field) copies[n] ||= 1; if (Object.keys(copies).length < 2) return;
  S.lanes = E.lanes(copies, lv);
  S.lean = E.lean(comp ? [{ id: comp.id, share: 1 }] : S.lanes.filter((x) => x.share >= 0.1));
  const prefer = comp ? { [comp.id]: 1 } : Object.fromEntries(S.lanes.slice(0, 3).map((x) => [x.id, x.share]));
  const rollWay = comp || S.lanes[0]?.share >= 0.45;                                            // 赌狗阵容前期本来就输得多，选了它才让凑
  const pick = (pop) => {
    const gs = E.goals({ copies, level: lv, shop: S.shopNow, prefer, pop, n: 40 }).filter((g) => g.sure > (comp ? 0.002 : 0.03) && (g.win >= E.mean(pop) - 0.03 || (g.roll && rollWay))), was = gs.find((g) => g.id === S.goalId);
    return was && gs[0].score - was.score < 0.25 ? was : gs[0] || null;                       // 明显更好才换目标，免得一会儿一个说法
  };
  const own = { ...Object.fromEntries(field.map((n) => [n, 1])), ...S.mine }, on = field.length === lv ? field : [];
  const now = on.length ? E.rate(on, own) : null;
  const soon = lv < 6 && s.gold != null && targetLevel(s.stage, s.streak) > lv && s.gold >= S.tempo.cost(s, lv + 1);      // 这回合就该升级了：直接按升完的人口凑
  // 值得凑：还差人，而且凑齐以后（按我自己的星级算）比现在场上明显强
  const worth = (x) => x && (x.miss.length || x.stars.length) && (x.pop !== lv || now == null || Math.max(x.win, E.rate(x.names, Object.fromEntries(x.names.map((n) => [n, Math.max(x.own[n], own[n] || 1)])))) >= now + 0.05);
  const pop = Math.max(4, lv + (soon ? 1 : 0)); let g = pick(pop);
  if (!worth(g)) { g = pop < 6 ? pick(pop + 1) : null; if (!worth(g)) g = null; }
  S.goal = g; S.goalId = g?.id ?? null;
  S.earlyRes = { now, avg: E.mean(pop), fade: on.length ? E.later(on) : null };
}
const pc5 = (x) => `${Math.round(x * 20) * 5}%`;                                             // 自己估的取整到 5，真实统计的照实写
function earlyHtml() {
  const g = S.goal, r = S.earlyRes; if (!r) return "";
  const li = [], nm = (x) => `${esc(x.name)}${x.star > 1 ? x.star + "★" : ""}${x.need > 1 ? `（差 ${x.need} 张）` : ""}${x.inShop ? "<b>（商店里有）</b>" : locked(x.name) ? `（要先解锁：${unlockTxt(locked(x.name))}）` : ""}`;
  if (r.now != null) li.push(`现在场上这几个，估计每回合赢约 ${pc5(r.now)}${r.avg ? `（高分段 ${Math.max(4, S.boardNow.names.length)} 人口常见棋盘平均 ${Math.round(r.avg * 100)}%）` : ""}`);
  if (r.fade && r.now != null && r.fade.win < r.now - 0.08) li.push(`这几个再往后会掉队：${r.fade.pop} 人口时带着他们的棋盘平均只赢 ${Math.round(r.fade.win * 100)}%，升人口时要换上更强的`);
  const lanes = S.lanes.filter((x) => x.share >= 0.12).slice(0, 3).map((x) => ({ ...x, c: S.comps.find((c) => String(c.id) === x.id) })).filter((x) => x.c);
  if (lanes.length) li.push(`这样开局的人，后来常打：${lanes.map((x) => `${esc(x.c.name)}（平均第 ${x.c.avg?.toFixed(1) ?? "-"} 名）`).join("、")}`);
  const head = g ? `<b>${g.pop} 人口凑这套：${g.names.map((n) => `<span class="${S.copies[n] || S.boardNow?.names?.includes(n) ? "" : "miss"}">${esc(n)}${g.own[n] > 1 ? g.own[n] + "★" : ""}</span>`).join("、")}</b>` : "";
  if (g) li.unshift(`高分段用它每回合赢 ${Math.round(g.win * 100)}%（${g.rounds} 回合；${g.pop} 人口常见棋盘平均 ${Math.round(S.early.mean(g.pop) * 100)}%）`, `还差 ${[...g.miss, ...g.stars].map(nm).join("、")}`);
  return li.length ? `<div class="tempo info early">${head}<ul>${li.map((x) => `<li>${x}</li>`).join("")}</ul></div>` : "";
}
/* 游戏上的小窗：一行 */
function earlyRow() {
  const g = S.goal; if (!g) return null;
  const want = [...g.miss, ...g.stars].slice(0, 3);
  return [["凑阵", "key"], [want.map((x) => x.name + (x.star > 1 ? x.star + "★" : "")).join("、"), ""], [`  ${g.pop} 人口时每回合赢 ${Math.round(g.win * 100)}%`, "dim"]];
}

/* ---------------- 这把往哪套阵容打 ---------------- */
/* 选了阵容就按选的；没选时按手上的棋子猜最像的一套，换来换去会晃，所以要明显更像才换 */
function playComp(comp) {
  if (comp) return { comp, sure: true };
  const ms = bestMatches(6).filter((x) => (x.c.sample || 0) >= 300 && x.score >= 0.3), top = ms[0], was = ms.find((x) => x.c.id === S.guessId);
  const pick = was && top.score - was.score < 0.08 ? was : top?.score >= 0.4 ? top : null; S.guessId = pick?.c.id ?? null;
  if (pick) return { comp: pick.c, sure: false, score: pick.score };
  // 前期棋子还少，和后期阵容对不上：看高分段这样开局的人后来打什么，够集中才算数
  const ls = S.lanes || [], l0 = ls[0], lw = ls.find((x) => x.id === S.laneId), l = lw && lw.share >= 0.3 && l0.share - lw.share < 0.15 ? lw : l0?.share >= 0.5 && l0.share - (ls[1]?.share || 0) >= 0.2 ? l0 : null;
  S.laneId = l?.id ?? null; const c = l && S.comps.find((x) => String(x.id) === l.id);
  return c ? { comp: c, sure: false, score: l.share, lane: true } : null;
}
const rosterOf = (h) => S.rosterByName[h.name] || S.roster.find((x) => x.key === heroKey(h.name));
function playOf(s, comp) {
  const st = S.strat, curve = targetLevel(s.stage, s.streak) || s.level, now = stageNum(s.stage) || [9, 9];
  const next = Object.entries(levelCurve(s.streak)).map(([k, v]) => [k, v, ...stageNum(k)]).find((x) => x[1] > s.level && (x[2] > now[0] || (x[2] === now[0] && x[3] > now[1])));
  const base = { curve, next, ones: (S.boardNow?.names || []).filter((n) => S.mine[n] === 1 && !S.seenOnly[n] && priceOf(n) <= 4) };
  const kinds = (c) => S.roster.filter((h) => h.cost === c && !locked(h.name)).length || 10;
  const unit = (h) => { const r = rosterOf(h); return r && { name: r.name, cost: r.cost, have: S.copies[r.name] || 0, kinds: kinds(r.cost), avg: h.starAvg || {} }; };
  const p = compPlan(comp); if (!p) return { ...base, kind: "fast", L: 8, main: null, want: 3 };
  const carry = unit(p.main); if (!carry) return { ...base, kind: "fast", L: 8, main: null, want: 3 };
  if (p.reroll && carry.cost <= 3) {
    const rest = comp.heroes.filter((h) => h.star === 3 && h.name !== p.main.name).map(unit).filter((u) => u && u.cost <= 3 && u.have >= 4 && u.have < 9).sort((a, b) => b.have - a.have);
    const main = carry.have >= 9 && rest.length ? rest[0] : carry;        // 主C 三星以后，快好的也顺手凑完
    return { ...base, kind: "roll", L: p.rollLevel, main, want: 9 };
  }
  return { ...base, kind: "fast", L: carry.cost >= 5 ? st.fastLevelByCost["5"] || 9 : 8, main: carry.cost <= 5 ? carry : null, want: 3 };
}

/* 现在做什么 + 为什么 */
function tempoNow(s, comp) {
  if (!S.tempo || !S.roster) return null;
  noteUnlocked();
  const pc = playComp(comp), P = playOf(s, pc?.comp), r = S.tempo.decide(s, P); if (!r) return null;
  const h = P.main && locked(P.main.name);
  if (h && P.main.have === 0) {                       // 主C 还没解锁：搜也搜不到
    r.why.unshift(`${h.name} 还没解锁，商店里刷不出来：${unlockTxt(h)}`);
    const todo = unlockParts(h.cond).find((p) => p.need && !p.level && p.now < p.need);
    if (todo && (s.level >= 6 || S.tempo.C.odds[s.level]?.[h.cost - 1] >= 5)) r.because = `${h.name} 没解锁：${todo.text.replace(/[【】]/g, "").replace(/个不同的/, " 个").slice(0, 22)} ${todo.now}/${todo.need}`;
  }
  return { ...r, pc, P };
}
function tempoHtml(r) {
  if (!r) return "";
  const who = r.pc?.lane ? `高分段这样开局的人，后来多半打「${esc(r.pc.comp.name)}」，先按它算` : r.pc ? (r.pc.sure ? `按你选的「${esc(r.pc.comp.name)}」` : `按手上的棋子，最像「${esc(r.pc.comp.name)}」（${Math.round(r.pc.score * 100)}%）`) : "还看不出打哪套，按最常见的到 8 级再搜来算";
  return `<div class="tempo ${r.cls}"><b>${esc(r.act)}</b>${r.why.length ? `<ul>${r.why.map((w) => `<li>${w}</li>`).join("")}</ul>` : ""}<small>${who}</small></div>`;
}

/* ---------------- 这套阵容靠什么赢 ---------------- */
function compWhy(comp) {
  const out = [], T = S.tempo, p = compPlan(comp), c = p && rosterOf(p.main); if (!c) return out;
  const nm = (h) => rosterOf(h)?.name || h.name, fin = new Set(comp.heroes.map((h) => heroKey(h.name)));
  const reroll = p.reroll && c.cost <= 3, L = reroll ? p.rollLevel : c.cost >= 5 ? 9 : 8, A = p.main.starAvg || {};
  // 什么时候强
  if (c.cost <= 5) out.push(["怎么成型", reroll ? `${c.name} 是 ${c.cost} 费，靠三星赢：停在 ${L} 级搜（${c.cost} 费每格 ${T.odds(c.cost, L)}%），攒到 50 金以上只花多出来的，三星以后再升人口。`
    : `${c.name} 是 ${c.cost} 费，靠 2★ 主C 和高人口赢：前面用便宜棋子顶住、攒钱，到 ${L} 级再一次搜（${c.cost} 费 7 级每格 ${T.odds(c.cost, 7)}%，${L} 级 ${T.odds(c.cost, L)}%）。`]);
  const st = (reroll ? [2, 3] : [1, 2, 3]).filter((k) => A[k] != null); if (st.length > 1) out.push(["输赢看什么", `${c.name} ${st.map((k) => `${k}★ 平均第 ${A[k].toFixed(1)} 名`).join("，")}。${!reroll && A[1] - A[2] > 1 ? "所以到了搜牌等级，第一件事是把它凑到 2★。" : reroll && A[2] - A[3] > 1 ? "停在 2★ 基本白玩，差几张时别急着升人口。" : ""}`]);
  const lv = Object.entries(comp.builds || {}).filter(([k, b]) => +k >= 7 && b.avg != null); if (lv.length > 1) out.push(["最后几个人口", lv.map(([k, b]) => `${k} 人口平均第 ${b.avg.toFixed(1)} 名`).join("，") + "。人口高的本来就是活得久的局，只能说明后期还要继续升。"]);
  // 前期用谁顶
  const early = Object.entries(comp.builds || {}).filter(([k, b]) => +k <= 6 && b.win != null);
  if (early.length) out.push(["前期用谁顶", early.map(([k, b]) => `${k} 人口 ${b.heroes.map((h) => `${fin.has(heroKey(h.name)) ? `<b>${esc(nm(h))}</b>` : esc(nm(h))}${h.star > 1 ? h.star + "★" : ""}`).join("、")}（每回合赢 ${Math.round(b.win)}%，${b.sample} 次）`).join("<br>") + `<br><span class="muted">加粗的最后还留着；其余是临时顶的：主C的装备可以先给他们带，后面卖掉，装备会退回来。</span>`]);
  // 要解锁谁
  const lk = comp.heroes.map(rosterOf).filter((h) => h?.unlock); if (lk.length) out.push(["要先解锁", lk.map((h) => S.unlocked?.[h.name] ? `${esc(h.name)}：已解锁` : `<b>${esc(h.name)}</b>（${h.cost} 费）：${unlockTxt(h)}`).join("<br>") + `<br><span class="muted">没解锁前商店里刷不出来，前期上人就照着条件凑。条件来自官方资料（19.1），热补丁可能改过。</span>`]);
  // 羁绊
  const cnt = {}; for (const h of comp.heroes) for (const t of rosterOf(h)?.traits || []) cnt[t] = (cnt[t] || 0) + 1;
  const big = Object.entries(cnt).map(([t, n]) => ({ t, n, at: (S.traitBreaks[t] || []).filter((x) => x <= n).pop() || 0 })).filter((x) => x.at >= 3).sort((a, b) => b.at - a.at).slice(0, 2);
  if (big.length) out.push(["主要羁绊", big.map((x) => `<b>${esc(x.t)} ${x.at}</b>：${esc((S.traitDesc[x.t] || "").replace(/[【】]/g, "").replace(/[\s|]+/g, " ").slice(0, 110))}`).join("<br>")]);
  const it = comp.items?.[p.main.name]; if (it?.length) { const need = {}; for (const i of it) for (const r of S.itemByName[i]?.recipe || []) need[r] = (need[r] || 0) + 1; out.push(["选秀先拿", `${c.name} 的三件：${it.map(esc).join("、")}；要的散件：${Object.entries(need).sort((a, b) => b[1] - a[1]).map(([k, n]) => esc(k) + (n > 1 ? "×" + n : "")).join("、")}。`]); }
  return out;
}
function compWhyHtml(pc) {
  if (!pc || !S.tempo) return "";
  const rows = compWhy(pc.comp); if (!rows.length) return "";
  return `<details class="why" ${LS.get("whyOpen", false) ? "open" : ""}><summary>「${esc(pc.comp.name)}」为什么这么打（点开看）</summary><dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl><p class="hint">名次和胜率来自当前补丁高分段对局（${pc.comp.sample} 场），是相关不是因果；概率是游戏商店上方写的。</p></details>`;
}
function renderTempo(r) {
  const html = tempoHtml(r) + earlyHtml() + compWhyHtml(r?.pc), el = $("#tempo"); if (el.dataset.k === html) return;      // 没变就不动，免得打断展开和选字
  el.dataset.k = html; el.innerHTML = html;
  const d = $("#tempo details"); if (d) d.ontoggle = () => LS.set("whyOpen", d.open);
}
