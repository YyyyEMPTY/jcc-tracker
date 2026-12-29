/* 节奏：现在该攒钱、升级还是搜牌，以及为什么。只做计算，不碰页面。
 * 数字从哪来（2026-12-13 核对）：
 * - odds 2~9 级：两局真实对局里，商店上方写着的概率；10、11 级来自 Esports Tales 和 SeeMeta 的 S19 表（两家一样），没在游戏里看到过
 * - xp：两局画面里读到的“经验 x/y”，2→3 级到 9→10 级全部对上
 * - 每回合收入 5 + 利息 + 连胜连败奖励、自动 +2 经验、选秀回合不发：两局逐回合对过
 * - dmg：输一场掉血 = 这个阶段的基数 + 对面剩几个。两局里第 4 阶段平均约 12.5，第 5 阶段约 17，和“基数 + 5”接近
 * - pool：每个棋子在牌库里有几张，来自上面两家网站（云顶 S19），游戏里看不到，待核对
 * 想改：在 jccdata/strategy.json 里加 "tempo": {...} 覆盖 */
(function (root) {
  const DEF = {
    odds: { 1: [100, 0, 0, 0, 0], 2: [100, 0, 0, 0, 0], 3: [75, 25, 0, 0, 0], 4: [55, 30, 15, 0, 0], 5: [45, 33, 20, 2, 0], 6: [30, 40, 25, 5, 0], 7: [19, 30, 40, 10, 1], 8: [15, 20, 32, 30, 3], 9: [10, 17, 25, 33, 15], 10: [5, 10, 20, 40, 25], 11: [1, 2, 12, 50, 35] },
    pool: [30, 25, 18, 10, 9],
    xp: { 1: 2, 2: 2, 3: 6, 4: 10, 5: 20, 6: 36, 7: 60, 8: 68, 9: 68 },
    dmg: { 1: 0, 2: 2, 3: 6, 4: 7, 5: 10, 6: 12, 7: 17 }, alive: 5,
    base: 5, natural: 2, roll: 2, keep: 20,           // keep：升 8 以后至少留这么多钱搜牌，才算“到了能搜的时候”
    rollFrom: { 5: "2-5", 6: "3-2", 7: "4-1" },       // 追三星的阵容，几级在什么时候到
  };
  const cn = (t) => `${t[0]}-${t[1]}`, pc = (x) => `${x < 0.095 ? Math.max(1, Math.round(x * 100)) : Math.round(x * 20) * 5}%`;   // 概率是估的，10% 以上取整到 5

  function create(cfg = {}) {
    const C = { ...DEF, ...(cfg.tempo || {}) }, step = cfg.interestStep || 10, cap = cfg.interestCap ?? 5, perXp = cfg.xpPerBuy || 4, perGold = cfg.goldPerBuy || 4;
    const parse = (s) => { const m = /^(\d)-(\d)$/.exec(s || ""); return m ? [+m[1], +m[2]] : null; };
    const at = (t, s) => { const [a, b] = parse(s); return t[0] > a || (t[0] === a && t[1] >= b); };
    const next = ([a, b]) => (a > 1 && (b === 3 || b === 4) ? [a, 5] : b >= (a === 1 ? 4 : 7) ? [a + 1, 1] : [a, b + 1]);     // x-4 是选秀，不发钱不发经验
    const interest = (g) => Math.min(cap, Math.floor(Math.max(0, g) / step));
    const streakGold = (n) => { n = Math.abs(n || 0); return n >= 6 ? 3 : n >= 5 ? 2 : n >= 2 ? 1 : 0; };
    /* 现在一口气买到 L 级要多少金 */
    const cost = (s, L) => {
      let x = -(s.xp || 0); for (let l = s.level; l < L; l++) x += (l === s.level && s.xpNeed) || C.xp[l] || 68;
      return L <= s.level ? 0 : Math.ceil(Math.max(0, x) / perXp) * perGold;
    };
    /* 什么都不花，第几回合能升到 L 级、还剩 keep 金 */
    function when(s, L, keep = 0, max = 18) {
      let t = parse(s.stage), g = s.gold, q = { level: s.level, xp: s.xp || 0, xpNeed: s.xpNeed };
      for (let k = 0; k <= max; k++) {
        const c = cost(q, L); if (g - c >= keep) return { k, stage: cn(t), left: g - c, gold: g, cost: c };
        g += C.base + interest(g) + (k ? 0 : streakGold(s.streak)); t = next(t);
        q.xp += C.natural; const up = q.xpNeed || C.xp[q.level]; if (up && q.xp >= up) { q.xp -= up; q.level++; q.xpNeed = null; }
      }
      return null;
    }
    const loss = (a) => (C.dmg[a] ?? 17) + C.alive;
    /* 从现在起每场都输，打到第几回合没血。x-7 打野怪，不算 */
    function dies(s) {
      if (s.hp == null) return null;
      let t = parse(s.stage), hp = s.hp, n = 0; if (t[1] === 4) t = next(t);
      for (let i = 0; i < 40; i++) { if (t[1] !== 7 && t[0] > 1) { n++; hp -= loss(t[0]); if (hp <= 0) return { n, stage: cn(t) }; } t = next(t); }
      return { n, stage: cn(t) };
    }
    /* 花 gold 金（连买牌的钱），在 L 级把一个 c 费棋子从 have 张凑到 want 张的机会。kinds：这个费用现在能刷出几种棋子 */
    const slot = (c, L, have, kinds) => (C.odds[Math.min(11, L)]?.[c - 1] || 0) / 100 * Math.max(0, C.pool[c - 1] - have) / Math.max(1, C.pool[c - 1] * kinds - have);
    function chance(c, L, have, want, gold, kinds) {
      const need = want - have; if (need <= 0) return 1;
      const n = Math.floor(Math.max(0, gold - need * c) / C.roll) * 5, p = slot(c, L, have, kinds); if (!n || !p) return 0;
      let q = Math.pow(1 - p, n), sum = 0; for (let i = 0; i < need; i++) { sum += q; q *= (n - i) / (i + 1) * p / (1 - p); }
      return Math.max(0, 1 - sum);
    }
    /* 平均要花多少金（含买牌） */
    const avgGold = (c, L, have, want, kinds) => { const p = slot(c, L, have, kinds), need = want - have; return need <= 0 ? 0 : p ? Math.round(need / (5 * p) * C.roll + need * c) : Infinity; };
    const odds = (c, L) => C.odds[Math.min(11, L)]?.[c - 1] || 0;

    /* P：打法 { kind: "fast" 到高等级再搜 | "roll" 追三星, L: 在几级搜, main: {name, cost, have, kinds, avg: {1,2,3}}, curve: 这回合一般几级, open: 没认出阵容 }
     * 返回 { cls, act, why: [...], short, because }：act 现在做什么，why 理由，short/because 给游戏上的小窗 */
    function decide(s, P) {
      const t = parse(s.stage); if (!t || t[0] < 2 || s.gold == null || s.level == null) return null;
      const far = P.kind === "fast" && s.level < 8;                  // 5 费主C 也先到 8 级，再想 9 级的事
      const g = s.gold, m = far && P.main?.cost >= 5 ? null : P.main, a = t[0], L = far ? Math.min(8, P.L) : P.L, d = dies(s), left = d ? d.n : 9, why = [];
      const out = (cls, act, short, because, spend = 0) => ({ cls, act, why, short, because, spend });     // spend：这一步升级要花多少，剩下的才能买牌
      const tier = m?.cost || (L >= 9 ? 5 : 4), up2 = `商店出 ${tier} 费牌：${odds(tier, s.level)}% → ${odds(tier, L)}%`;       // 这次升级图的是哪个费用的牌
      const life = d && `${s.hp} 血，第 ${a} 阶段输一场约掉 ${loss(a)}，一直输的话 ${d.stage} 就没了`;
      const two = (g1, g2) => { const x = chance(m.cost, s.level, m.have, P.want, g1, m.kinds), y = chance(m.cost, L, m.have, P.want, g2 ?? g1, m.kinds); return [x, y]; };
      const tgt = `${P.want === 9 ? 3 : 2}★ ${m?.name}`, oddsWhy = () => `${m.cost} 费牌 ${s.level} 级每格 ${odds(m.cost, s.level)}%，${L} 级 ${odds(m.cost, L)}%`;
      const avgWhy = (x, y) => m?.avg?.[x] && m?.avg?.[y] && m.avg[x] - m.avg[y] > 0.4 && `高分段里 ${m.name} 停在 ${x}★ 平均第 ${m.avg[x].toFixed(1)} 名，${y}★ 第 ${m.avg[y].toFixed(1)} 名`;
      const push = (...x) => why.push(...x.filter(Boolean));
      const done = !m || m.have >= P.want;

      /* 快没血了：利息来不及拿 */
      if (left <= 2 && a >= 3) {
        const up = s.level + 1, c = cost(s, up), go = s.level < Math.max(L, 8) && g - c >= 10;
        push(life, g >= 10 && `现在 ${g} 金全留着，每回合也只多 ${interest(g)} 金，来不及用上`);
        if (g < 4) return out("bad", `钱已经花完了：把最强的 ${s.level} 个都放上去，装备全合上。`, "装备全合上，上最强阵容", `再输 ${left} 场就没了`);
        if (go) return out("bad", `别存了：先升 ${up} 级（${c} 金），剩下 ${g - c} 金全部刷新找升星。`, `别存了：升 ${up} 级，剩 ${g - c} 金全刷`, `再输 ${left} 场就没了`, c);
        return out("bad", `别存了：${g} 金现在全部刷新，先把场上的升到 2★。`, `别存了：${g} 金全刷，找升星`, `再输 ${left} 场就没了`);
      }

      if (P.kind === "roll") {
        if (done) {
          const up = s.level + 1, c = cost(s, up);
          push(`${m.name} 已经 3★，再刷新帮助不大；多一个人口就多一个羁绊位`);
          if (s.level >= 9) return out("info", "主C已经三星：有钱就补 2★ 高费棋子。", "补 2★ 高费棋子", "主C已三星");
          return g >= c ? out("good", `升 ${up} 级（${c} 金，剩 ${g - c}）。`, `升 ${up} 级：${c} 金，剩 ${g - c}`, `${m.name} 已三星，人口最值`, c) : out("info", `攒钱升 ${up} 级，还差 ${c - g} 金。`, `攒钱升 ${up} 级，还差 ${c - g}`, `${m.name} 已三星，人口最值`);
        }
        if (s.level < L) {
          const c = cost(s, L), due = at(t, C.rollFrom[L] || "3-2"), one = s.level + 1, c1 = cost(s, one);
          push(`${m.name} 是 ${m.cost} 费，要 9 张才三星：${L} 级每格 ${odds(m.cost, L)}%${odds(m.cost, L + 1) < odds(m.cost, L) ? `，再升到 ${L + 1} 级反而掉到 ${odds(m.cost, L + 1)}%` : ""}，所以停在 ${L} 级搜`, avgWhy(2, 3));
          if (due && g >= c) return out("good", `升到 ${L} 级（${c} 金，剩 ${g - c}），以后停在这一级搜 ${m.name}。`, `升 ${L} 级：${c} 金，剩 ${g - c}`, `停在 ${L} 级搜 ${m.name}`, c);
          if (s.level < P.curve && g >= c1 && g - c1 >= (a >= 3 ? 10 : 0)) return out("info", `升 ${one} 级（${c1} 金，剩 ${g - c1}）。`, `升 ${one} 级：${c1} 金，剩 ${g - c1}`, `${L} 级才开始搜 ${m.name}`, c1);
          const w = when(s, L); return out("info", `先攒钱，${w ? `${w.stage} 能升 ${L} 级` : `准备升 ${L} 级`}。`, `先攒钱${w ? `，${w.stage} 升 ${L} 级` : ""}`, `${L} 级才开始搜 ${m.name}`);
        }
        const all = avgGold(m.cost, s.level, m.have, 9, m.kinds), low = left <= 4, use = low ? g : g - 50;
        push(`${m.name} 有 ${m.have} 张，离三星还差 ${9 - m.have} 张，${s.level} 级平均还要花约 ${all} 金（没算别人手上拿走的）`, avgWhy(2, 3));
        if (low) { push(life); return out("warn", `血不多了，别再慢慢搜：${g} 金往下刷，先凑 ${m.name} 和场上的升星。`, `${g} 金往下刷，先保血`, `一直输的话 ${d.stage} 就没了`); }
        if (use >= 2) { push("存着 50 金，每回合 5 金利息照拿，只花多出来的"); return out("good", `慢慢搜：只用超过 50 的 ${use} 金刷新找 ${m.name}。`, `慢搜：用多出来的 ${use} 金找 ${m.name}`, `还差 ${9 - m.have} 张，留 50 吃利息`); }
        push(`现在 ${g} 金，每回合利息 ${interest(g)}；到 50 金以后每回合多出来的钱都能拿去搜`);
        return out("info", `先攒到 50 金再搜 ${m.name}。`, "先攒到 50 金再搜", `还差 ${9 - m.have} 张，利息先拿满`);
      }

      /* 到 8 级（5 费主C 到 9 级）再搜 */
      if (s.level < L) {
        const c = cost(s, L), rest = g - c, w0 = when(s, L), w = when(s, L, C.keep), late = a >= 5 || (a === 4 && (t[1] >= 5 || (t[1] >= 2 && s.streak <= -2)));      // 连败着等不如先多上一个人
        if (m && s.level >= 6 && !done) { const [x, y] = two(40); push(`${oddsWhy()}；同样花 40 金凑 ${tgt}，${s.level} 级约 ${pc(x)}，${L} 级约 ${pc(y)}`); }
        else if (s.level >= 6) push(`${tier} 费牌 ${s.level} 级每格 ${odds(tier, s.level)}%，${L} 级 ${odds(tier, L)}%：钱留到 ${L} 级再搜`);
        if (rest >= 0 && a >= 4 && (rest >= C.keep || left <= 5 || late)) {
          push(left <= 5 && life, rest < 6 && "剩的钱少也值：多上一个人，而且每回合送的商店也按 8 级的概率来");
          return out("good", `升 ${L} 级（${c} 金），剩 ${rest} 金${rest >= 6 ? `，接着刷新找 ${m && !done ? m.name : `${tier} 费和升星`}` : "，下回合有钱了再搜"}。`, `升 ${L} 级：${c} 金，剩 ${rest}${rest >= 6 ? " 搜牌" : ""}`, up2, c);
        }
        const one = s.level + 1, c1 = cost(s, one), after = g - c1;
        if (one < L && s.level < P.curve && after >= (a >= 3 ? 10 : 0)) {
          const w1 = when({ ...s, gold: after, level: one, xp: 0, xpNeed: null }, L), lag = w0 && w1 ? w1.k - w0.k : 0;
          push(`${s.stage} 一般是 ${P.curve} 级；经验不会浪费，现在升只让升 ${L} 级${lag > 0 ? `晚约 ${lag} 回合` : "不变慢"}`);
          if (lag <= 2) return out("info", `升 ${one} 级（${c1} 金，剩 ${after}）：多上一个人。`, `升 ${one} 级：${c1} 金，剩 ${after}`, "多上一个人，经验不浪费", c1);
        }
        if (left <= 4 && a >= 4 && !(w0 && w0.k <= 1)) {
          push(life, w0 && `攒到能升 ${L} 级要等到 ${w0.stage}，血可能撑不住`);
          const use = Math.max(0, g - 10); return use >= 6 ? out("warn", `先在 ${s.level} 级刷 ${use} 金，把场上的升到 2★ 稳住血量。`, `先刷 ${use} 金稳血，找升星`, `一直输的话 ${d.stage} 就没了`) : out("warn", "钱不够搜也不够升：装备全合上，上最强的几个。", "装备全合上，上最强阵容", `一直输的话 ${d.stage} 就没了`);
        }
        const x = w && (!w0 || w.k - w0.k <= 3) ? w : w0;
        push(x && `按现在的收入，${x.stage} 有约 ${x.gold} 金，升 ${L} 级花 ${x.cost}，剩 ${x.left}`, s.streak <= -2 && left > 5 && `连败也有钱拿（每回合 +${streakGold(s.streak)}），${life}，还撑得住`, s.streak >= 2 && `连胜每回合多 ${streakGold(s.streak)} 金，场面不弱就别动`);
        const over = Math.floor((g - cap * step) / perGold) * perGold, ns = P.next;
        if (over >= perGold) { why.unshift(`利息到 ${cap * step} 金就满了，多出来的放着不生钱，换成经验不亏`); return out("good", `用超过 ${cap * step} 的 ${over} 金买经验，其余留着${x ? `：${x.stage} 升 ${L} 级，能剩约 ${x.left} 金` : ""}。`, `多的 ${over} 金买经验${x ? `，${x.stage} 升 ${L} 级` : ""}`, "利息 50 就满了，多的放着不生钱"); }
        if (a === 2 && ns) { why.unshift(`每存 10 金，每回合多 1 金；现在 ${g} 金，利息 ${interest(g)}。前期掉血少（第 2 阶段输一场约 ${loss(2)}），钱留着更值`); return out("info", `别刷新，只买能升星、能开羁绊的牌；${ns[0]} 升 ${ns[1]} 级。`, `别刷新，${ns[0]} 升 ${ns[1]} 级`, `每存 10 金每回合多 1 金，现在利息 ${interest(g)}`); }
        return out("info", `攒钱，别搜${x ? `：${x.stage} 升 ${L} 级，能剩约 ${x.left} 金` : ""}。`, `攒钱别搜${x ? `，${x.stage} 升 ${L} 级` : ""}`, `${tier} 费牌：${s.level} 级 ${odds(tier, s.level)}%，${L} 级 ${odds(tier, L)}%`);
      }
      const low = left <= 4, keep = low ? 0 : 10;
      if (!done) {
        const use = g - keep, p = chance(m.cost, s.level, m.have, P.want, use, m.kinds);
        push(avgWhy(1, 2), `还差 ${P.want - m.have} 张，${s.level} 级平均要花约 ${avgGold(m.cost, s.level, m.have, P.want, m.kinds)} 金（没算别人手上拿走的）`, low && life);
        if (use >= 10 && (low || p >= 0.1)) return out(low ? "warn" : "good", `现在搜 ${m.name}：刷 ${use} 金${keep ? `，留 ${keep}` : ""}，凑到 ${tgt} 的机会约 ${pc(p)}；凑到就停。`, `搜 ${m.name}：${use} 金，约 ${pc(p)} 到 2★`, m.avg?.[1] && m.avg?.[2] ? `1★ 平均第 ${m.avg[1].toFixed(1)} 名，2★ 第 ${m.avg[2].toFixed(1)}` : low ? `一直输的话 ${d.stage} 就没了` : "2★ 主C 最要紧");
        return out("info", `${g} 金凑到 ${tgt} 的机会只有约 ${pc(p)}，先攒两回合再一次花。`, `先攒钱，再一次搜 ${m.name}`, "零碎地搜，利息和牌都拿不到");
      }
      if (s.level >= 9) { push("9 级以后 5 费牌多，钱花在补 2★ 上"); return out("info", `搜 5 费和升星${low ? "" : "，留 20 金"}。`, "搜 5 费和升星", `5 费 ${s.level} 级每格 ${odds(5, s.level)}%`); }
      const c9 = cost(s, 9), w9 = when(s, 9, 10), ones = P.ones || [], list = ones.slice(0, 3).join("、") + (ones.length > 3 ? ` 等 ${ones.length} 个` : "");
      if (ones.length && (low || ones.length >= 3) && g - keep >= 10) {
        push(low && life, `场上还有 ${ones.length} 个 1★：${list}；升到 2★ 血量和伤害都接近翻倍`);
        return out(low ? "warn" : "good", `刷 ${g - keep} 金${keep ? `，留 ${keep}` : ""}，把场上 1★ 的升到 2★（${list}）。`, `刷 ${g - keep} 金，1★ 升 2★`, low ? `一直输的话 ${d.stage} 就没了` : `场上还有 ${ones.length} 个 1★`);
      }
      if (low) {
        push(life);
        if (g >= c9) { push("场上都升过星了，多一个人口比再刷更实在"); return out("good", `升 9 级（${c9} 金），剩 ${g - c9} 金接着搜 5 费。`, `升 9 级：${c9} 金，剩 ${g - c9}`, `一直输的话 ${d.stage} 就没了`, c9); }
        return out("warn", `先保血：${g} 金刷新，找场上的升星。`, `${g} 金全刷，找升星`, `一直输的话 ${d.stage} 就没了`);
      }
      push(m && `${m.name} 已经 2★，再搜不划算`, `5 费牌 8 级每格 ${odds(5, 8)}%，9 级 ${odds(5, 9)}%，还多一个人口`);
      if (g - c9 >= 10) return out("good", `升 9 级（${c9} 金，剩 ${g - c9}）。`, `升 9 级：${c9} 金，剩 ${g - c9}`, `商店出 5 费牌：${odds(5, 8)}% → ${odds(5, 9)}%`, c9);
      return out("info", `停手攒钱${w9 ? `，${w9.stage} 升 9 级` : ""}。`, `停手攒钱${w9 ? `，${w9.stage} 升 9 级` : ""}`, m ? `${m.name} 已 2★，9 级 5 费 ${odds(5, 9)}%` : `9 级 5 费 ${odds(5, 9)}%`);
    }
    return { decide, when, dies, chance, avgGold, cost, odds, streakGold, loss, C };
  }
  root.Tempo = { create, DEF };
})(typeof window !== "undefined" ? window : globalThis);
