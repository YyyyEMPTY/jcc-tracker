/* 推荐算法：只看“你手上有什么”，不要求先选阵容。
 *   planItems   散件/成装 → 合什么、给谁带
 *   bestBoard   手上的棋子 + 等级 → 上哪几个场面最强
 *   improvements 买谁 / 升星 / 升人口 → 哪个提升最大
 *
 * 数据：jccdata/heroes.json（每个棋子带每件装备的使用率和平均名次、三件套、羁绊各档名次，来自金铲铲大数据）
 *       champions_s19.json（官方各星级血量/攻击）
 * 场面强度是估算值，权重在 strategy.json 的 quality 里可以改。
 * 纯函数，不碰页面，方便单独测试。
 */
"use strict";
(function (root) {
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const DEFAULTS = {
    costPower: { 1: 1, 2: 1.1, 3: 1.25, 4: 1.5, 5: 1.75, 7: 2 },
    starPower: { 1: 1, 2: 1.65, 3: 2.7 },
    traitPower: 0.7, itemPower: 0.4, synergyPower: 4,
    minCraft: 0.35, minCraftUrgent: 0.2,
    carryPower: 0.3,                                       // 装备位棋子（主C/主坦）留在场上的额外价值
    holdExp: 0.7, powExp: 1.5, stack: 0.25, comboPower: 1,   // 装备集中度：越大越往主C/主坦身上堆满三件
    holdExpByStage: { 1: 0.15, 2: 0.15, 3: 0.35 }, holdExpLowHp: 0.15,   // 前期/残血先看眼前战力，后期才看“是不是主C位”
    starEvidence: 0.2, traitHold: 0.15,                       // 星级实际表现、自己羁绊已激活 对“谁适合带装备”的影响
    prismatic: 2,                                          // 10 人以上的顶级羁绊额外加倍：开出来就是赢点，不该为一点单卡强度拆掉
    emblemOpen: 0.8,                                       // 纹章正好开一档羁绊时的价值（主C 的核心装约 0.95）
    laterByStage: { 2: 0.3, 3: 0.35, 4: 0.25, 5: 0.1, 6: 0 }, laterLowHp: 0.05,   // 看多远：装备价值里“下个阶段升到 2★ 以后”占多少；残血只看眼前
    reach2: { 1: 1, 2: 0.95, 3: 0.85, 4: 0.6, 5: 0.25, 7: 0.15 },                // 各费用 1★ 之后升到 2★ 的大致把握（估计值）
    outcome: 0.2, core: 0.06,                                // 真实名次只做小幅修正；所选阵容的推荐装备只在差不多时起作用
    minCraftMech: 0.5, minCraftMechUrgent: 0.3,              // 按机制算：不到“最好那件”的一半就先留着散件
    futurePart: 0.5,                                       // 选散件时，“以后能凑出什么”相对“现在就能合”的分量
    maxCostByLevel: { 1: 1, 2: 1, 3: 2, 4: 3, 5: 3, 6: 4, 7: 4, 8: 5, 9: 5, 10: 5, 11: 5 },
  };

  function create(ctx) {
    const { roster, traitBreaks, comps = [], recipes } = ctx;
    const Q = { ...DEFAULTS, ...(ctx.quality || {}) };
    const byName = Object.fromEntries(roster.map((h) => [h.name, h]));
    const stat = blend(ctx.heroes, ctx.prevHeroes, ctx.smallSample);
    const tiers = ctx.heroes?.traits || {};

    /* 新补丁样本少时，按一半权重混入上一补丁 */
    function blend(cur, prev, small) {
      const out = {};
      for (const [n, h] of Object.entries(cur?.heroes || {})) {
        const p = small ? prev?.heroes?.[n] : null;
        const mix = (a, b) => {
          if (!b?.sample || b.avg == null) return a;
          const nb = b.sample * 0.5, na = a.sample || 0;
          return { ...a, sample: na + nb, avg: ((a.avg || 0) * na + b.avg * nb) / (na + nb) };
        };
        const withItems = (x) => (x?.equipCount || []).slice(1).reduce((a, v) => a + v, 0);
        const total = (x) => (x?.equipCount || []).reduce((a, v) => a + v, 0);
        const slots = (x) => (x?.equipCount || []).reduce((a, v, k) => a + v * k, 0);
        const m = mix(h, p), w = p ? 0.5 : 0;
        const items = Object.fromEntries(h.items.map((i) => [i.name, i]));
        if (p) for (const i of p.items) items[i.name] = items[i.name] ? mix(items[i.name], i) : { ...i, sample: i.sample * 0.5 };
        const tot = total(h) + w * total(p);
        // 对照基准用“这个棋子带装备时的平均名次”：全体平均里有很多没带装备的局，会让每件装备都显得更好
        const gearMean = (its, d) => { let a = 0, n = 0; for (const i of Object.values(its)) if (i.avg != null) { a += i.avg * i.sample; n += i.sample; } return n ? a / n : d; };
        out[n] = {
          avg: m.avg, sample: m.sample, items, gearAvg: gearMean(items, m.avg), stars: h.stars || {},
          carried: withItems(h) + w * withItems(p),                       // 带了至少一件装备的场次
          hold: tot ? (slots(h) + w * slots(p)) / tot / 3 : 0,            // 平均带几件 ÷ 3：越高越是“装备位”
          combos: new Map((h.combos || []).map((c) => [[...c.items].sort().join("|"), c])),
        };
      }
      return out;
    }

    /* ---------- 机制（web/mech.js）：装备值多少 = 带上以后这个棋子多打多少、多扛多少 ---------- */
    const mech = ctx.mech || null;
    const byMech = (hero) => !!(mech && mech.has(hero));
    const stageOf = (stage, level) => (stage ? clamp(+String(stage)[0] || 4, 2, 6) : level ? (level <= 4 ? 2 : level <= 6 ? 3 : level <= 8 ? 4 : level === 9 ? 5 : 6) : 4);
    /* 一次计算的环境：阶段、看多远、每个棋子身上已激活的羁绊加成 */
    function makeEnv({ stage, level, lowHp, counts = {} } = {}) {
      const st = stageOf(stage, level), memo = {};
      const bon = (h) => (memo[h] ||= (() => { const ts = byName[h]?.traits || [], b = mech ? mech.traitGear(h, ts, counts) : []; return { bonus: b, bonusKey: ts.map((t) => tierOf(t, counts[t] || 0)).join("") }; })());
      return { st, later: lowHp ? Q.laterLowHp : Q.laterByStage[st] ?? 0.2, bon };
    }
    const baseEnv = makeEnv({});
    /* 带着 set 这几件的价值。看不懂的神器按真实对局的合适度折算 */
    function gearV(E, hero, star, set, team) {
      const known = set.filter((i) => mech.knows(i)), o = { stage: E.st, team, ...E.bon(hero) };
      let v = mech.value(hero, star, known, o);
      if (E.later > 0) {
        const o2 = { ...o, stage: Math.min(6, E.st + 1) }, p = star >= 2 ? 0 : Q.reach2[byName[hero]?.cost] ?? 0.3;
        const f = (p < 1 ? (1 - p) * mech.value(hero, star, known, o2) : 0) + (p > 0 ? p * mech.value(hero, 2, known, o2) : 0);
        v = (1 - E.later) * v + E.later * f;
      }
      if (known.length < set.length) { const b = mech.value(hero, star, [], o); for (const i of set) if (!mech.knows(i)) v += 0.5 * b * statFit(i, hero); }
      return v;
    }
    /* 真实名次的小幅修正：同一个棋子带这件比平均好/差多少（样本少就几乎不动） */
    function outcomeAdj(item, hero) {
      if (mech.weigh()) return 1;                               // 模型里已经按真实名次加权过，不重复算
      const h = stat[hero], i = h?.items[item]; if (!i) return 1;
      return 1 + Q.outcome * clamp((h.gearAvg - i.avg) * (i.sample / (i.sample + 300)), -0.5, 0.5);
    }
    /* 全队已经有的破甲/破魔/灼烧（同类不叠加），除去 hero 自己带的 */
    const gives = (i) => { const x = mech?.item(i); return x ? { p: x.shredP || x.auraP, m: x.shredM || x.auraM, b: x.burn || x.burnNear } : {}; };
    function teamFlags(hero, load, names) {
      const t = { shredP: 0, shredM: 0, burn: 0, ph: physShare(hero, names, load) };
      for (const n of names) {
        if (n === hero) continue;
        const u = mech.unit(n); if (u?.shred === "m") t.shredM = 1; if (u?.burn) t.burn = 1;
        for (const i of load[n] || []) { const g = gives(i); if (g.p) t.shredP = 1; if (g.m) t.shredM = 1; if (g.b) t.burn = 1; }
      }
      return t;
    }
    /* 队友的伤害里物理占几成：破甲只帮物理队友，破魔只帮法术队友（带装备的队友算得更重） */
    function physShare(hero, names, load) {
      let p = 0, all = 0, n = 0;
      for (const h of names) { if (h === hero || !byMech(h)) continue; const x = mech.profile(h, 2), w = x.base.dmg * (1 + (load[h] || []).length); p += w * x.phys; all += w * (x.phys + x.magic); n++; }
      return n < 2 || !(all > 0) ? undefined : [0.2, 0.35, 0.5, 0.65, 0.8].reduce((a, b) => (Math.abs(b - p / all) < Math.abs(a - p / all) ? b : a));
    }
    /* 单件合适度（0~1）：换进这个棋子最强的几套里，还能剩下多少提升 */
    const fitCache = new Map();
    function fitMech(item, hero) {
      let m = fitCache.get(hero);
      if (!m) {
        const o = { stage: 4, ...baseEnv.bon(hero) }, base = mech.value(hero, 2, [], o), tops = mech.bestSets(hero, 2, [], o, 3, 10);
        fitCache.set(hero, (m = { o, base, tops, best: tops[0].v, memo: {} }));
      }
      if (m.memo[item] !== undefined) return m.memo[item];
      let v = 0;
      for (const s of m.tops) for (let k = 0; k < 3; k++) if (s.items.includes(item)) v = Math.max(v, s.v); else v = Math.max(v, mech.value(hero, 2, s.items.map((x, j) => (j === k ? item : x)), m.o));
      return (m.memo[item] = clamp(((v - m.base) / (m.best - m.base) - 0.5) / 0.5, 0, 1) * outcomeAdj(item, hero));
    }
    /* 高分段几乎没人给这个棋子带这件（不到 1%，或根本查不到：资料只列满 10 局的装备）：战斗模拟再好看也不推荐，比如给后排拉克丝带振奋盔甲。
     * 只管普通成装；纹章看能不能开羁绊，光明装、神器本来就少见，不用这条 */
    const craftable = new Set(recipes.map((r) => r.name));
    function unused(item, hero) {
      const h = stat[hero]; if (!h || h.carried < 100 || !craftable.has(item) || /纹章$/.test(item)) return false;
      const i = h.items[item]; return !i || i.sample / h.carried < 0.01;
    }
    const fit = (item, hero) => (unused(item, hero) ? 0 : byMech(hero) && mech.knows(item) ? fitMech(item, hero) : statFit(item, hero));
    /* 高分段常不常这样带（约 0~1.3）：只给机制算不了的装备用，其余仅供参考 */
    function statFit(item, hero) {
      const h = stat[hero], i = h?.items[item];
      if (!h || !i || !h.carried) return 0;
      const use = Math.min(1, i.sample / h.carried);
      const better = (h.gearAvg - i.avg) * (i.sample / (i.sample + 300));
      return Math.max(0, Math.sqrt(use) + 0.8 * clamp(better, -0.5, 0.5));
    }
    function fitInfo(item, hero) {
      const h = stat[hero], i = h?.items[item];
      return i && h.carried ? { use: Math.min(1, i.sample / h.carried), avg: i.avg, heroAvg: h.gearAvg, sample: i.sample } : null;
    }

    function starFactor(name, star) {
      if (star <= 1) return 1;
      const s = byName[name]?.starStats, a = s?.[1], b = s?.[star];
      return a?.hp && a?.ad && b?.hp && b?.ad ? Math.sqrt((b.hp / a.hp) * (b.ad / a.ad)) : Q.starPower[star] || 1;
    }
    /* 这个棋子停在这个星级时，高分段最后打得怎么样（1★ 的主C 往往名次很差，2★ 才立得住） */
    function starMeta(name, star) {
      const x = stat[name]?.stars?.[star]; if (!x?.sample) return 0;
      return clamp((4.5 - x.avg) * (x.sample / (x.sample + 300)) * Q.starEvidence, -0.3, 0.3);
    }
    /* 现在这一刻的强度：费用 × 官方星级血攻 × 这个星级的实际表现，不看以后 */
    function nowPower(name, star) {
      const h = byName[name]; return h ? (Q.costPower[h.cost] || 1) * starFactor(name, star) * (1 + starMeta(name, star)) : 0;
    }
    const upCache = new Map();
    /* 换了阵容数据（mech.setLineup）之后要清掉旧结果 */
    const refresh = () => { upCache.clear(); fitCache.clear(); };
    let curStage = 4;                                            // 算战力时按哪个阶段的敌人
    let early = null, curSize = 0;                               // 前 3 个阶段用真实棋盘修正（web/early.js）；只修正正好上满的棋盘，缺人的不比
    const setEarly = (e) => { early = e; };
    function unitPower(name, star, equipped = []) {
      const k = name + "|" + star + "|" + curStage + "|" + equipped.join(",");
      let v = upCache.get(k); if (v === undefined) upCache.set(k, (v = unitPower0(name, star, equipped)));
      return v;
    }
    function unitPower0(name, star, equipped) {
      const h = byName[name]; if (!h) return 0;
      const st = stat[name];
      const meta = st?.sample ? clamp((4.5 - st.avg) * (st.sample / (st.sample + 500)) * 0.2, -0.1, 0.1) : 0;
      let items = equipped.reduce((a, it) => a + Math.max(0.2, byMech(name) && mech.knows(it) ? 0 : statFit(it, name)), 0);
      const known = byMech(name) ? equipped.filter((i) => mech.knows(i)) : [];
      if (known.length) { const o = { stage: curStage }; items += clamp(mech.value(name, star, known, o) / mech.value(name, star, [], o) - 1, 0.2 * known.length, 1.5 * known.length); }
      return (Q.costPower[h.cost] || 1) * starFactor(name, star) * (1 + meta) * (1 + Q.itemPower * items + Q.carryPower * (st?.hold || 0) ** 2);
    }

    /* ---------- 羁绊 ---------- */
    const emblemOf = (item) => { const t = /^(.+)纹章$/.exec(item || "")?.[1]; return !t ? null : traitBreaks[t] ? t : Object.keys(traitBreaks).find((x) => x.endsWith(t)) || null; };   // 制作人纹章 → 音乐制作人
    function traitCounts(names, gear) {
      const c = {}, seen = new Set();
      for (const n of names) {
        const h = byName[n]; if (!h || seen.has(h.key)) continue; seen.add(h.key);
        for (const t of h.traits) c[t] = (c[t] || 0) + 1;
        for (const it of gear?.[n] || []) { const t = emblemOf(it); if (t && !h.traits.includes(t)) c[t] = (c[t] || 0) + 1; }   // 戴着转职纹章
      }
      return c;
    }
    function tierOf(t, n) { return (traitBreaks[t] || []).filter((b) => b <= n).length; }
    const tbCache = new Map();
    function traitBonus(t, n) {
      const key = t + n; let v = tbCache.get(key); if (v === undefined) tbCache.set(key, (v = traitBonus0(t, n)));
      return v;
    }
    function traitBonus0(t, n) {
      const k = tierOf(t, n); if (!k) return 0;
      const s = (tiers[t] || [])[k - 1];
      const good = s?.sample ? clamp((4.5 - s.avg) * (s.sample / (s.sample + 300)), -0.3, 0.6) : 0;
      return Q.traitPower * traitBreaks[t][k - 1] * (traitBreaks[t][k - 1] >= 10 ? Q.prismatic : 1) * (1 + good);
    }
    function rawPower(names, owned, equipped = {}) {
      let v = 0;
      for (const n of names) v += unitPower(n, owned[n], equipped[n]);
      for (const [t, c] of Object.entries(traitCounts(names, equipped))) v += traitBonus(t, c);
      return v;
    }
    function boardPower(names, owned, equipped = {}) {
      const v = rawPower(names, owned, equipped);
      return early && curStage <= 3 && names.length === curSize ? v + early.adjust(names, owned, v) : v;
    }

    /* 从手上的棋子里选 size 个上场：先按单体强度取，再逐个交换到不能更好 */
    function bestBoard(owned, size, equipped = {}, must = [], from = null) {
      const pool = Object.keys(owned).filter((n) => byName[n]);
      if (pool.length <= size) return { names: pool, power: boardPower(pool, owned, equipped) };
      const solo = Object.fromEntries(pool.map((n) => [n, unitPower(n, owned[n], equipped[n])]));
      const climb = (start) => {
        let cur = start, v = boardPower(cur, owned, equipped);
        for (let round = 0; round < 12; round++) {
          let best = null;
          for (let i = 0; i < cur.length; i++) for (const n of pool) {
            if (cur.includes(n) || must.includes(cur[i])) continue;
            const next = cur.slice(); next[i] = n;
            const p = boardPower(next, owned, equipped);
            if (p > v + 1e-9) { v = p; best = next; }
          }
          if (!best) break; cur = best;
        }
        return { names: cur, power: v };
      };
      const starts = [[...pool].sort((a, b) => solo[b] - solo[a]).slice(0, size)];
      if (from) starts.push(from);
      // 再以每个能激活的羁绊为起点，避免只看单体强度时错过羁绊（from 给定时只看必上棋子的羁绊）
      const inMust = from && new Set(must.flatMap((n) => byName[n]?.traits || []));
      for (const t of Object.keys(traitCounts(pool))) {
        if (inMust && !inMust.has(t)) continue;
        const inT = pool.filter((n) => byName[n].traits.includes(t));
        if (!tierOf(t, inT.length)) continue;
        const rest = starts[0].filter((n) => !inT.includes(n));
        starts.push([...inT.sort((a, b) => solo[b] - solo[a]), ...rest, ...pool.filter((n) => !inT.includes(n) && !rest.includes(n))].slice(0, size));
      }
      const fix = (l) => [...new Set([...must.filter((n) => pool.includes(n)), ...l])].slice(0, size);
      return starts.map((l) => climb(fix(l))).reduce((a, b) => (b.power > a.power + 1e-9 ? b : a));
    }

    /* 场上是谁已经认出来时，不凭空重排一套，只看“原样 / 加一个 / 换掉一个”：
     * 以前拿“自己觉得最强的另一套”来比，五杀乐队 5 人的场面会被劝去买 2 费的卡蜜尔 */
    function nearBoard(owned, size, equipped, field, add, must = []) {
      const at = (names) => ({ names, power: boardPower(names, owned, equipped) });
      if (!add || field.includes(add)) return at(field);
      if (field.length < size) return at([...field, add]);
      return field.filter((n) => !must.includes(n)).map((n) => at(field.map((x) => (x === n ? add : x)))).reduce((a, b) => (b.power > a.power + 1e-9 ? b : a), at(field));
    }

    /* keep：前期正在凑的那套里的人。不为一点点战力把他们换下去，强出两成以上才换 */
    function nearKeep(owned, size, equipped, field, add, must, keep = []) {
      const free = nearBoard(owned, size, equipped, field, add, must); if (!keep.length) return free;
      const held = nearBoard(owned, size, equipped, field, add, [...must, ...keep]); return free.power > held.power * 1.2 ? free : held;
    }

    /* ---------- 装备 ---------- */
    function holdOf(name, star) {
      const h = stat[name]; if (!h) return 0;
      // 追三星的低费棋子就是拿来带装备的，而统计里混了很多没升星的挂件，补回来
      return star >= 3 && (byName[name]?.cost || 5) <= 3 ? 1 - (1 - h.hold) * 0.4 : h.hold;
    }
    function holdExpAt(stage, lowHp) {
      const e = Q.holdExpByStage[String(stage || "")[0]] ?? Q.holdExp;
      return lowHp ? Math.min(e, Q.holdExpLowHp) : e;
    }
    /* 谁适合带装备：现在的强度 × 是不是常带装备的位置 × 自己的羁绊有没有开；手上最适合的人 = 1 */
    function holderWeights(names, owned, { stage, lowHp, counts = {} } = {}) {
      const e = holdExpAt(stage, lowHp), W = {};
      const carry = (n) => 1 + Q.carryPower * (stat[n]?.hold || 0) ** 2 * (e / Q.holdExp);
      const pow = Object.fromEntries(names.map((n) => [n, nowPower(n, owned[n]) * carry(n)]));
      const ref = Math.max(1e-9, ...Object.values(pow));
      for (const n of names) {
        const on = byName[n].traits.filter((t) => tierOf(t, counts[t] || 0)).length / Math.max(1, byName[n].traits.length);
        W[n] = Math.pow(holdOf(n, owned[n]), e) * Math.pow(pow[n] / ref, Q.powExp) * (1 + Q.traitHold * on);
      }
      const top = Math.max(1e-9, ...Object.values(W));
      for (const n of names) W[n] /= top;
      return W;
    }
    /* opts: { parts, finished:{成装:数量}, equipped:{棋子:[装备]}, owned:{棋子:星}, field:[上场的棋子], targets:{最终主C:权重}, core:{棋子:[所选阵容的核心装]}, urgent } */
    function planItems(opts) {
      const { parts = {}, finished = {}, equipped = {}, owned = {}, targets = {}, core = {}, urgent = false } = opts;
      const all = (opts.field?.length ? opts.field : Object.keys(owned)).filter((n) => stat[n]), sure = opts.sure?.length ? all.filter((n) => opts.sure.includes(n)) : all;
      const names = sure.length ? sure : all;                     // 不确定在不在场上的，不给它推荐装备
      const counts = traitCounts(opts.field?.length ? opts.field : Object.keys(owned), equipped);
      const tn = Object.entries(targets);
      const E = mech ? makeEnv({ stage: opts.stage, level: opts.level, lowHp: opts.lowHp, counts }) : null;
      const useM = !!mech && names.every(byMech);
      // 身上还挂着散件的棋子：再放一个散件会当场合成，所以只能给它“含这个散件”的装备，手上只出另一半。戴秘法手套的三格都占着
      const part = new Set(recipes.flatMap((r) => r.recipe)), recipeOf = Object.fromEntries(recipes.map((r) => [r.name, r.recipe]));
      const held = Object.fromEntries(names.map((n) => [n, (equipped[n] || []).includes("秘法手套") ? [] : (equipped[n] || []).filter((i) => part.has(i)).slice(0, 1)]));
      const worn0 = (h) => (equipped[h] || []).filter((i) => !held[h]?.includes(i)), flags0 = useM ? Object.fromEntries(names.map((n) => [n, teamFlags(n, equipped, names)])) : {};
      const v0 = memo1((h) => gearV(E, h, owned[h], worn0(h), flags0[h]));
      const single = memo2((item, h) => (worn0(h).length >= 3 || worn0(h).includes(item) || (unused(item, h) && !core[h]?.includes(item)) ? 0 : Math.max(0, gearV(E, h, owned[h], [...worn0(h), item], flags0[h]) - v0(h)) * outcomeAdj(item, h)));
      const bestOf = useM ? Object.fromEntries(names.map((n) => [n, Math.max(0, ...mech.CRAFT.map((i) => single(i, n)))])) : {};
      const ref = Math.max(1e-9, ...Object.values(bestOf));       // 场上最值的一件 = 1
      const W = useM ? Object.fromEntries(names.map((n) => [n, bestOf[n] / ref])) : holderWeights(names, owned, { stage: opts.stage, lowHp: opts.lowHp, counts });
      const openTrait = (item, hero) => {                         // 纹章：多这一个人能不能开下一档羁绊
        const em = emblemOf(item); if (!em) return 0;
        return Q.emblemOpen * Math.min(1, (traitBonus(em, (counts[em] || 0) + 1) - traitBonus(em, counts[em] || 0)) / (2 * Q.traitPower)) * Math.sqrt(W[hero]);
      };
      const val = memo2((item, hero) => {
        if (unused(item, hero) && !core[hero]?.includes(item)) return 0;
        if (useM) {
          const em = emblemOf(item); if (em && byName[hero].traits.includes(em)) return 0;
          const now = single(item, hero) / ref;
          const later = Math.max(0, ...tn.map(([t, w]) => w * fit(item, t)));
          return Math.max(openTrait(item, hero), tn.length ? 0.85 * now + 0.15 * Math.min(now * 1.5, later * Math.sqrt(W[hero])) : now) + (core[hero]?.includes(item) ? Q.core : 0);
        }
        const later = Math.max(0, ...tn.map(([t, w]) => w * fit(item, t)));   // 选了目标阵容时，也考虑以后能不能转给主 C
        const isCore = core[hero]?.includes(item);               // 选了阵容：那套阵容的核心装优先（特化玩法和整体数据会不一样）
        const now = (isCore ? Math.max(W[hero], 0.6) : W[hero]) * (fit(item, hero) + (isCore ? 0.6 : 0));
        const em = emblemOf(item);
        if (em && byName[hero].traits.includes(em)) return 0;     // 本来就有这个羁绊，戴不了
        // 纹章：多这一个人能不能开下一档羁绊，比“平时有多少人带”更重要
        const open = em ? Q.emblemOpen * Math.min(1, (traitBonus(em, (counts[em] || 0) + 1) - traitBonus(em, counts[em] || 0)) / (2 * Q.traitPower)) * Math.sqrt(W[hero]) : 0;
        return Math.max(open, tn.length ? 0.75 * now + 0.25 * later * Math.sqrt(W[hero]) : now);
      });
      const min = useM ? (urgent ? Q.minCraftMechUrgent : Q.minCraftMech) : urgent ? Q.minCraftUrgent : Q.minCraft;
      const best = (item) => Math.max(0, ...names.map((n) => val(item, n)));
      const cands = recipes.filter((r) => best(r.name) >= min);
      const fin = Object.entries(finished).flatMap(([n, c]) => Array(c).fill(n));

      const comboBonus = (hero, set) => {
        const pile = Q.stack * W[hero] * (set.length - 1);      // 第 2、3 件堆在同一个人身上更值
        if (set.length < 3) return pile;
        const c = stat[hero].combos.get([...set].sort().join("|")); if (!c) return pile;
        const h = stat[hero];
        return pile + Q.comboPower * W[hero] * Math.max(0, 0.6 * Math.sqrt(Math.min(1, c.sample / h.carried)) + 0.5 * clamp((h.avg - c.avg) * (c.sample / (c.sample + 200)), -0.4, 0.4));
      };
      /* 一整套分配的总价值：每个人按“整套装备一起”算（搭配、重复的破甲都算进去） */
      const setGain = (load, give) => {
        let t = 0;
        const any = give.some((g) => { const x = gives(g.item); return x.p || x.m || x.b; }), full = any ? { ...equipped, ...load } : null;
        for (const [h, set] of Object.entries(load)) t += (gearV(E, h, owned[h], set, any ? teamFlags(h, full, names) : flags0[h]) - v0(h)) / ref * outcomeMean(h, set);
        for (const g of give) t += Math.max(0, val(g.item, g.hero) - single(g.item, g.hero) / ref);   // 纹章开羁绊、所选阵容的小加分
        return t;
      };
      const outcomeMean = (h, set) => set.reduce((a, i) => a + outcomeAdj(i, h), 0) / set.length;
      // 把一组装备分给棋子：每人最多 3 件、同名不重复
      const fits = (it, n, g) => {                            // g：已经分好的
        const a = held[n]?.[0]; if (!a) return true;
        const mine = g.filter((x) => x.hero === n), used = mine.some((x) => !fin.includes(x.item) && recipeOf[x.item]?.includes(a));
        return used || (!fin.includes(it) && recipeOf[it]?.includes(a)) || (fin.includes(it) && mine.length + worn0(n).length < 2);
      };
      // 这一组合成，手上的散件够不够（身上挂着的那个只能给它自己用）；够就返回手上要用掉哪些
      const bench = (crafts, give, p) => {
        const use = {}, got = new Set();
        for (const r of crafts) r.recipe.forEach((x) => (use[x] = (use[x] || 0) + 1));
        for (const g of give) { const a = held[g.hero]?.[0]; if (a && !got.has(g.hero) && !fin.includes(g.item) && recipeOf[g.item]?.includes(a)) { got.add(g.hero); use[a]--; g.held = a; } }
        return Object.entries(use).every(([x, n]) => n <= (p[x] || 0)) ? use : null;
      };
      function assignM(items) {
        const free = Object.fromEntries(names.map((n) => [n, 3 - worn0(n).length])), can = (it, n, g) => fits(it, n, g) && val(it, n) > 0.03 && !worn0(n).includes(it) && !g.some((x) => x.hero === n && x.item === it);
        const score = (g) => { const load = {}; for (const x of g) (load[x.hero] ||= [...worn0(x.hero)]).push(x.item); return setGain(load, g); };
        const cnt = (g, n) => g.reduce((a, x) => a + (x.hero === n), 0);
        let give = [], idle = [], cur = 0;
        // 先一件一件放到“加上它以后总价值涨最多”的人身上
        for (const it of [...items].sort((a, b) => best(b) - best(a))) {
          let top = null;
          for (const n of names) { if (cnt(give, n) >= free[n] || !can(it, n, give)) continue; const g = [...give, { item: it, hero: n }], v = score(g); if (!top || v > top.v) top = { v, g }; }
          if (top && top.v > cur + 1e-6) { give = top.g; cur = top.v; } else idle.push(it);
        }
        // 再反复调换（换人、两两互换、把闲着的换上去），直到不能更好
        for (let round = 0; round < 8; round++) {
          let top = null; const tryIt = (g, id) => { const v = score(g); if (v > (top?.v ?? cur) + 1e-6) top = { v, g, id }; };
          for (let i = 0; i < give.length; i++) {
            const rest = give.filter((_, k) => k !== i), x = give[i];
            for (const n of names) if (n !== x.hero && cnt(rest, n) < free[n] && can(x.item, n, rest)) tryIt([...rest, { item: x.item, hero: n }], idle);
            for (let j = i + 1; j < give.length; j++) { const y = give[j]; if (x.hero === y.hero || x.item === y.item) continue; const o = rest.filter((z) => z !== y); if (can(x.item, y.hero, o) && can(y.item, x.hero, o)) tryIt([...o, { item: x.item, hero: y.hero }, { item: y.item, hero: x.hero }], idle); }
            idle.forEach((it, k) => { if (can(it, x.hero, rest)) tryIt([...rest, { item: it, hero: x.hero }], [...idle.filter((_, q) => q !== k), x.item]); });
          }
          if (!top) break; give = top.g; idle = top.id; cur = top.v;
        }
        return { v: cur, give: give.map((g) => ({ ...g, v: val(g.item, g.hero) })), idle };
      }
      function assign(items) {
        if (useM) return assignM(items);
        const order = [...items].sort((a, b) => best(b) - best(a));
        const wide = order.length <= 6 ? 3 : order.length <= 9 ? 2 : 1;
        let top = { v: 0, give: [], idle: order };
        (function go(i, load, v, give, idle) {
          if (i === order.length) {
            let t = v; for (const [h, set] of Object.entries(load)) t += comboBonus(h, set);
            if (t > top.v + 1e-9) top = { v: t, give, idle };
            return;
          }
          const it = order[i];
          const opt = names.filter((n) => fits(it, n, give) && (load[n] || equipped[n] || []).length < 3 && !(load[n] || equipped[n] || []).includes(it) && val(it, n) > 0.03)
            .sort((a, b) => val(it, b) - val(it, a)).slice(0, wide);
          if (!opt.length) return go(i + 1, load, v, give, [...idle, it]);
          for (const n of opt) go(i + 1, { ...load, [n]: [...(load[n] || equipped[n] || []), it] }, v + val(it, n), [...give, { item: it, hero: n, v: val(it, n) }], idle);
        })(0, {}, 0, [], []);
        return top;
      }
      const cache = new Map();
      function solve(p0) {
        // 列出所有互不冲突的合成组合（去重），逐个分配，取总价值最高的
        const sets = new Map(), seen = new Set(), p = { ...p0 };
        for (const n of names) for (const a of held[n]) p[a] = (p[a] || 0) + 1;
        (function go(list) {
          const key = list.map((r) => r.name).sort().join("|");
          if (seen.has(key)) return; seen.add(key);
          sets.set(key, list);
          if (seen.size > 4000) return;
          for (const r of cands) {
            const [a, b] = r.recipe;
            if (!(p[a] > 0) || !(p[b] > 0) || (a === b && p[a] < 2)) continue;
            p[a]--; p[b]--; go([...list, r]); p[a]++; p[b]++;
          }
        })([]);
        // 先用上限估计排序，只精算最有希望的一部分
        const ranked = [...sets.values()].map((l) => ({ l, ub: l.reduce((a, r) => a + best(r.name), 0) })).sort((a, b) => b.ub - a.ub).slice(0, useM ? 30 : 60);
        let top = null;
        for (const { l } of ranked) {
          const a = assign([...fin, ...l.map((r) => r.name)]);
          const crafted = new Set(l.map((r) => r.name));
          // 合出来却没人能带的不算
          if (a.idle.some((x) => crafted.has(x) && !fin.includes(x))) continue;
          const v = a.give.reduce((s, g) => s + (crafted.has(g.item) && g.v < min ? -1 : 0), a.v);
          if (top && v <= top.v + 1e-9) continue;
          const use = bench(l, a.give, p0); if (use) top = { v, crafts: l, give: a.give, idle: a.idle, use };
        }
        return top || { v: 0, crafts: [], give: [], idle: fin, use: {} };
      }
      const solveC = (p) => { const k = JSON.stringify(Object.entries(p).filter(([, n]) => n > 0).sort()); if (!cache.has(k)) cache.set(k, solve(p)); return cache.get(k); };

      const main = solveC(parts);
      const left = { ...parts }; for (const [x, n] of Object.entries(main.use || {})) left[x] = (left[x] || 0) - n;
      for (const k of Object.keys(left)) if (left[k] <= 0) delete left[k];
      const res = { ...main, left, weights: W, val, names, byMech: useM };
      if (!opts.noWant) res.want = rankParts(parts, main, solveC, val, names);
      return res;
    }
    /* 选散件：每个散件值多少 = 现在就能多合出来的价值 + 以后凑到另一半时的期望价值 */
    function rankParts(parts, main, solveC, val, names) {
      if (!names.length) return [];
      const basics = [...new Set(recipes.flatMap((r) => r.recipe))], byPair = {};
      for (const r of recipes) byPair[[...r.recipe].sort().join("|")] = r.name;
      const before = main.crafts.map((r) => r.name);
      const bestFor = (item) => names.map((n) => ({ item, hero: n, v: (main.give.some((g) => g.hero === n && g.item === item) ? 0 : val(item, n)) })).sort((a, b) => b.v - a.v)[0];
      const all = basics.map((b) => {
        const s = solveC({ ...parts, [b]: (parts[b] || 0) + 1 });
        const fresh = s.crafts.find((r) => r.recipe.includes(b) && !before.includes(r.name)) || s.crafts.find((r) => r.recipe.includes(b));
        const gain = Math.max(0, s.v - main.v);
        const hero = s.give.find((g) => g.item === fresh?.name)?.hero;
        const opts2 = basics.map((c) => ({ other: c, name: byPair[[b, c].sort().join("|")] })).filter((o) => o.name).map((o) => ({ ...bestFor(o.name), other: o.other }));
        for (const o of opts2) o.odds = /^金(铲铲|锅锅)$/.test(o.other) ? 0.15 : 1;   // 金铲铲、金锅锅很少见，不能指望它来配
        const future = opts2.length ? opts2.reduce((x, o) => x + o.v * o.odds, 0) / opts2.reduce((x, o) => x + o.odds, 0) : 0;
        const now = gain > 0.15 && fresh && hero ? { item: fresh.name, hero, other: fresh.recipe[0] === b ? fresh.recipe[1] : fresh.recipe[0] } : null;
        return { part: b, gain, future, score: (now ? gain : 0) + Q.futurePart * future, now, later: opts2.filter((o) => o.v > 0.1 && o.item !== now?.item).sort((x, y) => y.v * y.odds - x.v * x.odds).slice(0, 2) };
      }).sort((x, y) => y.score - x.score);
      const top = Math.max(1e-9, all[0]?.score || 0);
      return all.map((x) => ({ ...x, rel: x.score / top, item: x.now?.item, hero: x.now?.hero }));
    }
    function memo1(f) { const m = new Map(); return (a) => { if (!m.has(a)) m.set(a, f(a)); return m.get(a); }; }
    function memo2(f) { const m = new Map(); return (a, b) => { const k = a + "\u0001" + b; if (!m.has(k)) m.set(k, f(a, b)); return m.get(k); }; }

    /* 某个棋子最想要的装备（按合适度） */
    function topItems(hero, n = 5, filter = () => true) {
      return [...new Set([...(byMech(hero) ? mech.CRAFT : []), ...Object.keys(stat[hero]?.items || {})])].filter(filter).map((i) => ({ item: i, fit: fit(i, hero), ...fitInfo(i, hero) }))
        .sort((a, b) => b.fit - a.fit).slice(0, n);
    }

    /* ---------- 补谁 ---------- */
    /* 高分段阵容里，和你手上棋子一起出现得多的棋子加分（软参考，不逼你玩某套阵容） */
    function synergy(names, cand, skip) {
      const keys = new Set(names.map((n) => byName[n]?.key)), ck = byName[cand]?.key;
      let best = 0;
      for (const c of comps) {
        if (c.id === skip) continue;
        const hs = c.heroes.filter((h) => h.price > 0); if (hs.length < 4) continue;
        const me = hs.find((h) => h.key === ck); if (!me) continue;
        const hit = hs.filter((h) => h.key !== ck && keys.has(h.key)).length;
        const overlap = hit / Math.max(hs.length - 1, Math.min(keys.size, hs.length));
        const good = 1 + clamp((4.5 - (c.avg || 4.5)) * 0.3, -0.3, 0.4);
        best = Math.max(best, overlap * overlap * good);
      }
      return best;
    }
    const starOf = (c) => (c >= 9 ? 3 : c >= 3 ? 2 : 1);
    const ownedOf = (copies) => Object.fromEntries(Object.entries(copies).filter(([n, c]) => c > 0 && byName[n]).map(([n, c]) => [n, starOf(c)]));
    /* opts: { copies:{棋子:张数}, level, equipped, shop:[名字], maxCost, skip } */
    function improvements(opts) {
      const { copies, level, equipped = {}, shop = [], skip, must = [], field, unknown = [], keep = [] } = opts;
      const owned = ownedOf(copies);
      const size = level || Math.max(1, Object.keys(owned).length);
      const now = field ? nearBoard(owned, size, equipped, field) : bestBoard(owned, size, equipped, must);
      const maxCost = opts.maxCost ?? Q.maxCostByLevel[size] ?? 5;
      const inShop = new Set(shop), out = [];
      for (const h of roster) {
        const c = copies[h.name] || 0;
        if (c >= 9) continue;
        if (!c && h.cost > maxCost && !inShop.has(h.name)) continue;
        const need = c === 0 ? 1 : c < 3 ? 3 - c : 9 - c;
        if (c >= 3 && need > 3) continue;                       // 离三星还远，不提
        const ns = starOf(c + need);
        const b = field ? nearKeep({ ...owned, [h.name]: ns }, size, equipped, field, h.name, must, keep) : bestBoard({ ...owned, [h.name]: ns }, size, equipped, [...must.slice(0, Math.max(0, size - 1)), h.name], now.names);
        const raw = b.power - now.power;
        if (!b.names.includes(h.name) || raw <= 0.01) continue;
        const syn = c ? 0 : Q.synergyPower * synergy(now.names, h.name, skip);
        const before = traitCounts(now.names, equipped), after = traitCounts(b.names, equipped);
        const traits = Object.keys(after).filter((t) => tierOf(t, after[t]) > tierOf(t, before[t] || 0)).map((t) => `${t} ${after[t]}`);
        out.push({
          kind: c ? "star" : "new", name: h.name, cost: h.cost, need, star: ns, gold: need * h.cost, inShop: inShop.has(h.name), unlock: h.unlock,
          gain: raw, score: (raw + syn) / Math.sqrt(need), pct: now.power ? raw / now.power : 0, traits,
          replace: now.names.filter((n) => !b.names.includes(n)),
        });
      }
      out.sort((a, b) => b.score - a.score);
      let up = null, swap = null;
      const bench = Object.keys(owned).filter((n) => !now.names.includes(n)), top = (l) => l.reduce((a, b) => (!a || b.power > a.power ? b : a), null);
      if (field && bench.length) {                              // 备战席上有没有更好的：星级看不出来的不劝人换下
        const b = top(bench.map((n) => nearKeep(owned, size, equipped, field, n, [...must, ...unknown], keep)));
        if (b.power > now.power * 1.15) swap = { add: b.names.filter((n) => !field.includes(n)), off: field.filter((n) => !b.names.includes(n)), pct: b.power / now.power - 1 };
      }
      if (bench.length && now.names.length >= size) {
        const b = field ? top(bench.map((n) => nearBoard(owned, field.length + 1, equipped, field, n))) : bestBoard(owned, size + 1, equipped, must);
        const p0 = rawPower(now.names, owned, equipped), p1 = rawPower(b.names, owned, equipped);      // 人口不同，真实棋盘的修正不能混着比
        up = { add: b.names.filter((n) => !now.names.includes(n)), gain: p1 - p0, pct: p0 ? (p1 - p0) / p0 : 0 };
      }
      return { board: now, bench, list: out, levelUp: up, swap, field: !!field, owned, size };
    }

    /* 这几件装备给别人会怎样：同一组装备在每个人身上的价值，以及“再升一星会不会反超” */
    function compareHolders(opts) {
      const { hero, items, owned, copies = {}, plan, names, n = 3 } = opts;
      if (mech && names.every(byMech) && items.some((i) => mech.knows(i))) return compareMech(opts);
      const env = { stage: opts.stage, lowHp: opts.lowHp, counts: opts.counts };
      const sum = (W, h) => items.reduce((a, i) => a + W[h] * fit(i, h), 0);
      const W = holderWeights(names, owned, env), base = sum(W, hero); if (!(base > 0)) return [];
      const row = (h) => ({ hero: h, star: owned[h], now: nowPower(h, owned[h]), hold: holdOf(h, owned[h]), fit: items.reduce((a, i) => a + fit(i, h), 0) / items.length, rel: sum(W, h) / base });
      const rows = names.map(row).sort((a, b) => b.rel - a.rel);
      const pick = [rows.find((r) => r.hero === hero), ...rows.filter((r) => r.hero !== hero && r.rel > 0.15).slice(0, n - 1)];
      for (const r of pick) {
        if (r.hero === hero || r.star >= 3) continue;
        const c = copies[r.hero] || 1, need = r.star === 1 ? 3 - c : 9 - c; if (need > 3) continue;
        const W2 = holderWeights(names, { ...owned, [r.hero]: r.star + 1 }, env), b2 = sum(W2, hero);
        const rel = b2 > 0 ? sum(W2, r.hero) / b2 : 0;
        if (rel > 1.05 && r.rel <= 1.0) r.flip = { star: r.star + 1, need, rel };
      }
      void plan;
      return pick;
    }

    /* 按机制比：同一组装备放在每个人身上，各多打多少、多扛多少 */
    function compareMech(opts) {
      const { hero, items, owned, copies = {}, names, equipped = {}, counts = {}, n = 3 } = opts;
      const E = makeEnv(opts), known = items.filter((i) => mech.knows(i));
      const E0 = { ...E, later: 0 };
      const gainOf = (h, star, env = E) => {
        const w = (equipped[h] || []).slice(0, 3 - items.length); if (items.some((i) => w.includes(i))) return 0;
        const f = teamFlags(h, equipped, names); return gearV(env, h, star, [...w, ...items], f) - gearV(env, h, star, w, f);
      };
      const base = gainOf(hero, owned[hero]); if (!(base > 0)) return [];
      const rows = names.map((h) => ({ hero: h, star: owned[h], rel: gainOf(h, owned[h]) / base })).sort((a, b) => b.rel - a.rel);
      const pick = [rows.find((x) => x.hero === hero), ...rows.filter((x) => x.hero !== hero && x.rel > 0.15).slice(0, n - 1)];
      for (const x of pick) {
        const w = (equipped[x.hero] || []).filter((i) => mech.knows(i)).slice(0, 3 - known.length), o = { stage: E.st, ...E.bon(x.hero) };
        x.before = mech.detail(x.hero, x.star, w, o); x.after = mech.detail(x.hero, x.star, [...w, ...known], o); x.role = mech.unit(x.hero).role;
        x.gainNow = gainOf(x.hero, x.star, E0);
        x.now = nowPower(x.hero, x.star); x.hold = holdOf(x.hero, x.star); x.mech = true;
        if (x.hero === hero || x.star >= 3) continue;
        const c = copies[x.hero] || 1, need = x.star === 1 ? 3 - c : 9 - c; if (need > 3) continue;
        const rel = gainOf(x.hero, x.star + 1) / base; if (rel > 1.05 && x.rel <= 1) x.flip = { star: x.star + 1, need, rel };
      }
      return pick;
    }

    /* 来牌：商店里每张牌买下来之后，场面强多少、开什么羁绊、带什么装备 */
    function analyzeShop(opts) {
      const { copies, level, parts = {}, finished = {}, equipped = {}, shop = [], plan, skip, base, goal, lean = {} } = opts, keep = goal?.names || [];
      const star = starOf;
      const fin = { ...finished }; for (const r of plan.crafts) fin[r.name] = (fin[r.name] || 0) + 1;
      /* 场上有空位时，先用备战席的补满再比：备战席明明有人能上，不能说“买谁都变强” */
      const filled = (owned, size, skipName) => {
        const f = [...base.field]; let rest = Object.keys(owned).filter((n) => !f.includes(n) && n !== skipName && !(base.unknown || []).includes(n));
        while (f.length < size && rest.length) {
          const pool = rest.some((n) => keep.includes(n)) ? rest.filter((n) => keep.includes(n)) : rest;
          const b = pool.map((n) => ({ n, p: boardPower([...f, n], owned, equipped) })).reduce((a, x) => (x.p > a.p ? x : a)); f.push(b.n); rest = rest.filter((n) => n !== b.n);
        }
        return f;
      };
      const evalCopies = (cp, add) => {                    // 装备跟着重新分配，再看最强场面
        const owned = ownedOf(cp), size = level || Math.max(1, Object.keys(owned).length);
        if (base.field) {
          const { names } = nearKeep(owned, size, equipped, filled(owned, size, copies[add] ? null : add), add, Object.keys(equipped).filter((n) => equipped[n]?.length), keep);
          const p = planItems({ ...base, parts: {}, finished: fin, owned, noWant: true, field: names, sure: add ? [...(base.sure || []), add] : base.sure });
          const gear = {}; for (const [n, l] of Object.entries(equipped)) gear[n] = [...l]; for (const g of p.give) (gear[g.hero] ||= []).push(g.item);
          return { owned, give: p.give, gear, names, power: boardPower(names, owned, gear), counts: traitCounts(names, gear) };
        }
        const p = planItems({ ...base, parts: {}, finished: fin, owned, noWant: true });
        const gear = {}; for (const [n, l] of Object.entries(equipped)) gear[n] = [...l]; for (const g of p.give) (gear[g.hero] ||= []).push(g.item);
        const b = bestBoard(owned, size, gear); return { owned, give: p.give, gear, ...b, counts: traitCounts(b.names, gear) };
      };
      const cur = Object.keys(copies).length ? evalCopies(copies) : { power: 0, names: [], give: [], counts: {}, owned: {} };
      const uniq = [...new Set(shop)].filter((n) => byName[n]);
      const can = (item) => { const r = recipes.find((x) => x.name === item)?.recipe; return !!fin[item] || (r && (r[0] === r[1] ? parts[r[0]] >= 2 : parts[r[0]] > 0 && parts[r[1]] > 0)); };
      return uniq.map((n) => {
        const h = byName[n], have = copies[n] || 0, inShop = shop.filter((x) => x === n).length;
        const toStar = have >= 9 ? 0 : have % 3 === 0 && have < 3 ? 3 : have < 3 ? 3 - have : 9 - have;
        const buy = have && toStar && toStar <= inShop ? toStar : 1;          // 商店里正好够升星就按升星算
        const aft = have >= 9 ? cur : evalCopies({ ...copies, [n]: have + buy }, n);
        const on = aft.names.includes(n), gain = aft.power - cur.power, pct = cur.power ? gain / cur.power : 0;
        const up = star(have + buy) > (have ? star(have) : 0) && have > 0;
        const traits = on ? Object.keys(aft.counts).filter((t) => tierOf(t, aft.counts[t]) > tierOf(t, cur.counts[t] || 0)).map((t) => ({ t, n: aft.counts[t] })) : [];
        const lost = on ? Object.keys(cur.counts).filter((t) => tierOf(t, cur.counts[t]) > tierOf(t, aft.counts[t] || 0)).map((t) => ({ t, n: cur.counts[t] })) : [];
        // 还差一点就能开的羁绊：按手上全部棋子 + 这张算
        const ownC = traitCounts([...Object.keys(cur.owned), n]);
        const near = h.traits.filter((t) => !traits.some((x) => x.t === t)).map((t) => ({ t, n: ownC[t], next: (traitBreaks[t] || []).find((b) => b > ownC[t]) })).filter((x) => x.next && x.next - x.n === 1);
        const wear = aft.give.filter((g) => g.hero === n).map((g) => g.item);
        const like = topItems(n, 8, (i) => recipes.some((r) => r.name === i)).map((x) => ({ ...x, can: can(x.item) }));
        const syn = have ? 0 : synergy(cur.names, n, skip);
        const pair = !up && ((have > 0 && have < 3) || (have >= 5 && have < 9));   // 凑对子，或已经在追三星
        const holder = have > 0 && have < 3 && plan.give.some((g) => g.hero === n);      // 正准备给它装备，却还是 1★
        const off = cur.names.filter((x) => !aft.names.includes(x)), shown = off.filter((x) => !base.field || base.field.includes(x)), blind = !up && off.some((x) => (base.unknown || []).includes(x));   // 要换下的人看不出几星，说不准是不是真的变强
        const late = /^[4-9]/.test(String(base.stage || "")), full = base.field && shown.length > 0;    // 场上已满、要换人的，强得明显才值得
        const toGoal = !!goal && [...goal.miss, ...goal.stars].some((x) => x.name === n) && have < (goal.own[n] >= 3 ? 9 : goal.own[n] === 2 ? 3 : 1);      // 前期：正在凑的那个真实棋盘还差它
        const way = lean[n] || 0, toLane = !have && way >= 0.5 && h.cost <= 3;      // 这种开局后来常走的几套都用得上它
        const verdict = (up && (on || !late)) || holder || toGoal || (!blind && on && pct >= (full && goal && way < 0.3 ? 0.12 : lost.length || full ? 0.08 : 0.03)) ? "buy" : blind && on && pct >= 0.03 ? "hold" : pair || toLane || syn >= 0.2 || (near.length && on) ? "hold" : "skip";
        return { name: n, cost: h.cost, have, buy, up, star: star(have + buy), toStar: Math.max(0, toStar - buy), on, gain, pct, traits, lost, near, wear, like, syn, holder, toGoal, toLane, way, verdict,
          replace: shown, blind, score: ({ buy: 1, hold: 0.5, skip: 0 })[verdict] + pct + (up ? 0.05 : 0) + (holder ? 0.04 : 0) + (toGoal ? 0.1 : 0) + 0.15 * way + (pair ? 0.02 : 0) + syn * 0.05 };
      }).sort((a, b) => b.score - a.score);
    }

    /* 总入口：先定装备给谁，再按“带上装备后”的强度排上场和补谁；给到的人必须在场上 */
    function advise(opts) {
      const { copies, level, parts, finished, equipped = {}, shop, targets, core, urgent, stage, lowHp, unknown = [], goal, lean } = opts;
      const st = stageOf(stage, level); if (st !== curStage) curStage = st;
      curSize = level || 0;
      const worn = (give) => { const o = {}; for (const [n, l] of Object.entries(equipped)) o[n] = [...l]; for (const g of give) (o[g.hero] ||= []).push(g.item); return o; };
      // 身上装备价值最高的最多 3 个人必须上场
      const mustOf = (gear, owned) => Object.entries(gear).filter(([n]) => owned[n]).map(([n, l]) => [n, l.reduce((a, it) => a + fit(it, n), 0) * unitPower(n, owned[n])])
        .sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n]) => n);
      const owned = ownedOf(copies), size = level || Math.max(1, Object.keys(owned).length);
      const seen = (opts.field || []).filter((n) => owned[n] && byName[n]), field = seen.length ? seen : undefined;   // 画面上认出来的场上棋子
      const base = { parts, finished, equipped, targets, core, urgent, stage, level, lowHp, field, sure: field && opts.sure, unknown };
      let plan = planItems({ ...base, owned });
      let gear = worn(plan.give);
      const board = field ? { names: field } : bestBoard(owned, size, gear, mustOf(gear, owned));
      if (plan.give.some((g) => !board.names.includes(g.hero))) {
        plan = planItems({ ...base, owned, field: board.names });
        gear = worn(plan.give);
      }
      const im = improvements({ copies, level, equipped: gear, shop, must: mustOf(gear, owned), field, unknown, keep: goal?.names });
      // 拿到装备的人，各自和“次选”比一比
      const counts = traitCounts(im.board.names, gear), byHero = {};
      for (const g of plan.give) (byHero[g.hero] ||= []).push(g.item);
      const compare = Object.entries(byHero).map(([hero, items]) => ({ hero, items, rows: compareHolders({ hero, items, owned: im.owned, copies, names: plan.names, equipped, stage, level, lowHp, counts }) })).filter((c) => c.rows.length > 1);
      const cards = shop?.length ? analyzeShop({ copies, level, parts, finished, equipped, shop, plan, base, goal, lean }) : [];
      return { plan, im, compare, cards };
    }

    /* 一件装备为什么适合：去掉它的某一类属性，价值少多少 */
    function explain(item, hero, opts = {}) {
      if (!byMech(hero) || !mech.knows(item)) return null;
      const E = makeEnv(opts), o = { stage: E.st, ...E.bon(hero) }, worn = (opts.worn || []).filter((i) => mech.knows(i) && i !== item).slice(0, 2);
      return mech.explain(hero, opts.star || 1, worn, item, o);
    }
    return { advise, refresh, setEarly, rawPower, unused, explain, makeEnv, mech, statFit, compareHolders, analyzeShop, fit, fitInfo, unitPower, nowPower, holderWeights, boardPower, bestBoard, planItems, topItems, improvements, synergy, traitCounts, tierOf, emblemOf, traitBonus, topOwned: ownedOf, stat, has: (n) => !!stat[n] };
  }
  root.Advisor = { create, DEFAULTS };
})(typeof window !== "undefined" ? window : globalThis);
