/* 装备权重：把几种真实对局信息合成一个“预计名次变化”（正数 = 名次更好），单位是“名”。
 *
 *   1. 同类经验  这件装备给其他同类棋子（坦克/物理/法术）带时，名次普遍变好还是变差；再加一点“多少人这样带”。
 *   2. 这个棋子  它自己带这件时的真实名次。
 *   3. 这套阵容  和你现在这几个核心一起上场时，带这件的真实名次。装备对全队的帮助（破甲、重伤、护盾、拖时间……）都体现在这里，
 *                所以“自己战力一般、但对阵容提升大”的装备能被推上来。
 *
 * 权重不是写死的：每一层按“误差有多大”自动分配（局数越多越可信，局数少就更相信上一层）。
 *   预计 = 阵容权重 × 阵容里的表现 + (1 − 阵容权重) × [ 棋子权重 × 棋子自己的表现 + (1 − 棋子权重) × 同类经验 ]
 *
 * 这些系数怎么来的（2026-12-12，19.1a，见 PROJECT_PROGRESS.md）：
 *   - 拿 10 套阵容的 19.1a 对局去预测另一段时间（19.1 12/08）里同阵容的装备名次：阵容内 0.51，棋子整体 0.27，技能推算 0.01。
 *   - 拿掉某个棋子、用同类棋子预测它：同类经验约 1.0，人数每差 2.7 倍约 0.07 名，技能推算 0 上下。
 *   所以技能推算（web/mech.js）只用来判断“合不合适”，不参与这里的排序。
 *
 * 最后打五折（real）：活得久的人装备多，才会补离子火花、大天使、纳什之牙这类装备，所以表面上的名次差有一半是假象。
 *   在“三个核心都带满 9 件”的对局里比（装备一样多），名次差只剩 0.50±0.05。
 *   打折以后仍然是相关不是因果，只用来排先后。
 * 纯函数，不碰页面。
 */
