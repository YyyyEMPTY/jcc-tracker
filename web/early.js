/* 前中期（4~6 人口）：高分段真实上过的棋盘怎么说。只做计算，不碰页面。
 * 数据：comps.json 的 early（每个棋盘：几人口、谁几星、打了多少回合、赢了多少回合、后来走成哪套阵容），来自金铲铲大数据的阵容详情页。
 *
 * 三件事：
 * - adjust  战力公式估得偏高/偏低的棋盘，用相似的真实棋盘修正。拿 234 个棋盘轮流“藏一个、用其余的去猜”：
 *           只看人口的误差 0.28，只用公式 0.205，加上修正 0.193（打工棋盘，胜率取对数几率后的均方误差）。提高不大，但方向是对的
 * - goals   手上的棋子离哪个真实棋盘最近、还差谁、每回合赢多少
 * - lanes   这种开局的人后来大多走成哪几套
 * 胜率是相关不是因果：赢得多也可能是因为那些人装备好、运气好。
 */
"use strict";
(function (root) {
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x)), logit = (p) => Math.log(p / (1 - p)), sig = (x) => 1 / (1 + Math.exp(-x));
  const DEF = { minSim: 0.5, pow: 4, prior: 3, cap: 0.25, shops: 4, easy: 0.35, minRounds: 8 };
  // 没有数据可拟合时用的系数（2026-12-13 用 19.1a 的 234 个棋盘拟合）：4/5/6 人口、刷新开局在 4/5/6 人口、平均每人口战力
  const FIT = [0.34, 0.58, -0.06, -0.6, -0.38, 0.29, 0.86], MID = 2.2;

  function solve(A, y) {                                         // 高斯消元，只有 7 个未知数
    const n = y.length, M = A.map((r, i) => [...r, y[i]]);
    for (let i = 0; i < n; i++) {
      let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r;
      [M[i], M[p]] = [M[p], M[i]];
      for (let r = 0; r < n; r++) if (r !== i) { const f = M[r][i] / M[i][i]; for (let k = i; k <= n; k++) M[r][k] -= f * M[i][k]; }
    }
    return M.map((r, i) => r[n] / r[i]);
  }

  /* boards: [{pop, heroes:[[名,星]], n, won, comps:{阵容id:回合数}}]；resolve(名) → 棋子资料；power(棋子, 星级表) → 不带装备的战力 */
  function create({ boards = [], comps = [], resolve, power, odds, kinds, locked = () => false, never = () => false, cfg = {} }) {
    const C = { ...DEF, ...cfg }, L = [], at = { 4: new Map(), 5: new Map(), 6: new Map() }, ids = new Set(comps.map((c) => String(c.id)));
    // 靠“刷新几次”解锁的棋子（现在是萨勒芬妮）在场，说明这些人前期把钱花在刷新上：赌狗开局，本来就会弱一点，单独算基准
    const rolled = (names) => names.some((n) => /刷新\d+次/.test(resolve(n)?.cond || ""));
    const row = (pop, roll, p) => [4, 5, 6].map((k) => +(k === pop)).concat([4, 5, 6].map((k) => +(roll && k === pop)), p / pop - MID);
    const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
    for (const b of boards) {
      const hs = b.heroes.map(([n, s]) => [resolve(n), s]); if (!at[b.pop] || b.n < C.minRounds || hs.some(([h]) => !h)) continue;
      const own = {}; for (const [h, s] of hs) own[h.name] = Math.max(own[h.name] || 0, s);
      const names = Object.keys(own); if (names.length !== b.pop) continue;
      const e = { id: L.length, pop: b.pop, own, names, n: b.n, won: b.won, win: (b.won + 3) / (b.n + 6), roll: rolled(names), w: 1 / (0.25 + 4 / b.n), comps: Object.entries(b.comps || {}).filter(([k]) => ids.has(k)) };
      e.x = row(e.pop, e.roll, power(names, own)); e.y = logit(e.win); L.push(e);
      for (const n of names) { if (!at[b.pop].has(n)) at[b.pop].set(n, []); at[b.pop].get(n).push(e); }
    }
    let beta = FIT;
    if (L.length >= 60) {
      const A = FIT.map((_, i) => FIT.map((_, j) => (i === j ? (i < 6 ? 0.05 : 1) : 0))), y = FIT.map(() => 0);
      for (const e of L) for (let i = 0; i < 7; i++) { y[i] += e.w * e.x[i] * e.y; for (let j = 0; j < 7; j++) A[i][j] += e.w * e.x[i] * e.x[j]; }
      const b = solve(A, y); if (b.every(Number.isFinite) && b[6] > 0.2) beta = b;
    }
    for (const e of L) e.res = e.y - dot(e.x, beta);

    /* 和这几个人（带星级）相似的真实棋盘：重合的人 ÷ 人口，星级不同的算 0.7 个 */
    function near(names, own) {
      const idx = at[names.length], hit = new Map(); if (!idx) return [];
      for (const n of names) for (const e of idx.get(n) || []) hit.set(e, (hit.get(e) || 0) + (e.own[n] === (own[n] || 1) ? 1 : 0.7));
      return [...hit].map(([e, h]) => ({ e, sim: h / names.length })).filter((x) => x.sim >= C.minSim);
    }
    const memo = new Map();
    function residual(names, own) {
      const k = names.map((n) => n + (own[n] || 1)).sort().join("|"); let v = memo.get(k);
      if (v === undefined) {
        let a = 0, b = C.prior; for (const { e, sim } of near(names, own)) { const w = sim ** C.pow * e.w; a += w * e.res; b += w; }
        if (memo.size > 20000) memo.clear();
        memo.set(k, (v = a / b));
      }
      return v;
    }
    /* 换算成战力：这个棋盘应该加/减多少。p 是公式算出来的战力 */
    const adjust = (names, own, p) => (at[names.length] ? clamp(residual(names, own) * names.length / beta[6], -C.cap * p, C.cap * p) : 0);
    /* 估计每回合赢多少（不算装备）；人口平均是多少 */
    const rate = (names, own) => (at[names.length] && L.length ? sig(dot(row(names.length, rolled(names), power(names, own)), beta) + residual(names, own)) : null);
    const mean = (pop) => { let a = 0, b = 0; for (const e of L) if (e.pop === pop && !e.roll) { a += e.w * e.win; b += e.w; } return b ? a / b : null; };

    /* 在 lv 级看 C.shops 个商店，能不能碰到 need 张 */
    function luck(h, need, lv) {
      if (need <= 0) return 1;
      const p = (odds(h.cost, lv) / 100) / Math.max(1, kinds(h.cost)), n = C.shops * 5; let q = Math.pow(1 - p, n), s = 0;
      for (let i = 0; i < need; i++) { s += q; q *= ((n - i) / (i + 1)) * p / (1 - p); }
      return clamp(1 - s, 0.001, 1) * (locked(h.name) ? 0.15 : 1);
    }
    /* 手上的棋子能凑成哪些真实棋盘。copies：张数；shop：商店里的名字；prefer：{阵容id: 0~1} 已经定了方向时偏向它
     * 排序 = 胜率（对数几率）+ 凑得齐的把握 + 方向 */
    function goals({ copies, level, shop = [], prefer = {}, pop = clamp(level || 4, 4, 6), n = 3, min = 0.5 }) {
      const out = [];
      for (const e of L) {
        if (e.pop !== pop) continue;
        const have = e.names.filter((x) => copies[x] > 0); if (have.length / pop < min) continue;
        if (e.names.some((x) => !copies[x] && never(x))) continue;                    // 过了解锁的时间，这局拿不到了
        const miss = [], stars = []; let p = 1;
        for (const x of e.names) {
          const c = copies[x] || 0, want = e.own[x] >= 3 ? 9 : e.own[x] === 2 ? 3 : 1; if (c >= want) continue;
          const sh = shop.filter((y) => y === x).length; p *= luck(resolve(x), want - c - sh, Math.max(level || pop, 3));
          (c ? stars : miss).push({ name: x, need: want - c, star: e.own[x], inShop: sh > 0 });
        }
        const lean = e.comps.reduce((a, [id, k]) => a + (prefer[id] || 0) * k / e.n, 0);
        out.push({ id: e.names.map((x) => x + e.own[x]).join(), pop, names: e.names, own: e.own, have, miss, stars, win: e.win, rounds: e.n, roll: e.roll, comps: e.comps, sure: p, score: logit(e.win) * Math.min(1, e.w / 2.5) + C.easy * Math.log(p) + 0.5 * lean });
      }
      return out.sort((a, b) => b.score - a.score).slice(0, n);
    }
    /* 人口再涨一个以后，带着这些人的棋盘平均赢多少：前期强、后面掉队的要提前换 */
    function later(names) {
      const pop = names.length + 1; let a = 0, b = 0, r = 0;
      for (const e of L) { if (e.pop !== pop) continue; const k = names.filter((n) => e.own[n]).length / names.length; if (k < 0.7) continue; const w = k ** 4 * e.w; a += w * e.win; b += w; r += e.n; }
      return b > 1 && r >= 100 ? { pop, win: a / b, rounds: r } : null;
    }
    /* 这种开局的人后来走成哪几套：按“这个棋盘有几成棋子在手上”加权，再按各阵容的回合数分 */
    function lanes(copies, level) {
      const s = {}; let all = 0; const lv = clamp(level || 4, 4, 6);
      for (const e of L) {
        if (Math.abs(e.pop - lv) > 1 || !e.comps.length) continue;
        const k = e.names.filter((n) => copies[n] > 0).length / e.pop; if (k < C.minSim) continue;
        const w = k ** C.pow * Math.sqrt(e.n), tot = e.comps.reduce((a, [, x]) => a + x, 0);
        for (const [id, x] of e.comps) { s[id] = (s[id] || 0) + w * x / tot; all += w * x / tot; }
      }
      return Object.entries(s).map(([id, v]) => ({ id, share: v / (all + 2) })).sort((a, b) => b.share - a.share);      // +2：只沾一点边时不硬说
    }
    /* 走这几套的人用得上谁（0~1）：最后阵容里有的算 1，只在 5、6 人口顶一阵的算 0.6 */
    function lean(ls) {
      const out = {}, all = ls.reduce((a, l) => a + l.share, 0) || 1;
      for (const l of ls) {
        const c = comps.find((x) => String(x.id) === String(l.id)), v = {}; if (!c) continue;
        for (const e of L) if (e.pop >= 5 && e.comps.some(([id]) => id === String(l.id))) for (const n of e.names) v[n] = 0.6;
        for (const h of c.heroes) { const r = resolve(h.name); if (r) v[r.name] = 1; }
        for (const [n, x] of Object.entries(v)) out[n] = (out[n] || 0) + x * l.share / all;
      }
      return out;
    }
    return { lean, ok: L.length >= 12, size: L.length, adjust, rate, mean, near, goals, later, lanes, beta, boards: L };
  }

  /* 旧数据里没有 early（更新数据之后才有）：先用每套阵容各人口最常见的那一个棋盘顶着 */
  function fromComps(comps) {
    const out = {};
    for (const c of comps) for (const [pop, b] of Object.entries(c.builds || {})) {
      if (+pop > 6 || b.win == null) continue;
      const hs = b.heroes.map((h) => [h.name, h.star || 1]).sort(), e = (out[JSON.stringify(hs)] ||= { pop: +pop, heroes: hs, n: 0, won: 0, comps: {} });
      e.n += b.sample; e.won += b.sample * b.win / 100; e.comps[c.id] = (e.comps[c.id] || 0) + b.sample;
    }
    return Object.values(out);
  }
  /* 几级在哪个回合到：三篇攻略（连胜/连败/常规）和国服攻略一致的是 3-5 到 7 级；连胜早升，连败晚升 */
  const CURVE = { mid: { "2-1": 4, "2-5": 5, "3-2": 6, "3-5": 7, "4-2": 8, "5-5": 9 }, win: { "2-1": 4, "2-5": 5, "3-1": 6, "3-5": 7, "4-2": 8, "5-2": 9 }, lose: { "2-3": 4, "2-7": 5, "3-2": 6, "3-5": 7, "4-2": 8, "5-5": 9 } };
  root.Early = { create, fromComps, CURVE };
})(typeof window !== "undefined" ? window : globalThis);
