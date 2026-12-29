/* 从羁绊栏反推场上是哪几个棋子。
 *   readPanel  羁绊栏文字框 → 每个羁绊的人数
 *   infer      羁绊人数 + 等级 + 买牌记录 → 最可能的上场棋子，以及“哪几个很确定”
 *
 * 原理：S19 的 94 个棋子里几乎每个的羁绊组合都不一样，人数对得上的组合往往只有一两种。
 * 羁绊太多、栏里显示不下时（平板满 7 行，电脑版满 10 行），看不见的羁绊只可能是没激活的，用这一条继续排除。
 * 纯函数，不碰页面，方便单独测试。
 */
"use strict";
(function (root) {
  const key = (s) => String(s || "").replace(/[（(].*?[)）]|[\s·・]/g, "");
  const MAX_ROWS = 7;
  const VARY = "合奏";   // 游戏说明：每局会有不同的一组棋子获得【合奏】。资料里写不全，人数对不上，反推时不看它
  const KDA = "K/DA";    // K/DA 的英雄数按“总星级”显示（3★ 莉莉娅 一个人就显示 3，突破 3|5|7|10|13|15）→ 不能当人数核对
  const SERA_DYN = ["独立音乐人", "明日新星", "超级巨星"];  // 萨勒芬妮的羁绊名随 3 星进度（1★/明日新星/超级巨星）变

  function readPanel(boxes, breaks, asp) {
    const names = Object.keys(breaks).map((n) => ({ n, k: key(n) })).sort((a, b) => b.k.length - a.k.length);
    const out = {}, rows = [];
    for (const b of boxes) {
      const t = names.find((x) => x.k === key(b.t)); if (!t || out[t.n]) continue;
      const near = (o) => o !== b && o.y > b.y - b.h * 0.5 && o.y < b.y + b.h * 2.1;
      // 名字左边的小方块 = 人数（只有激活的羁绊才有）
      const badge = boxes.find((o) => near(o) && /^\d{1,2}$/.test(o.t) && o.x + o.w < b.x + b.h * asp * 0.6 && b.x - o.x < b.h * asp * 3.2 && o.y < b.y + b.h * 1.3);
      // 名字下面一行 = 档位（3/5/7）或 人数/下一档（1/2）
      const below = boxes.find((o) => near(o) && o !== badge && /^\d+(\/\d+)*$/.test(o.t) && Math.abs(o.x - b.x) < b.h * asp * 1.5 && o.y > b.y + b.h * 0.4);
      const br = breaks[t.n] || [], first = br[0] || 1;
      const m = below && /^(\d{1,2})\/(\d{1,2})$/.exec(below.t);
      let count = null, min = 1;
      if (badge && +badge.t >= 1 && +badge.t <= 15) count = +badge.t;
      else if (m && +m[2] === first && +m[1] < first) count = +m[1];
      else if (first === 1 && br.length === 1) count = 1;
      else if (below) min = first;                  // 看得到档位、没读到人数：只知道至少激活了第一档
      out[t.n] = { count, min: count ?? min };
      rows.push({ trait: t.n, count, min: count ?? min, box: b });
    }
    return rows;
  }

  /* ctx.maxCost：各等级一般能拿到的最高费用，用来分辨羁绊完全相同的棋子（伊莉丝 1 费 / 希瓦娜 4 费）
   * opts: { rows:[{trait,count,min}], size:等级, owned:{棋子:星}, emblems:{羁绊:件数}, maxRows, limitMs } */
  function infer(opts, ctx) {
    const { breaks, popular = {}, maxCost = {} } = ctx, { size, owned = {}, emblems = {}, last, pics = {} } = opts;   // pics：单看长相认出来的 {棋子:多像}
    const rows = opts.rows.filter((r) => r.trait !== VARY && r.trait !== KDA);
    const roster = ctx.roster.map((h) => {
      const traits = h.traits.filter((t) => t !== VARY && t !== KDA);
      return traits.length === h.traits.length ? h : { ...h, traits };
    });
    // 萨勒芬妮的专属羁绊（独立音乐人/明日新星/超级巨星）面板上一出现，就说明她在场上：直接锁定她，剩下的人照常推
    const sera = rows.some((r) => SERA_DYN.includes(r.trait))
      ? roster.find((h) => h.name === "萨勒芬妮" || h.traits.some((t) => SERA_DYN.includes(t))) : null;
    if (rows.length < 2 || !size) return null;
    const full = opts.rows.length >= (opts.maxRows || MAX_ROWS), seen = new Set(rows.map((r) => r.trait));
    const exact = {}, loose = {};
    for (const r of rows) {
      if (r.count != null) exact[r.trait] = Math.max(0, r.count - (emblems[r.trait] || 0)); else loose[r.trait] = r.min;
    }
    const active = (t, n) => n >= ((breaks[t] || [])[0] || 99);
    // 名册里没有棋子的羁绊没法核对（萨勒芬妮的“明日新星/超级巨星”看她升到几星才决定，是动态的），
    // 硬要凑个数只会让整局都推不出来。这种羁绊先不约束，只当它不存在。
    for (const t of Object.keys(exact)) {
      if (!roster.some((h) => h.traits.includes(t))) { delete exact[t]; loose[t] = 0; }
    }
    // 看不见的羁绊只有在栏满了的时候才可能存在
    const pool = roster.filter((h) => h.traits.length && (!sera || h.name !== sera.name) && (full || h.traits.every((t) => seen.has(t))) && h.traits.every((t) => exact[t] !== 0));
    const t0 = Date.now(), limit = opts.limitMs || 150, deadline = opts.deadline || Infinity;
    let timeout = false;
    /* allow：0 = 人数必须分毫不差；1 = 每个羁绊的人数允许差 1。
       差 1 的现实原因：名册里少了一个棋子（数据不全）、面板上那个数读错了一位、纹章算进了人数。
       差得少的解排前面；sure 仍然只取几家都一样的那些名字，所以兜底不会乱认。 */
    function search(target, emblem, allow = 0, until = Math.min(t0 + limit, deadline)) {
      const sols = [], done = new Set();
      (function go(rem, left, excl, cur, hid) {
        if (sols.length >= 600) return;
        if (Date.now() > until) { timeout = true; return; }
        const need = Object.keys(rem).filter((t) => rem[t] > 0);
        const over = Object.values(rem).filter((v) => v < 0).length;       // 多出来的人数
        const short = need.reduce((a, t) => a + rem[t], 0);                // 还差的人数
        // 兜底层：每个羁绊各允许差 1（名册缺人 / 纹章多算一个人 / 面板读错数）
        if (!need.length || (allow && need.every((t) => rem[t] <= allow))) {
          const k = cur.map((h) => h.name).sort().join("|");
          if (done.has(k) || left < 0) return; done.add(k);
          for (const [t, m] of Object.entries(loose)) if ((hid[t] || 0) < m) return;
          sols.push({ units: cur.slice(), left, emblem, dev: over + short });
          if (!need.length) return;
        }
        if (left <= 0) return;
        let best = null;                           // 先定候选最少的羁绊
        for (const t of need) {
          const c = pool.filter((h) => !excl.has(h.name) && h.traits.includes(t) && h.traits.every((x) => !(x in rem) || rem[x] > 0 || (allow && rem[x] === 0)));
          if (c.length < rem[t] - allow) return;
          if (!c.length) continue;                   // 这个羁绊凑不齐了：放过它，差的数量已经算进 dev
          if (!best || c.length < best.length) best = c;
        }
        if (!best) return;                              // 这个分支已经凑不出候选了
        for (const h of best.sort((a, b) => (owned[b.name] ? 1 : 0) - (owned[a.name] ? 1 : 0) || (popular[b.name] || 0) - (popular[a.name] || 0))) {
          const ex = new Set(excl); ex.add(h.name);       // 每个分支各自排除，不能沿用上一个分支的
          const r = { ...rem }, hd = { ...hid }; let bad = false;
          for (const x of h.traits) {
            if (x in r) r[x]--;
            else { hd[x] = (hd[x] || 0) + 1; if (!(x in loose) && active(x, hd[x])) bad = true; }   // 激活的羁绊一定会显示
          }
          if (!bad) { cur.push(h); go(r, left - 1, ex, cur, hd); cur.pop(); }
        }
      })(target, size - (sera ? 1 : 0), new Set(), [], {});
      return sols;
    }
    let sols = search(exact, null);
    if (!sols.length && !timeout) {                // 推不出来：允许每个羁绊各差 1（名册缺人/读错数/纹章）
      sols = search(exact, null, 1, Math.min(Date.now() + (opts.limitMs2 || 250), deadline));
    }
    if (!sols.length && !timeout) {                // 可能有人戴着转职纹章：某个羁绊少算一个再试
      const until = Math.min(Date.now() + (opts.limitMs2 || 250), deadline);
      for (const t of Object.keys(exact)) if (exact[t] > 1) sols.push(...search({ ...exact, [t]: exact[t] - 1 }, t, 0, until));
      for (const s of sols) if (s.dev == null) s.dev = 1;                   // 少算一个也是差 1
    }
    if (!sols.length) return null;
    if (sera) for (const s of sols) s.units.push(sera);      // 锁定萨勒芬妮（她不算在凑人数的解里）
    const top = Math.max(1, ...Object.values(popular)), inPool = new Set(pool.map((h) => h.name));
    // 一个棋子“意外”的程度：买过、上一次也在场 0；买过但一直没上场 0.3（可能早卖了）；没有买牌记录、但上一次在场 0.45；全新的 1 左右，要解锁的再加一点
    const was = new Set(last || []);
    const cost = (s) => s.units.reduce((a, h) => a + (pics[h.name] ? 0.15 : 1) * (owned[h.name] ? (was.has(h.name) ? 0 : 0.3) : was.has(h.name) ? 0.45 : 1 + (h.unlock ? 0.4 : 0) + 0.15 * Math.max(0, h.cost - 3) + (h.cost > (maxCost[size] || 9) ? 0.6 : 0) - 0.3 * Math.sqrt((popular[h.name] || 0) / top)), 0)
      + s.left * (full ? 1.2 : 0.6) + (s.emblem ? 0.5 : 0) + (s.dev || 0) * 1
      + 0.8 * Object.keys(pics).filter((n) => inPool.has(n) && !s.units.some((h) => h.name === n)).length;      // 画面上明明有它，组合里却没有
    for (const s of sols) s.cost = cost(s);
    sols.sort((a, b) => a.cost - b.cost);
    const close = sols.filter((s) => s.cost < sols[0].cost + 0.5);
    if (last?.length) {                             // 差不多可能的几种里，先选和上一次最像的，免得来回跳；确不确定仍然看全部几种
      const like = (s) => s.units.filter((h) => last.includes(h.name)).length;
      close.sort((a, b) => like(b) - like(a) || a.cost - b.cost);
    }
    const pick = close[0];
    const names = pick.units.map((h) => h.name);
    const sure = names.filter((n) => close.every((s) => s.units.some((h) => h.name === n)));
    return { names, sure, hidden: pick.left, emblem: pick.emblem, full, solutions: sols.length, tied: close.length, timeout, dev: pick.dev || 0 };
  }
  root.BoardReader = { readPanel, infer, MAX_ROWS, VARY };
})(typeof window !== "undefined" ? window : globalThis);