"use strict";
(function (root) {
  const DEFAULTS = {
    s2: 5.3,                                         // 一局名次的方差（1~8 名大致均匀 = 5.25）
    item: 0.05,                                      // 同一件装备的总体效应有多分散（方差）
    heroGrid: [0.005, 0.01, 0.02, 0.03, 0.04, 0.06, 0.08, 0.12],   // 棋子之间的差异（方差）：每个补丁从数据里自动挑最合适的
    comp: 0.02,                                      // 换一套阵容，同一件装备的表现会差多少（方差）
    use: 0.07, useMin: -0.3,                         // “多少人带”：人数每差 2.7 倍约 0.07 名，最多扣 0.3 名
    real: 0.5, rest: 0.002,                          // 表面名次差打几折才是装备的作用；打完折以后还剩的误差（方差）
    perItem: 1.6,                                    // 换算给战力用：1 名 ≈ 一件装备价值的 1.6 倍（估计值）
    min: 0.6, max: 1.6,
    swap: { d: 0.05, p: 0.85, sample: 40, safe: 2 }, // 建议换装的门槛：打折后至少好 0.05 名、把握 85%、两件都有 40 局以上；
                                                     // safe：几件都够格时，挑“预计 − 2 倍误差”最高的，免得总挑中被高估的
  };
  const phi = (z) => { const t = 1 / (1 + 0.2316419 * Math.abs(z)), d = 0.39894 * Math.exp(-z * z / 2), p = d * t * (0.31938 + t * (-0.356564 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; };

  /* outcomes: heroes.json 的 heroes；groupOf(hero) → tank/ad/ap；skip：检验时假装没见过这个棋子 */
  function create({ outcomes = {}, groupOf, has, config = {}, skip = null }) {
    const C = { ...DEFAULTS, ...config, swap: { ...DEFAULTS.swap, ...(config.swap || {}) } };
    /* 一个棋子的装备表 → 相对“它平均一件装备”的名次差 */
    function table(items) {
      let a = 0, n = 0; for (const i of items) if (i.avg != null) { a += i.avg * i.sample; n += i.sample; }
      const mean = n ? a / n : 0; let use = 0; for (const i of items) if (i.avg != null) use += i.sample / n * Math.log((i.sample + 3) / n);
      return { mean, n, use, by: Object.fromEntries(items.filter((i) => i.avg != null).map((i) => [i.name, { y: mean - i.avg, n: i.sample, avg: i.avg }])) };
    }
    const own = {}; for (const [h, d] of Object.entries(outcomes)) if (has(h)) own[h] = table(d.items || []);

    /* 同类经验：每件装备在坦克/物理/法术三类里的总体效应，顺便估出“棋子之间差多少” */
    const kin = { tank: { by: {} }, ad: { by: {} }, ap: { by: {} } }, rows = { tank: [], ad: [], ap: [] };
    for (const [h, t] of Object.entries(own)) if (h !== skip) for (const [i, x] of Object.entries(t.by)) if (x.n >= 20) rows[groupOf(h)].push({ h, i, ...x });
    for (const g of Object.keys(rows)) {
      const by = {}; for (const r of rows[g]) (by[r.i] ||= []).push(r);
      const stat = (L, t2, except) => { let w = 1 / C.item, s = 0; for (const r of L) if (r.h !== except) { const k = 1 / (t2 + C.s2 / r.n); w += k; s += k * r.y; } return { m: s / w, v: 1 / w }; };
      let best = null;
      if (rows[g].length >= 30) for (const t2 of C.heroGrid) {      // 最大似然：拿掉自己后，用别的棋子预测它
        let ll = 0; for (const L of Object.values(by)) for (const r of L) { const s = stat(L, t2, r.h), v = t2 + C.s2 / r.n + s.v; ll -= 0.5 * (Math.log(v) + (r.y - s.m) ** 2 / v); }
        if (!best || ll > best.ll) best = { ll, t2 };
      }
      kin[g].t2 = best ? best.t2 : 0.04; kin[g].of = (item, hero) => stat(by[item] || [], kin[g].t2, hero);
    }

    /* 这套阵容的真实名次（按需查到后放进来）：{ heroes:[核心棋子], n, items:{棋子:[{name,sample,avg}]} } */
    let lineup = null, line = {};
    function setLineup(x) { lineup = x && x.n ? x : null; line = {}; if (lineup) for (const [h, L] of Object.entries(lineup.items || {})) if (has(h)) line[h] = table(L); memo.clear(); }

    const memo = new Map();
    /* 一件装备给一个棋子：预计好几名、误差、各层占多少权重 */
    function score(hero, item) {
      const k = hero + "|" + item; let r = memo.get(k); if (r) return r;
      const g = groupOf(hero), K = kin[g].of(item, hero), t2 = kin[g].t2, T = hero === skip ? null : own[hero], o = T?.by[item], c = line[hero]?.by[item];
      const use = T?.n ? Math.max(C.useMin, C.use * (Math.log(((o?.n || 0) + 3) / T.n) - T.use)) : 0;
      let m = K.m + use, v = K.v + t2; const wo = o ? v / (v + C.s2 / o.n) : 0;
      if (o) { m = wo * o.y + (1 - wo) * m; v = v * (1 - wo); }
      const heroD = m; v += c ? C.comp : 0;
      const wc = c ? v / (v + C.s2 / c.n) : 0;
      if (c) { m = wc * c.y + (1 - wc) * m; v = v * (1 - wc); }
      r = { d: m * C.real, sd: Math.sqrt(v * C.real ** 2 + C.rest), raw: m, heroD: heroD * C.real, own: o || null, comp: c || null, n: o?.n || 0, nc: c?.n || 0,
        w: { comp: wc, own: (1 - wc) * wo, rest: (1 - wc) * (1 - wo) } };
      memo.set(k, r); return r;
    }
    /* 给战力模型用的倍数 */
    const factor = (item, hero) => Math.max(C.min, Math.min(C.max, Math.exp(C.perItem * score(hero, item).d)));
    /* 换装：in 比 out 好几名、有多大把握、够不够格推荐 */
    function swap(hero, neu, old) {
      const a = score(hero, neu), b = score(hero, old), d = a.d - b.d, sd = Math.sqrt(a.sd ** 2 + b.sd ** 2), p = phi(d / sd);
      const seen = (x) => Math.max(x.n, x.nc) >= C.swap.sample, proven = seen(a) && seen(b);
      return { d, p, sure: d - C.swap.safe * sd, proven, ok: proven && d >= C.swap.d && p >= C.swap.p, a, b };
    }
    return { score, factor, swap, setLineup, lineup: () => lineup, kin: (g) => kin[g], config: C };
  }
  root.Weigh = { create, DEFAULTS };
})(typeof window !== "undefined" ? window : globalThis);
