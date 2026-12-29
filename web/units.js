/* 血条旁边那个棋子是谁。
 *   服务端（pc_units.py）给出每个血条的位置、星级、装备，以及“长相特征” e 和模型认识的棋子的像不像 s。
 *   这里把它们和“场上有哪几个棋子”（board.js 反推的）一对一配上，再记住长相，以后单看长相也能认。
 *
 * 三种证据，从强到弱：
 *   1. 模型认识 / 这台电脑以前学会的长相（gal）
 *   2. 场上只剩一个没配上的名字和一个没配上的棋子 → 就是它
 *   3. 谁总是和谁一起出现、一起消失；买牌记录里几星 ↔ 画面上几星
 * 分不清时不给名字，不硬猜。纯函数，不碰页面，方便单独测试。
 */
"use strict";
(function (root) {
  const SAME = 0.86, KEEP = 14, MIN = 0.12;
  const dot = (a, b) => { let s = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { s += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; } return s / Math.sqrt(x * y || 1); };
  const best = (e, ps) => ps.reduce((m, p) => Math.max(m, dot(e, p)), -1);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const create = (gal, known) => ({ gal: gal || {}, known: new Set(known || []), looks: [], prev: [], id: 0, dirty: false });
  function remember(ps, e) {                       // 一个棋子留十来种姿势，太像的不重复存
    if (best(e, ps) > 0.965) return false;
    ps.push(e); if (ps.length > KEEP) ps.splice(1 + Math.floor(Math.random() * (KEEP - 2)), 1); return true;
  }
  // 最好的一对一配法（允许空着）：行 = 棋子，列 = 名字
  function assign(M, m) {
    let dp = new Map([[0, [0, []]]]);
    for (const row of M) {
      const nd = new Map();
      for (const [b, [s, path]] of dp) for (let j = 0; j <= m; j++) {
        if (j < m && (b >> j & 1 || row[j] <= MIN)) continue;
        const k = j < m ? b | 1 << j : b, v = s + (j < m ? row[j] : 0), o = nd.get(k);
        if (!o || v > o[0]) nd.set(k, [v, [...path, j < m ? j : -1]]);
      }
      dp = nd;
    }
    let r = [-1, []]; for (const v of dp.values()) if (v[0] > r[0]) r = v; return r;
  }
  // 单看长相：和某个名字有多像（0~1）
  function alike(st, u, n) {
    const a = clamp(((u.s && u.s[n] || 0) - 0.3) / 0.22, 0, 1), g = st.gal[n];
    return Math.max(a, g && u.e ? clamp((best(u.e, g) - 0.8) / 0.15, 0, 0.95) : 0);
  }
  const knows = (st, n) => st.known.has(n) || !!st.gal[n];

  /* f: { units:[{x,y,star,bench,e,s}], board:[名字]（反推的，没有就 null）, sure:[其中确定的], stars:{名字:几星}（有买牌记录的）, own:[手上有的名字] }
   * 返回每个 unit 的 { name, sure, maybe }，name 为 null 表示分不清，maybe 是还剩哪几种可能；
   * 另外 .full = 场上的人数对得上，.stars = 分不清谁是谁、但星级都一样的那几个名字 → 几星 */
  function observe(st, f) {
    let full = false; const rest = {}, U = f.units, out = U.map(() => ({ name: null, sure: false, maybe: [] })), stars = f.stars || {};
    // f.bench：羁绊栏反推出来的名单含备战席的棋子时，名字要连备战席一起配
    const on = (f.bench ? U.map((u, i) => i) : U.map((u, i) => i).filter((i) => !U[i].bench)).filter((i) => U[i].e);
    // 先归到“长相”：和上一帧同一个位置的、或者很像见过的
    for (const i of on) {
      const u = U[i], was = st.prev.find((p) => p.star === u.star && Math.abs(p.x - u.x) < 12 && Math.abs(p.y - u.y) < 12 && dot(p.e, u.e) > 0.75);
      let k = was && was.look, b = SAME; if (!k) for (const l of st.looks) { const v = best(u.e, l.p); if (v > b && !on.some((j) => j < i && U[j].look === l)) { b = v; k = l; } }
      if (!k) { k = { id: ++st.id, p: [], v: {}, n: 0 }; st.looks.push(k); if (st.looks.length > 80) st.looks.shift(); }
      remember(k.p, u.e); u.look = k;
    }
    st.prev = on.map((i) => ({ x: U[i].x, y: U[i].y, star: U[i].star, e: U[i].e, look: U[i].look }));
    const B = f.board;
    if (B && B.length && on.length && on.length <= 12) {
      full = on.length === B.length; const strange = B.filter((n) => !knows(st, n));   // strange：还不知道长什么样的名字
      const out1 = (u) => Math.max(0, ...[...st.known, ...Object.keys(st.gal)].filter((n) => !B.includes(n)).map((n) => alike(st, u, n)));
      // 1. 认识的先配；更像某个不在名单上的棋子时不配（名单可能错了）
      const M = on.map((i) => B.map((n) => (strange.includes(n) ? 0 : alike(st, U[i], n)))), [tot, pick] = assign(M, B.length), took = new Set(), done = new Set();
      on.forEach((i, r) => {
        const j = pick[r]; if (j < 0) return;
        const N = M.map((x, a) => (a === r ? x.map((v, b) => (b === j ? 0 : v)) : x)), gap = tot - assign(N, B.length)[0];
        // 场上还有没见过的棋子时，“有点像”不能算数：可能就是那个没见过的
        if (gap > 0.14 && M[r][j] > out1(U[i]) - 0.1 && M[r][j] > (strange.length || !full ? 0.9 : 0.3)) { out[i] = { name: B[j], sure: true, maybe: [], v: M[r][j] }; took.add(B[j]); done.add(i); }
        else out[i] = { name: null, sure: false, maybe: [] };
      });
      const L = on.filter((i) => !done.has(i)), N = B.filter((n) => !took.has(n));
      // 2. 记账：这种长相在的时候，哪些名字也在；几星对不对得上
      if (full) for (const l of new Set([...st.looks])) {
        const u = on.map((i) => U[i]).find((x) => x.look === l); if (u) l.n++;
        for (const n of new Set([...B, ...Object.keys(l.v)])) {
          const a = l.v[n] ||= [0, 0, 0, 0], q = B.includes(n);
          if (u && q) { a[0]++; if (stars[n]) a[stars[n] === u.star ? 2 : 3]++; } else if (u || q) a[1]++;
        }
      }
      const fit = (l, n) => { const a = l.v[n]; return a && a[0] >= 3 ? a[0] / (a[0] + a[1]) - 0.8 * a[3] / (a[2] + a[3] + 2) : 0; };
      // 3. 剩下的：只剩一个对一个，或者账上明显就是它
      for (const i of L) {
        const u = U[i], l = u.look, c = N.map((n) => [n, fit(l, n)]).sort((a, b) => b[1] - a[1]), [n, v] = c[0] || [];
        out[i].maybe = N.slice();
        if (!n || !full) continue;
        const rival = Math.max(c[1]?.[1] || 0, ...L.filter((k) => k !== i).map((k) => fit(U[k].look, n)), ...st.looks.filter((x) => x !== l && x.name === n && x.n >= l.n && !on.some((k) => U[k].look === x)).map(() => 0));
        const only = L.length === 1 && N.length === 1;
        if (f.sure && !f.sure.includes(n)) { l.ok = 0; continue; }          // 反推的名字自己都不确定，不能拿来学
        if (only ? !knows(st, N[0]) || alike(st, u, N[0]) > 0.15 : v > 0.55 && v - rival > 0.25) { l.ok = l.name === n ? (l.ok || 0) + 1 : 1; l.name = n; } else { l.ok = 0; continue; }
        if (l.ok < 3) continue;
        out[i] = { name: n, sure: true, maybe: [], only, v };
        const g = st.gal[n] ||= []; if (g.length < KEEP || l.ok % 10 === 0) for (const p of l.p) if (remember(g, p)) st.dirty = true;
      }
      const same = new Set(L.map((i) => U[i].star)); if (full && same.size === 1) for (const n of N) rest[n] = [...same][0];
      // 学错了就忘掉：长得像 n 的在场、n 却不在场上名单里，反复出现说明记错了
      if (full) for (const i of on) { const l = U[i].look, n = l.name; if (n && l.ok >= 3 && !B.includes(n)) { l.no = (l.no || 0) + 1; if (l.no >= 4) { delete st.gal[n]; l.name = null; l.ok = l.no = 0; st.dirty = true; } } else if (n) l.no = 0; }
    }
    // 备战席：只从手上有的名字里挑；手上还有没见过的棋子时不认，免得把它错当成长得像的那个
    const own = [...new Set([...(f.own || []), ...(B || [])])];
    U.forEach((u, i) => {
      if (f.bench || !u.bench || !u.e) return;      // 名单含备战席时，上面已经一起配过了
      const odd = own.some((n) => !knows(st, n)), c = own.map((n) => [n, alike(st, u, n)]).sort((a, b) => b[1] - a[1]), any = Math.max(0, ...Object.keys(u.s || {}).filter((n) => !own.includes(n)).map((n) => alike(st, u, n)));
      if (c.length && !odd && c[0][1] > 0.5 && c[0][1] - (c[1]?.[1] || 0) > 0.2 && c[0][1] > any) out[i] = { name: c[0][0], v: c[0][1], sure: true, maybe: [] };
    });
    return Object.assign(out, { full, stars: rest });
  }
  // 不看羁绊栏，单看长相就很有把握的：帮 board.js 分辨羁绊一样的棋子（伊莉丝 / 希瓦娜）
  function glance(st, units) {
    const r = {};
    for (const u of units) {
      if (u.bench || !u.e) continue;
      const c = [...new Set([...Object.keys(u.s || {}), ...Object.keys(st.gal)])].map((n) => [n, alike(st, u, n)]).sort((a, b) => b[1] - a[1]);
      if (c[0] && c[0][0] !== "其他" && c[0][1] >= 0.8 && c[0][1] - (c[1]?.[1] || 0) > 0.3) r[c[0][0]] = c[0][1];
    }
    return r;
  }
  // 用户说了这个长相是谁
  function teach(st, look, name) {
    const g = st.gal[name] ||= []; for (const p of look.p) remember(g, p);
    look.name = name; look.ok = 3; look.no = 0; st.dirty = true;
  }
  root.UnitNames = { create, observe, glance, teach, assign, dot, alike };
})(typeof window !== "undefined" ? window : globalThis);
