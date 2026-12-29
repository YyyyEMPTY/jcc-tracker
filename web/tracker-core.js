/* 金铲铲记阵容的计算核：不碰 DOM、不碰网络，可在 Node 里单测。 */
(function (root) {
  "use strict";
  const DEFAULT_POOL = [30, 25, 18, 10, 9];

  function copyOf(star) { return star >= 3 ? 9 : star === 2 ? 3 : 1; }

  /** 一帧里外观认定的结果 → 各家已确认张数 + 未确认数量。 */
  function tally(units, obs) {
    const counts = {};
    let unknownField = 0, unknownBench = 0, unknownCopies = 0;
    units.forEach((u, i) => {
      const name = obs && obs[i] && obs[i].sure && obs[i].name ? obs[i].name : null;
      if (name) counts[name] = (counts[name] || 0) + copyOf(u.star || 1);
      else {
        if (u.bench) unknownBench++; else unknownField++;
        unknownCopies += copyOf(u.star || 1);
      }
    });
    return { counts, unknownField, unknownBench, unknownCopies };
  }

  /** 多个“看对手棋盘”的快照 → 合并成全场对手已确认。 */
  function summarizeScouts(scouts, rosterByName) {
    const byName = {}, costConfirmed = {};
    let confirmed = 0, unknownCopies = 0, unknownField = 0, unknownBench = 0, seen = 0, loose = 0;
    for (const sc of scouts || []) {
      if (sc && sc.loose) { loose++; continue; }        // 没认出来在看谁 / 右侧列表里找不到：不计入剩余
      seen++;
      for (const [n, c] of Object.entries((sc && sc.counts) || {})) {
        if (!rosterByName[n]) continue;
        byName[n] = (byName[n] || 0) + c; confirmed += c;
        const cost = +(rosterByName[n].cost ?? rosterByName[n].price ?? 0) || 0;
        costConfirmed[cost] = (costConfirmed[cost] || 0) + c;
      }
      unknownCopies += (sc && sc.unknownCopies) || 0;
      unknownField += (sc && sc.unknownField) || 0;
      unknownBench += (sc && sc.unknownBench) || 0;
    }
    return { byName, costConfirmed, confirmed, unknownCopies, unknownField, unknownBench, seen, loose };
  }

  /** 两份快照确认的棋子名单有多像（Jaccard，0..1）：判断“是不是同一家”的兜底依据。 */
  function rosterOverlap(a, b) {
    const A = new Set(Object.keys(a || {})), B = new Set(Object.keys(b || {}));
    if (!A.size || !B.size) return 0;
    let n = 0;
    for (const x of A) if (B.has(x)) n++;
    return n / (A.size + B.size - n);
  }

  /**
   * total: 这张牌的总张数；mine: 自己已有（几张）；opp: 已确认对手持有；
   * inShop: 自己当前商店里这张牌（还在店里，暂时拿不到）；tier: 当前等级该费出现率（百分数）
   * costTotal: 该费所有牌总张数；costOwned/costConfirmed/costShop: 该费已确认不在池中的数量
   * 返回 remaining（上限）、usable（再扣当前商店）与 probability（每格 %）。
   */
  function computeMetrics(v) {
    const total = Math.max(0, +v.total || 0), mine = Math.max(0, +v.mine || 0), opp = Math.max(0, +v.opp || 0);
    const inShop = Math.max(0, +v.inShop || 0);
    const remaining = Math.max(0, total - mine - opp);
    const usable = Math.max(0, remaining - inShop);
    const costAvailable = Math.max(0, (+v.costTotal || 0) - (+v.costOwned || 0) - (+v.costConfirmed || 0) - (+v.costShop || 0));
    const tier = v.tier == null ? null : +v.tier;
    let probability = null;
    if (tier != null && Number.isFinite(tier) && costAvailable > 0 && usable > 0) probability = +tier * usable / costAvailable;
    return { remaining, usable, probability, costAvailable };
  }

  /** 关注名单 = 手动选的在前，本局自动加的接在后面（去重）。 */
  function mergeMarks(manual, auto) {
    const out = [...new Set(manual || [])];
    for (const n of auto || []) if (!out.includes(n)) out.push(n);
    return out;
  }

  /**
   * 自动关注：names 是这一帧认作“确定的上场棋子”的名字，skip 是已经在关注里或本局被手动移掉的。
   * 一个名字要连续 holdMs 毫秒都出现在 names 里才加进来；中途缺席超过 gapMs 毫秒就重新计时。
   * state: { 名字: { first, last } }；返回 { add: 这次可以加的名字, state: 新的 state }。
   */
  function autoMarkStep(state, names, skip, now, holdMs = 1500, gapMs = 1000) {
    const skipSet = new Set(skip || []);
    const seen = [...new Set(names || [])].filter((n) => !skipSet.has(n));
    const wait = {};
    for (const [n, r] of Object.entries(state || {})) {
      if (!skipSet.has(n) && now - r.last <= gapMs) wait[n] = { first: r.first, last: r.last };
    }
    const add = [];
    for (const n of seen) {
      const r = wait[n];
      wait[n] = r ? { first: r.first, last: now } : { first: now, last: now };
      if (now - wait[n].first >= holdMs) { add.push(n); delete wait[n]; }
    }
    return { add, state: wait };
  }

  /**
   * 自动关注的清理：auto 里不在 present 里的名字（卖了、换下了），连续缺席 holdMs 毫秒、且至少 minFrames 帧之后移出。
   * 两帧之间隔了超过 2 秒就重新计时（中间没在识别）。state: { 名字: { first, last, n } }；返回 { drop: [...], state: 新 state }。
   */
  function autoMarkDrop(state, present, auto, now, holdMs = 8000, minFrames = 5) {
    const has = new Set(present || []), wait = {}, drop = [];
    for (const n of auto || []) {
      if (has.has(n)) continue;
      const r = (state || {})[n];
      const w = r && now - r.last <= 2000 ? { first: r.first, last: now, n: r.n + 1 } : { first: now, last: now, n: 1 };
      if (now - w.first >= holdMs && w.n >= minFrames) drop.push(n); else wait[n] = w;
    }
    return { drop, state: wait };
  }

  /**
   * 回合号推进 / 回退的判定（防 OCR 读错一位）。state: { code, up, upN, down, downN, downAt }。
   * 变大要连续 upFrames 帧才认（3-2 读成 7-2 这种一闪不算）；变小要连续 downFrames 帧、且至少 downMs 毫秒才算新的一局。
   * 返回 { code: 认定的回合号, reset: 是不是新的一局, state: 新 state }。
   */
  function stageTick(s, code, now, upFrames = 3, downFrames = 5, downMs = 1500) {
    const fresh = (c) => ({ code: c, up: 0, upN: 0, down: 0, downN: 0, downAt: 0 });
    if (!s || !s.code) return { code, reset: false, state: fresh(code) };
    if (code === s.code) return { code: s.code, reset: false, state: fresh(s.code) };
    if (code > s.code) {
      const upN = s.up === code ? s.upN + 1 : 1;
      if (upN >= upFrames) return { code, reset: false, state: fresh(code) };
      return { code: s.code, reset: false, state: { ...fresh(s.code), up: code, upN } };
    }
    const downN = s.down === code ? s.downN + 1 : 1, downAt = s.down === code ? s.downAt : now;
    if (downN >= downFrames && now - downAt >= downMs) return { code, reset: true, state: fresh(code) };
    return { code: s.code, reset: false, state: { ...fresh(s.code), down: code, downN, downAt } };
  }

  /**
   * 羁绊栏 rows（[{t, n}]，n=人数）里最高的那个：人数最多；并列取靠前的。
   * 返回 { t, n } 或 null。
   */
  function highestTrait(rows) {
    let best = null;
    for (const r of rows || []) {
      if (!r || !r.t || !(r.n > 0)) continue;
      if (!best || r.n > best.n) best = { t: r.t, n: r.n };
    }
    return best;
  }

  /**
   * 用羁绊栏 rows 去套高分段阵容（comps.json 的 33 套：c.traits 是这套阵容的羁绊名单）。
   * 打分：这套阵容覆盖了多少「羁绊人数」（加权覆盖率）。置信要同时满足：
   *   最高分 ≥ 0.55 且 比第二名高 ≥ 0.2 —— 不然就不估，交给“最高羁绊”兜底。
   * rows: [{t, n}]；comps: [{id, name, tier, traits:[名字]}]
   * 返回 { id, name, tier, share, gap, runnerUp, confident } 或 null（没有数据）。
   */
  function estimateComp(rows, comps) {
    const rs = (rows || []).filter((r) => r && r.t && r.n > 0);
    const total = rs.reduce((s, r) => s + r.n, 0);
    if (!total || !comps || !comps.length) return null;
    const scored = comps.map((c) => {
      const set = new Set(c.traits || []);
      let hit = 0;
      for (const r of rs) if (set.has(r.t)) hit += r.n;
      return { id: c.id, name: c.name, tier: c.tier || "", share: hit / total };
    }).sort((a, b) => b.share - a.share);
    const top = scored[0], second = scored[1] || { name: "", share: 0 };
    const gap = top.share - second.share;
    const confident = top.share >= 0.55 && gap >= 0.2;
    // 置信分档：high 够信 / mid 倾向 / low 存疑（页面据此显示 预估 / 预估~ / 预估?）
    const level = confident || (top.share >= 0.85 && gap >= 0.12) ? "high" : (top.share >= 0.7 && gap >= 0.12 ? "mid" : "low");
    return { ...top, gap, runnerUp: second.name || "", confident, level };
  }

  // 粗略战力（只为“打每家的胜率倾向”，不是精确值）：
  // 棋子 = 费用底分 × 星级系数（1★1 / 2★2.1 / 3★4.5），每件装备 +0.55×底分（最多 3 件）；
  // 羁绊：人数 n>=2 的每个额外人数 +0.5 分。
  function powerScore(units, traits) {
    const base = [0, 1, 1.5, 2.3, 3.6, 5], starMult = [0, 1, 2.1, 4.5];
    let p = 0;
    for (const u of units || []) {
      const b = base[Math.max(0, Math.min(5, +u.cost || 0))] || 0;
      const sm = starMult[Math.max(0, Math.min(3, +u.star || 0))] || 0;
      if (!b || !sm) continue;
      p += b * sm + Math.min(3, +u.items || 0) * 0.55 * b;
    }
    for (const r of traits || []) { const n = (r && +r.n) || 0; if (n >= 2) p += 0.5 * (n - 1); }
    return +p.toFixed(2);
  }
  // 我方战力 vs 对手战力 → 胜率（logistic；同战力=50%；强者越强趋近 92%/8%）；任一方为 0 → null
  function winProb(mine, opp) {
    const a = +mine || 0, b = +opp || 0;
    if (!(a > 0) || !(b > 0)) return null;
    const d = (a - b) / (a + b);
    return Math.min(0.92, Math.max(0.08, 1 / (1 + Math.exp(-d / 0.26))));
  }

  // 预选常用阵容推荐（只看用户预选的阵容）：羁绊契合 + 当前商店来牌 + 本局刷到过的牌
  // mineTraits: [{t,n}] 我当前羁绊；shop: 当前商店牌名[]；seen: 本局商店出现过的牌 {name:1}；comps: 预选阵容
  function recommendComps(mineTraits, shop, seen, comps, opts) {
    const w = Object.assign({ trait: 0.5, shop: 0.3, seen: 0.2 }, opts || {});
    const rs = (mineTraits || []).filter((r) => r && r.t && r.n > 0);
    const total = rs.reduce((s, r) => s + r.n, 0);
    const sh = (shop || []).filter(Boolean);
    const out = [];
    for (const c of comps || []) {
      if (!c) continue;
      const traits = new Set((c.traits || []).map((t) => (typeof t === "string" ? t : (t && (t.t || t.name)) || "")).filter(Boolean));
      const heroes = (c.heroes || []).map((h) => {
        if (typeof h === "string") return { name: h, w: 1 };
        const nm = (h && (h.name || h.hero)) || "";
        const wt = h && (h.carry ? 2 : h.subCarry ? 1.4 : h.core ? 1.5 : 1);
        return nm ? { name: nm, w: wt } : null;
      }).filter(Boolean);
      const hset = new Map(heroes.map((h) => [h.name, h.w]));
      let traitHit = 0;
      for (const r of rs) if (traits.has(r.t)) traitHit += r.n;
      const fitTrait = total ? traitHit / total : 0;
      let shopW = 0; const hits = [];
      for (const nm of sh) if (hset.has(nm)) { shopW += hset.get(nm); if (!hits.includes(nm)) hits.push(nm); }
      const fitShop = Math.min(1, shopW / 6);
      const seenHits = heroes.filter((h) => seen && seen[h.name]).length;
      const fitSeen = heroes.length ? seenHits / heroes.length : 0;
      const score = w.trait * fitTrait + w.shop * fitShop + w.seen * fitSeen;
      out.push({ id: c.id, name: c.name, tier: c.tier || "", score: +score.toFixed(3), fitTrait: +fitTrait.toFixed(3), fitShop: +fitShop.toFixed(3), fitSeen: +fitSeen.toFixed(3), shopHits: hits, seenHits, heroNames: heroes.map((h) => h.name) });
    }
    return out.sort((a, b) => b.score - a.score || b.fitShop - a.fitShop || b.fitTrait - a.fitTrait);
  }

  // 「确认阵容」：比预估更严，防 wide-trait 攻略阵容乱确认——
  // 条件：我的总羁绊人数≥4；我的羁绊人数落在该阵容 traits 的占比 share≥0.8；且该阵容的 traits 里被我覆盖到的比例 cov≥0.5；
  // 多个满足时挑 score=share*0.6+cov*0.4-0.01*traits数 最高的（精准阵容优先）。
  function confirmComp(rows, comps) {
    const rs = (rows || []).filter((r) => r && r.t && r.n > 0);
    const tot = rs.reduce((s, r) => s + r.n, 0);
    if (tot < 4) return null;
    const mine = new Map(rs.map((r) => [r.t, r.n]));
    let best = null;
    for (const c of comps || []) {
      const ts = [...new Set((c.traits || []).map((t) => (typeof t === "string" ? t : (t && (t.t || t.name)) || "")).filter(Boolean))];
      if (!ts.length) continue;
      let hit = 0, covN = 0;
      for (const t of ts) { const n = mine.get(t) || 0; if (n > 0) covN++; hit += n; }
      const share = hit / tot, cov = covN / ts.length;
      if (share < 0.8 || cov < 0.5) continue;
      const score = share * 0.6 + cov * 0.4 - ts.length * 0.01;
      if (!best || score > best.score) best = { id: c.id, name: c.name, share: +share.toFixed(3), cov: +cov.toFixed(3), score: +score.toFixed(3) };
    }
    return best;
  }

  root.TrackerCore = { DEFAULT_POOL, copyOf, tally, summarizeScouts, rosterOverlap, computeMetrics, mergeMarks, autoMarkStep, autoMarkDrop, stageTick, highestTrait, estimateComp, powerScore, winProb, recommendComps, confirmComp };
})(typeof window !== "undefined" ? window : globalThis);
