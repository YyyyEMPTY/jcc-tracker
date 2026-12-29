/* 机制模型：不看“别人带什么”，按技能和装备的说明算。
 *   每个棋子的技能拆解在 jccdata/mechanics.json（人工读说明写的），数值来自 gamedata.json 的 skills；
 *   装备的属性和特效从 gamedata.json 的说明文字里读出来，热补丁改数字会自动跟上。
 * 做法：让这个棋子带着这些装备打一场约 30 秒的战斗（0.25 秒一步），
 *   价值 = 打出的有效伤害 + 替队伍扛下的伤害 + 给队友的加成。装备值多少 = 带上以后价值多了多少。
 * 敌人的血量、双抗、火力是按阶段的估计值（strategy.json 的 mech 可以改），所以结果只用来比较，不是实战伤害。
 * 用大样本对局检验过：模拟能分清“合不合适”，但在合适的几件里排不出先后。所以 value() 只拿它打底，
 *   合适的几件之间由 web/weigh.js（真实名次加权）来排。
 * 纯函数，不碰页面。
 */
"use strict";
(function (root) {
  const DEFAULTS = {
    // 各阶段的“典型敌人”：hp 血量，tank/back 前排和后排的双抗，dps 敌方全队每秒火力
    env: {
      2: { hp: 900, tank: 45, back: 25, dps: 495 },
      3: { hp: 1500, tank: 65, back: 32, dps: 975 },
      4: { hp: 2300, tank: 90, back: 38, dps: 1650 },
      5: { hp: 3000, tank: 110, back: 42, dps: 2550 },
      6: { hp: 3500, tank: 125, back: 45, dps: 3150 },
    },
    frontShare: 0.65,                         // 我的伤害有多少打在前排身上
    fires: [0.7, 1.2],                        // 遇到弱的和强的对手各打一场取平均，免得“差一点放出技能”让结果大跳
    fireTank: [1.1, 1.8],                     // 坦克要用打得死它的对手来比：敌人太弱时带什么都站满 30 秒，比不出谁更硬
    suit: [0.6, 0.85, 0.375],                 // 战力曲线：提升到“最好那件”的 60% 就算合适（给 85% 的分），再往上每多一分只算 0.375，免得模拟里的小差别带偏
    time: 30, full: 16, half: 8,              // 打 30 秒；16 秒以后的伤害每 8 秒价值减半（战斗往往已经分出胜负）
    grow: [0.7, 0.04, 1.6],                   // 敌人也会越打越强：火力从 0.7 倍起，每秒 +0.04，最多 1.6 倍
    manaHit: { marksman: 10, fighter: 10, assassin: 10, caster: 7, tank: 5 },   // 每次普攻回蓝
    regen: { caster: 2 },                     // 每秒自然回蓝
    tankMana: [0.01, 0.03, 15],               // 坦克挨打回蓝：减伤前 1% + 减伤后 3%，每秒上限
    focus: { tank: [0.42, 0.42, 0], fighter: [0.1, 0.28, 10], assassin: [0.1, 0.26, 9], back: [0.03, 0.11, 16] },   // [开始时吃多少火力, 之后, 几秒后]
    absorb: { tank: 0.4, fighter: 0.2, back: 0.1 },   // 扛 1 点伤害 相当于 打出多少有效伤害（近战输出和后排的本职不是扛伤害）
    foes: { tank: 4, front: 2, back: 0.5 },   // 同时有几个敌人在打我（石像鬼石板甲）
    antiHeal: 0.75,                           // 对面通常有重伤，自己的回血打折
    allyDps: 0.35,                            // 我方其他人的火力 ÷ 敌方火力（算破甲、破魔对全队的好处）
    critDmg: 1.4, castTime: 0.6, asCap: 5,
    uptime: { melee: 0.85, ranged: 0.95 },    // 走位、换目标损失的普攻时间
    ccLoss: 0.07,                             // 被控制损失的时间（水银可以避免）
    burnUp: 0.6, wound: 0.15,                  // 重伤减少的敌方回血，折算成灼烧伤害的比例
  };
  const num = (s) => parseFloat(s);
  const STAT = [["物理加成", "ad", 0.01], ["法术加成", "ap", 0.01], ["攻击速度", "as", 0.01], ["暴击率", "crit", 0.01], ["暴击倍率", "cd", 0.01], ["法力回复", "regen", 1],
    ["生命上限", "hp", 1], ["护甲", "ar", 1], ["魔法抗性", "mr", 1], ["全能吸血", "vamp", 0.01], ["全能汲取", "vamp", 0.01], ["伤害增幅", "amp", 0.01], ["伤害减免", "dr", 0.01]];

  /* 把一件装备的说明文字读成数值 */
  function parseItem(it) {
    const o = { name: it.name }, add = (k, v) => (o[k] = (o[k] || 0) + v), d = (it.desc || "").replace(/\s+/g, "");
    for (const m of (it.stats || "").matchAll(/([+-][\d.]+)%?([^\s+]+)/g)) { const s = STAT.find((x) => m[2] === x[0]); if (s) add(s[1], num(m[1]) * s[2]); }
    const on = (re, f) => { const m = re.exec(d); if (m) { f(...m.slice(1).map(num)); o.known = true; } };
    on(/每秒获得([\d.]+)%可叠加的攻击速度/, (a) => (o.asSec = a / 100));
    on(/攻击提供([\d.]+)%可叠加的物理加成，至多至(\d+)次攻击。在\d+次攻击后，获得([\d.]+)%攻击速度/, (a, n, s) => (o.adHit = { v: a / 100, n, as: s / 100 }));
    on(/攻击提供([\d.]+)%可叠加的攻击速度。每3次攻击还会提供([\d.]+)%物理加成/, (a, b) => { o.asHit = a / 100; o.bothHit = b / 300; });
    on(/在攻击或受到伤害时获得([\d.]+)%物理加成和(?:[\d.]+%)?法术加成，至多可叠加(\d+)次/, (a, n) => (o.titan = { v: a / 100, n }));
    on(/叠满层数后，获得([\d.]+)%最大生命值/, (a) => { if (o.titan) o.titan.hp = a / 100; });
    on(/每(\d+)秒获得([\d.]+)%法术加成/, (t, a) => (o.apSec = a / 100 / t));
    on(/从所有来源中获得([\d.]+)%额外法术加成/, (a) => (o.apMul = a / 100));
    on(/从所有来源中获得([\d.]+)%额外物理加成/, (a) => (o.adMul = a / 100));
    on(/获得【技能暴击】()/, () => (o.skillCrit = 1));
    on(/每次普攻提供([\d.]+)额外法力值/, (a) => (o.manaHit = a));
    on(/如果暴击则提供额外的([\d.]+)法力值/, (a) => (o.manaCrit = a));
    on(/战斗开始时：获得([\d.]+)法力值/, (a) => (o.mana0 = a));
    on(/额外的([\d.]+)%法力值/, (a) => (o.manaMul = a / 100));
    on(/坦克(?:和|\/)战士：获得([\d.]+)护甲和魔抗/, (a) => (o.roleRes = a));
    on(/其它角色定位：获得([\d.]+)%物理加成和法术加成/, (a) => (o.roleBoth = a / 100));
    on(/对抗坦克时获得([\d.]+)%额外伤害增幅/, (a) => (o.ampTank = a / 100));
    on(/([\d.]+)%灼烧效果/, (a) => (o[/对[\d.]+格内的一名敌人/.test(d) ? "burnNear" : "burn"] = a / 100));   // 日炎只烧身边的人
    if (/攻击和技能(?:的)?伤害.*?([\d.]+)%魔抗击碎/.test(d)) { o.shredM = 0.3; o.known = true; }
    if (/攻击和技能的伤害会?对目标施加.*?护甲击碎/.test(d)) { o.shredP = 0.3; o.known = true; }
    if (/格内的敌人们.*?魔抗击碎/.test(d) && !o.shredM) { o.auraM = 0.3; o.known = true; }
    if (/格内的敌人们.*?护甲击碎/.test(d) && !o.shredP) { o.auraP = 0.3; o.known = true; }
    if (/获得2个效果/.test(d)) {                                       // 正义之手：高血量加伤翻倍，低血量吸血翻倍
      const m = /-([\d.]+)%物理加成和[\d.]+%法术加成。-([\d.]+)%全能汲取/.exec(d); if (m) { o.hoj = [num(m[1]) / 100, num(m[2]) / 100]; o.known = true; }
    }
    on(/暴击提供持续[\d.]+秒的([\d.]+)%伤害增幅，可叠加至多(\d+)次/, (a, n) => (o.critAmp = { v: a / 100, n }));
    const sh = /在([\d.]+)%生命值时，获得(?:([\d.]+)法力值和)?相当于(?:携带者)?([\d.]+)%最大生命值的护盾值/.exec(d);
    if (sh) { o.lowShield = { at: num(sh[1]) / 100, mana: num(sh[2]) || 0, v: num(sh[3]) / 100 * (/快速衰减/.test(d) ? 0.55 : 1) };   // 快速衰减的盾只能用上一半左右
      o.known = true; }
    on(/在该效果触发后，获得([\d.]+)%全能汲取/, (a) => (o.vampLow = a / 100));
    on(/在([\d.]+)%生命值时，短暂变为不可被选取状态/, (a) => (o.edge = { at: a / 100, heal: /所有已损失/.test(d) ? 1 : num(/治疗([\d.]+)%已损失/.exec(d)?.[1] || "0") / 100 }));
    on(/持续[\d.]+秒的相当于([\d.]+)%最大生命值的护盾值/, (a) => { if (!o.lowShield) o.shield0 = a / 100; });
    on(/治疗量和护盾值提升([\d.]+)%/, (a) => (o.healAmp = a / 100));
    on(/(?:^|。)获得([\d.]+)%最大生命值/, (a) => (o.hpMul = a / 100));
    on(/每有一个敌人正在以携带者为目标，携带者就会获得([\d.]+)护甲/, (a) => (o.perFoe = a));
    on(/每2秒治疗([\d.]+)%最大生命值/, (a) => (o.healSec = a / 200));
    on(/每秒回复([\d.]+)%已损失生命值/, (a) => (o.healMiss = a / 100));
    on(/来自攻击的伤害降低([\d.]+)%/, (a) => (o.drAtk = a / 100));
    on(/对邻格所有敌人造成([\d.]+)魔法伤害/, (a) => (o.thorn = a));
    on(/获得([\d.]+)%伤害减免。在高于50%生命值时，转而获得([\d.]+)%伤害减免/, (a, b) => (o.drHigh = [a / 100, b / 100]));
    on(/最初([\d.]+)秒获得([\d.]+)护甲和魔抗/, (t, a) => (o.resEarly = { t, v: a }));
    on(/为生命值百分比最低的友军提供相当于([\d.]+)%造成伤害值的治疗/, (a) => (o.allyVamp = a / 100));
    on(/持续([\d.]+)秒的控制免疫/, () => (o.unstop = 1));
    // 几件说明够清楚的神器
    on(/终结低于([\d.]+)%最大生命值的目标/, (a) => (o.exec = a / 100));
    on(/在施放第一个技能后，在5秒里持续回复共([\d.]+)法力值/, (a) => (o.manaOnce = a));
    on(/第一次攻击造成([\d.]+)额外魔法伤害/, (a) => (o.castHit = a));
    on(/^攻击造成([\d.]+)额外魔法伤害/, (a) => (o.onHitM = a));
    on(/攻击造成([\d.]+)额外真实伤害/, (a) => (o.onHitT = a));
    if (/装备2件随机/.test(d)) o.random = /光明/.test(d) ? 2 : 1;
    // 只有属性、没有特效的也算读懂了；有特效却没读懂的（大多是神器）不硬算，交给真实对局数据
    o.ok = !!o.known || (!d && !!it.stats) || /^携带者获得【/.test(d);
    return o;
  }

  /* 羁绊说明里的“数字【属性】”读成数值，给羁绊成员用 */
  const TRAIT_STAT = { 物理加成: ["ad", 0.01], 法术加成: ["ap", 0.01], 攻击速度: ["as", 0.01], 暴击率: ["crit", 0.01], 暴击倍率: ["cd", 0.01], 生命上限: ["hp", 1], 护甲: ["ar", 1], 魔法抗性: ["mr", 1], 伤害减免: ["dr", 0.01], 伤害加成: ["amp", 0.01], 全能吸血: ["vamp", 0.01], 法力回复: ["regen", 1] };
  const TRAIT_SKIP = /心之钢|K\/DA|大触打击乐|国风|唱片大亨|乡村音乐|一只怪乐团|音乐总监|EMO|作曲家|合成器浪潮/;   // 说明里的数字不是固定加成
  function parseTrait(line) {
    const o = {}, m = /^\((\d+)\)(.*)$/s.exec(line || ""); if (!m) return null;
    for (const x of m[2].split(/[；。]/)[0].matchAll(/([\d.]+)(%?)((?:【[^】]+】)+)/g)) for (const t of x[3].matchAll(/【([^】]+)】/g)) {
      const s = TRAIT_STAT[t[1]]; if (!s) continue;
      const k = s[0] === "hp" && x[2] ? "hpMul" : s[0];
      if (o[k] == null) o[k] = num(x[1]) * (k === "hpMul" ? 0.01 : s[1]);
    }
    const sh = /([\d.]+)护盾值/.exec(m[2]); if (sh) o.shieldFlat = num(sh[1]);
    return { n: +m[1], o };
  }

  function create({ skills, items, traits = [], mechanics, outcomes = null, config = {} }) {
    const C = { ...DEFAULTS, ...config, env: { ...DEFAULTS.env, ...(config.env || {}) } };
    const H = mechanics.heroes;
    const I = {}; for (const it of items) if (/成型装备|光明武器|神器装备|转职纹章/.test(it.type)) I[it.name] = parseItem(it);
    const T = {};
    for (const t of traits) { if (TRAIT_SKIP.test(t.name)) continue; const p = parseTrait(t.desc); if (p) (T[t.name] ||= {})[p.n] ||= p.o; }
    if (T["迅击鼓手"]) for (const k in T["迅击鼓手"]) { const o = T["迅击鼓手"][k]; if (o.as) { o.asStack = { v: o.as, n: 10 }; delete o.as; } }
    /* 当前激活的羁绊给这个棋子的加成 */
    function traitGear(hero, heroTraits, counts) {
      const out = [];
      for (const t of heroTraits || []) { const x = T[t]; if (!x) continue; const n = Object.keys(x).map(Number).filter((k) => k <= (counts?.[t] || 0)).sort((a, b) => b - a)[0]; if (n) out.push(x[n]); }
      return out;
    }
    const has = (hero) => !!(H[hero] && skills[hero]);
    const knows = (item) => !!I[item]?.ok;
    const back = (hero) => (skills[hero].range || 1) > 2;

    /* 打一场。opts: { stage, team:{shredP,shredM,burn}, bonus:[羁绊加成] } */
    function sim(hero, star, gear, opts = {}) {
      const u = H[hero], s = skills[hero], S = Math.min(3, star) - 1, E = C.env[Math.max(2, Math.min(6, opts.stage || 4))], team = opts.team || {}, fire = E.dps * (opts.fire || 1);
      const role = u.role, front = !back(hero);
      const L = [...gear.map((g) => (typeof g === "string" ? I[g] : g)).filter(Boolean), ...(opts.bonus || [])];
      const sums = {}, sum = (k) => { let v = sums[k]; if (v !== undefined) return v; v = 0; for (const x of L) if (typeof x[k] === "number") v += x[k]; return (sums[k] = v); };      // 一场里装备不变，每种属性只加一次
      const each = (k) => { const r = []; for (const x of L) if (x[k]) r.push(x[k]); return r; };
      const tanky = role === "tank" || role === "fighter", foesN = sum("perFoe") * (role === "tank" ? C.foes.tank : front ? C.foes.front : C.foes.back);
      const V = (i) => (i == null || i === -1 ? 0 : s.vals[i]?.[S] || 0);
      // —— 开场属性
      let adB = sum("ad") + (tanky ? 0 : sum("roleBoth")), apB = sum("ap") + (tanky ? 0 : sum("roleBoth")), asB = sum("as");
      const adMul = 1 + sum("adMul"), apMul = 1 + sum("apMul");
      const crit = 0.25 + sum("crit"), skillCrit = L.filter((x) => x.skillCrit).length;
      const cd = C.critDmg + sum("cd") + Math.max(0, crit - 1) * 0.5 + Math.max(0, skillCrit - 1) * 0.1;
      const critM = 1 + Math.min(1, crit) * (cd - 1), skM = skillCrit ? critM : 1;
      let armor = s.armor + sum("ar") + (tanky ? sum("roleRes") : 0) + foesN, mr = s.mr + sum("mr") + (tanky ? sum("roleRes") : 0) + foesN;
      const bonusHp = sum("hp") * (1 + (u.hpMul || 0));
      let maxHp = (s.hp[S] + bonusHp) * (1 + sum("hpMul")); if (u.hp3000 && maxHp >= 3000) maxHp *= 1 + u.hp3000;
      let hp = maxHp, shield = maxHp * sum("shield0") * (1 + sum("healAmp")) + sum("shieldFlat"), shieldEnd = 8;
      const healAmp = 1 + sum("healAmp"), ampB = sum("amp") + sum("ampTank") * C.frontShare * 0.8;
      const unstop = L.some((x) => x.unstop), up = (front ? C.uptime.melee : C.uptime.ranged) * (1 - (unstop ? 0 : C.ccLoss));
      // —— 穿透：同一种击碎不叠加；队伍里已经有了就没有额外好处
      const near = (k) => front && L.some((x) => x[k]);                  // 贴身光环：后排够不到敌人
      const selfP = !team.shredP && (L.some((x) => x.shredP) || near("auraP")), selfM = u.shred !== "m" && !team.shredM && (L.some((x) => x.shredM) || near("auraM"));
      const cutP = (selfP || team.shredP ? 0.7 : 1) * (1 - (u.pen?.p || 0)), cutM = (selfM || team.shredM || u.shred === "m" ? 0.7 : 1) * (1 - (u.pen?.m || 0));
      const mit = (cut, flat = 0) => C.frontShare * 100 / (100 + Math.max(0, E.tank * cut - flat)) + (1 - C.frontShare) * 100 / (100 + Math.max(0, E.back * cut - flat));
      const mp = mit(cutP, u.pen?.pf || 0), mm = mit(cutM);
      const tgMax = Math.max(1, ...u.parts.map((p) => (p.on === "atk" ? 1 : p.tg || 1)), ...(u.emp?.parts || []).map((p) => p.tg || 1));
      const cover = Math.min(1, 0.3 + 0.2 * (Math.max(tgMax, near("auraP") || near("auraM") ? 3 : 1) - 1));
      const ally = E.dps * C.allyDps, ph = team.ph == null ? 0.5 : team.ph;   // ph：队友的伤害里物理占多少（破甲只帮物理，破魔只帮法术）
      const teamShred = (selfP ? ally * ph * (mit(0.7) - mit(1)) : 0) + (selfM ? ally * (1 - ph) * (mit(0.7) - mit(1)) : 0);
      const burnV = !team.burn && !u.burn ? Math.max(0, ...L.map((x) => Math.max(x.burn || 0, front ? x.burnNear || 0 : 0))) : 0;
      const burnDps = burnV * E.hp * C.burnUp * Math.min(2.5, 1 + 0.5 * (tgMax - 1)) * (1 + C.wound);
      // —— 蓝
      const noMana = !(s.mana[1] > 0) && !u.auto, manaMax = s.mana[1], manaMul = 1 + sum("manaMul");
      let mana = (s.mana[0] || 0) + sum("mana0");
      const perHit = (C.manaHit[role] + sum("manaHit") + sum("manaCrit") * Math.min(1, crit)) * manaMul;
      const regen = ((C.regen[role] || 0) + (u.regen || 0) + sum("regen")) * manaMul;
      const titan = each("titan"), adHit = each("adHit"), asHit = sum("asHit"), bothHit = sum("bothHit"), asSec = sum("asSec"), apSec = sum("apSec"), asStack = each("asStack"), hoj = each("hoj");
      const vamp0 = sum("vamp") + (u.vamp || 0) + (u.vampAll || 0), lowSh = each("lowShield"), edge = each("edge"), drHigh = each("drHigh"), early = each("resEarly"), critAmp = each("critAmp");
      const dr0 = 1 - (1 - sum("dr")) * (1 - (u.dr || 0)) * (1 - sum("drAtk") * 0.5);
      const lam = role === "tank" ? C.absorb.tank : front || role === "assassin" ? C.absorb.fighter : C.absorb.back;
      const castT = u.castTime || C.castTime, foc = C.focus[front || role === "assassin" ? (role === "caster" || role === "marksman" ? "fighter" : role) : "back"];
      // —— 累计
      const R = { atk: 0, skill: 0, other: 0, tank: 0, ally: 0, casts: 0, hits: 0, phys: 0, magic: 0, true: 0 };
      let lock = 0, emp = 0, winT = 0, buffT = 0, castAs = 0, castAmp = 0, hitsD = 0, titanHp = false, vampLow = 0, revived = 0, manaOnce = sum("manaOnce"), onceT = 0, weakT = 0, tAlive = 0, drT = 0, armorGain = 0;
      const dt = 0.25;
      let w = 1, ADm = 1, APm = 1, amp = 1, adapt = false, dealt = 0;      // 这一刻的加成，下面两个函数要用（放在循环外面，不用每一步都新建函数）
      const raw = (p) => (V(p.ad) * ADm + V(p.ap) * APm + (p.hp || 0) * maxHp + V(p.arm) * (armor + mr) * 0.5 * 2 + V(p.max) * E.hp * (p.maxAP ? APm : 1));
      const hit = (ty, v, kind, sk) => {                                // 一份伤害：减抗、暴击、增伤
        if (adapt && ty === "p") ty = "m";
        const d = v * (ty === "p" ? mp : ty === "m" ? mm : 1) * (ty === "t" ? 1 : sk ? skM : critM) * amp;
        dealt += d; R[kind] += d * w; R[ty === "p" ? "phys" : ty === "m" ? "magic" : "true"] += d * w;
      };
      for (let t = 0; t < C.time; t += dt) {
        const pct = hp / maxHp; w = t < C.full ? 1 : Math.pow(0.5, (t - C.full) / C.half);
        // 随时间成长的属性
        let ad = adB, ap = apB + apSec * t, as = asB + asSec * t + castAs;
        for (const x of titan) { const n = Math.min(x.n, hitsD + (front ? t * 2.5 : t * 0.3)); ad += x.v * n; ap += x.v * n; if (x.hp && !titanHp && n >= x.n) { titanHp = true; hp += maxHp * x.hp; maxHp *= 1 + x.hp; } }
        for (const x of adHit) { ad += x.v * Math.min(x.n, hitsD); if (hitsD >= x.n) as += x.as; }
        as += asHit * hitsD; ad += bothHit * hitsD; ap += bothHit * hitsD;
        for (const x of asStack) as += x.v * Math.min(x.n, hitsD);
        for (const x of hoj) { const hi = pct > 0.5 ? 2 : 1; ad += x[0] * hi; ap += x[0] * hi; }
        if (u.asEvery) as += u.asEvery.v * Math.floor(hitsD / u.asEvery.n);
        if (u.lowHp && pct <= u.lowHp.at) { as += u.lowHp.as || 0; ad += u.lowHp.ad || 0; }
        if (winT > 0) as += u.win.as || 0;
        if (buffT > 0) as += u.buff.as;
        if (emp > 0) as += u.emp.as || 0;
        if (revived) as += u.revive.as;
        if (u.asToAd) { ad += as * u.asToAd; as = 0; }
        if (u.adToAp) { ap += ad + as; ad = 0; as = 0; }
        if (u.atkStack && hitsD / u.atkStack.per >= u.atkStack.max) ad += u.atkStack.full;
        ADm = 1 + ad * adMul; APm = 1 + ap * apMul; adapt = u.adaptive && APm > ADm;
        if (u.adaptive) ADm = APm = Math.max(ADm, APm);
        amp = 1 + ampB + castAmp; for (const x of critAmp) amp += x.v * x.n * Math.min(1, crit * 1.6) * Math.min(1, t / 4);
        if (u.exec) amp += u.exec; amp += sum("exec") * 0.7;
        dealt = 0;
        // 普攻
        let n = 0;
        if (!u.noAtk && lock <= 0) {
          n = Math.min(C.asCap, s.as * (1 + as)) * up * dt;
          let replaced = 0;
          if (emp > 0) { const m = Math.min(emp, n); replaced = u.emp.replace ? m : 0; for (const p of u.emp.parts) hit(p.ty, raw(p) * (p.k || 1) * m, "skill", 1); emp -= m; }   // 强化普攻是技能伤害：要有“技能暴击”才会暴击
          let plain = n - replaced;
          for (const p of u.parts) if (p.on === "atk") {
            if (p.fromCast && R.casts < p.fromCast) continue; if (p.form && pct > (u.lowHp?.at || 0)) continue;
            let m = p.every ? n / p.every : plain; if (p.perCast) m *= Math.min(R.casts, 4);
            if (!(m > 0)) continue;
            hit(p.ty, raw(p) * (p.k || 1) * m, "skill", 1);
            if (p.replace) plain = Math.max(0, plain - m);
          }
          if (u.atkStack) hit("p", V(u.atkStack.ad) * ADm * Math.min(u.atkStack.max, hitsD / u.atkStack.per) * n, "skill", 1);
          if (winT > 0) for (const p of u.win.parts || []) hit(p.ty, raw(p) * (p.k || 1) * n, "skill", 1);
          hit("p", s.ad[S] * ADm * plain, "atk", 0);
          const om = sum("onHitM"), ot = sum("onHitT"); if (om) hit("m", om * n, "other", 1); if (ot) hit("t", ot * n, "other", 1);
          hitsD += n; R.hits += n;
        }
        // 每秒的伤害
        for (const p of u.parts) if (p.on === "sec" && !(p.fromCast && R.casts < p.fromCast)) hit(p.ty, raw(p) * (p.k || 1) * dt, "skill", 1);
        // 回蓝和放技能
        const f = foc[0] + (foc[1] - foc[0]) * Math.max(0, Math.min(1, (t - foc[2]) / 4)) * (foc[2] ? 1 : 0);
        const inc = fire * Math.min(C.grow[2], C.grow[0] + C.grow[1] * t) * f * dt * (weakT > 0 ? 1 - u.weaken.v * 0.6 : 1);
        let cast = 0;
        if (u.auto) cast = Math.floor((t + dt) / u.auto) - Math.floor(t / u.auto);
        else if (!noMana && lock <= 0 && !(u.win && winT > 0)) {
          mana += n * perHit + regen * dt + (onceT > 0 ? manaOnce / 5 * dt : 0);
          if (role === "tank") mana += Math.min(C.tankMana[2] * dt, inc * C.tankMana[0] + inc * 100 / (100 + (armor + mr) / 2) * C.tankMana[1]) * manaMul;
          if (mana >= manaMax) { cast = 1; mana = 0; lock = u.castLock ? 0 : castT; if (u.castLock) mana = -regen * u.castLock; }
        }
        onceT -= dt; lock -= dt; weakT -= dt; buffT -= dt;
        if (winT > 0) { winT -= dt; if (winT <= 0) for (const p of u.win.end || []) hit(p.ty, raw(p) * (p.k || 1), "skill", 1); }
        let heal = 0;
        if (cast) {
          R.casts++; if (manaOnce && onceT < 0 && R.casts === 1) onceT = 5;
          for (const p of u.parts) if (p.on === "cast" && !(p.fromCast && R.casts <= p.fromCast)) {
            let k = p.k || 1; if (p.ramp) k = Math.min(p.cap, k + p.ramp * (R.casts - 1)); if (p.asK) k *= 1 + p.asK * as; if (p.beats) k *= p.beats * Math.min(2, 0.5 + as);
            hit(p.ty, raw(p) * k * (p.dot ? Math.min(1, (C.time - t) / 15) : 1), "skill", 1);
          }
          if (u.emp) emp = u.emp.n; if (u.win) winT = u.win.dur; if (u.buff) buffT = u.buff.dur; if (u.stackAS) castAs += u.stackAS;
          if (u.stackAmp) castAmp = Math.min(u.stackAmp.cap, castAmp + u.stackAmp.v); if (u.stackArmor && armorGain < 60) { armor += u.stackArmor; mr += u.stackArmor; armorGain += u.stackArmor; }
          if (u.weaken) weakT = u.weaken.dur;
          for (const x of u.heal || []) heal += ((x.hp || 0) * maxHp + (x.flat != null ? V(x.flat) : 0) + (x.hpOnce ? V(x.ap) * APm * (x.k || 1) : V(x.ap) * APm * (x.k || 1))) * healAmp;
          for (const x of u.shield || []) { shield += ((x.hp || 0) * maxHp + V(x.ap) * APm) * (x.k || 1) * healAmp; shieldEnd = t + 4; }
          for (const x of u.ally || []) R.ally += V(x.ap) * APm * (x.k || 1) * healAmp * C.absorb.tank * 1.5 * w;
          for (const x of u.allyDmg || []) R.ally += V(x.ap) * APm * (x.k || 1) * w;
          if (u.cc) R.ally += u.cc * E.dps * 0.12 * C.absorb.tank * w;                 // 控住一个人 1 秒 ≈ 少挨全队 12% 的火力
          const ch = sum("castHit"); if (ch) hit("m", ch, "other", 1);
        }
        // 给队伍的好处
        if (teamShred) R.ally += teamShred * cover * dt * w;
        if (burnDps) R.other += burnDps * dt * w;
        const th = sum("thorn"); if (th && front) R.other += th * 0.6 * mm * dt * w;          // 反伤两秒一次，身边通常 1 个多敌人
        const av = sum("allyVamp"); if (av) R.ally += av * dealt * C.absorb.tank * 0.6 * w;
        // 挨打
        tAlive += dt;
        if (u.atkHeal) heal += (u.atkHeal.hp * maxHp + V(u.atkHeal.ap) * APm) * n;
        let vamp = vamp0 + vampLow; for (const x of hoj) vamp += x[1] * (pct > 0.5 ? 1 : 2);
        heal += vamp * dealt + sum("healSec") * maxHp * dt + sum("healMiss") * (maxHp - hp) * dt;
        hp = Math.min(maxHp, hp + heal * C.antiHeal);
        let ar = armor, m2 = mr, dr = dr0; for (const x of early) if (t < x.t) { ar += x.v; m2 += x.v; } for (const x of drHigh) dr = 1 - (1 - dr) * (1 - (pct > 0.5 ? x[1] : x[0]));
        let take = inc * (1 - dr) * (50 / (100 + ar) + 50 / (100 + m2));
        if (u.flat) take = Math.max(take * 0.4, take - (u.flat.base + V(u.flat.ap) * APm) * (inc / 90));
        if (revived) take = maxHp * 0.22 * dt;
        R.tank += inc * w;
        if (t > shieldEnd) shield = 0;
        const b = Math.min(shield, take); shield -= b; hp -= take - b;
        for (const x of lowSh) if (!x.done && hp / maxHp <= x.at) { x.done = 1; shield += maxHp * x.v * healAmp; shieldEnd = Math.max(shieldEnd, t + 4); mana += x.mana * manaMul; vampLow += sum("vampLow"); }
        for (const x of edge) if (!x.done && hp / maxHp <= x.at) { x.done = 1; hp = Math.max(hp, 1); hp += (maxHp - hp) * x.heal + inc * 4 * 0.4; }
        if (hp <= 0) { if (u.revive && !revived) { revived = 1; hp = maxHp; } else break; }
      }
      for (const x of lowSh) delete x.done; for (const x of edge) delete x.done;
      R.alive = tAlive;
      R.dmg = R.atk + R.skill + R.other;
      R.v = R.dmg + R.ally + lam * R.tank;
      return R;
    }

    /* 价值（带缓存）。装备里有看不懂的神器时，那件按 0 算，由调用方另外处理 */
    let cache = new Map(), weigh = null;
    const firesOf = (hero) => (H[hero].role === "tank" ? C.fireTank : C.fires);
    const teamKey = (t) => (t ? (t.shredP ? "p" : "") + (t.shredM ? "m" : "") + (t.burn ? "b" : "") + (t.ph == null ? "" : t.ph) : "");
    const keep = (k, f) => { let v = cache.get(k); if (v === undefined) { v = f(); if (cache.size > 60000) cache = new Map(); cache.set(k, v); } return v; };
    const ctxKey = (hero, star, opts) => hero + "|" + star + "|" + (opts.stage || 4) + "|" + teamKey(opts.team) + "|" + (opts.bonusKey || "");
    /* 只按模拟：一场打下来值多少 */
    function power(hero, star, g, opts) {
      return keep(ctxKey(hero, star, opts) + "|" + g.join(","), () => firesOf(hero).reduce((a, f, _, F) => a + sim(hero, star, g, { ...opts, fire: f }).v / F.length, 0));
    }
    const alone = (opts) => { const t = opts.team; return t && (t.shredP || t.shredM || t.burn) ? { ...opts, team: { ph: t.ph } } : opts; };   // 先不管队友已经有的破甲/破魔/灼烧
    /* 这个棋子身上，最好的单件能涨多少战力：当尺子用 */
    const bestOne = (hero, star, o) => keep("1|" + ctxKey(hero, star, o), () => { const b = power(hero, star, [], o); return Math.max(1e-9, ...CRAFT.map((i) => power(hero, star, [i], o) - b)); });
    const curve = (q) => { const [x, y, k] = C.suit; return q < x ? Math.max(0, q) / x * y : y + (q - x) * k; };
    /* 模拟打底 × 真实名次加权。队友已经有破甲/破魔/灼烧时，重复的那部分照实扣掉 */
    function value(hero, star, gear, opts = {}) {
      const g = gear.length > 1 ? [...gear].sort() : gear, names = g.filter((i) => typeof i === "string" && I[i]?.ok);
      if (!weigh || !names.length) return power(hero, star, g, opts);
      return keep("w|" + ctxKey(hero, star, opts) + "|" + g.join(","), () => {
        const o = alone(opts), b = power(hero, star, [], o), raw = power(hero, star, g, o) - b, ref = bestOne(hero, star, o) * names.length;
        const dup = o === opts || raw <= 0 ? 1 : Math.max(0, Math.min(1, (power(hero, star, g, opts) - power(hero, star, [], opts)) / raw));
        return power(hero, star, [], opts) + ref * curve(raw / ref) * dup * names.reduce((a, i) => a + weigh.factor(i, hero), 0) / names.length;
      });
    }
    /* 给界面看的过程：伤害、扛伤、放几次技能、活多久 */
    function detail(hero, star, gear, opts = {}) {
      const L = firesOf(hero).map((f) => sim(hero, star, gear, { ...opts, fire: f })), o = {};
      for (const k of ["v", "dmg", "atk", "skill", "other", "phys", "magic", "true", "tank", "ally", "casts", "hits", "alive"]) o[k] = L.reduce((a, x) => a + x[k], 0) / L.length;
      return o;
    }
    const groupOf = (hero) => { if (H[hero].role === "tank") return "tank"; const p = profile(hero, 2); return p.phys >= p.magic ? "ad" : "ap"; };
    /* 技能推算 0~1：单带这件的提升 ÷ 最好那件的提升 */
    const fitOf = (item, hero) => { if (!I[item]?.ok || !has(hero)) return null; const o = { stage: 4 }; return Math.max(0, (power(hero, 2, [item], o) - power(hero, 2, [], o)) / bestOne(hero, 2, o)); };
    const setWeigh = (w) => { weigh = w; cache = new Map(); };
    const CRAFT = items.filter((i) => i.type === "成型装备" && I[i.name]?.ok && !I[i.name].random && i.recipe && !/冠冕/.test(i.name)).map((i) => i.name);
    /* 单件排行：在已有装备的基础上，多带这一件能让价值涨多少 */
    function rank(hero, star, worn = [], opts = {}, pool = CRAFT) {
      const base = value(hero, star, worn, opts);
      return pool.filter((i) => knows(i) && !worn.includes(i)).map((i) => ({ item: i, gain: value(hero, star, [...worn, i], opts) - base, pct: value(hero, star, [...worn, i], opts) / base - 1 })).sort((a, b) => b.gain - a.gain);
    }
    /* 最强的三件套：先按单件取前 14 名，再全部组合（含搭配效果） */
    function bestSets(hero, star, worn = [], opts = {}, n = 5, width = 14) {
      const left = 3 - worn.length; if (left <= 0) return [];
      const pool = rank(hero, star, worn, opts).slice(0, width).map((x) => x.item), out = [], base = value(hero, star, worn, opts);
      const go = (i, set) => { if (set.length === left) { out.push({ items: set, v: value(hero, star, [...worn, ...set], opts) }); return; } for (let j = i; j < pool.length; j++) go(j + 1, [...set, pool[j]]); };
      go(0, []);
      return out.map((x) => ({ ...x, pct: x.v / base - 1 })).sort((a, b) => b.v - a.v).slice(0, n);
    }
    /* 这个棋子吃什么：把差不多等价的一份属性分别加上去，看价值涨多少 */
    const PROBE = { 物理加成: { ad: 0.2 }, 法术加成: { ap: 0.2 }, 攻击速度: { as: 0.2 }, "暴击": { crit: 0.2 }, "技能暴击": { crit: 0.2, skillCrit: 1 }, 回蓝: { regen: 2 }, 生命: { hp: 300 }, 双抗: { ar: 20, mr: 20 }, 吸血: { vamp: 0.15 } };
    const profCache = new Map();
    function profile(hero, star = 2, opts = {}) {
      const k = hero + star + (opts.stage || 4) + (opts.bonusKey || ""); if (profCache.has(k)) return profCache.get(k);
      const b = detail(hero, star, [], opts), tot = b.atk + b.skill + b.other || 1;
      const eat = Object.entries(PROBE).map(([n, o]) => ({ stat: n, pct: detail(hero, star, [o], opts).v / b.v - 1 })).sort((x, y) => y.pct - x.pct);
      const r = { role: H[hero].role, note: H[hero].note, atk: b.atk / tot, skill: b.skill / tot, phys: b.phys / tot, magic: b.magic / tot, true: b.true / tot, casts: b.casts, alive: b.alive, dmgShare: b.dmg / b.v, eat, base: b };
      profCache.set(k, r); return r;
    }
    /* 一件装备的提升主要来自哪里：逐类去掉它的属性再打一场，看少了多少 */
    const PARTS = { 物理加成: ["ad", "adMul"], 法术加成: ["ap", "apMul", "apSec"], 攻速: ["as", "asSec", "asHit"], "越打越强的层数": ["adHit", "titan", "bothHit"], 暴击: ["crit", "cd"], 技能也能暴击: ["skillCrit"], 回蓝: ["regen", "manaHit", "manaCrit", "mana0", "manaMul", "manaOnce"],
      增伤: ["amp", "ampTank", "critAmp", "exec"], 破甲: ["shredP", "auraP"], 破魔: ["shredM", "auraM"], 灼烧: ["burn", "burnNear"], 吸血: ["vamp", "vampLow", "allyVamp"], "物理/法术加成": ["roleBoth", "hoj"], 生命值: ["hp", "hpMul"], 双抗: ["ar", "mr", "roleRes", "perFoe", "resEarly"], 护盾: ["shield0", "lowShield", "healAmp"], 减伤: ["dr", "drAtk", "drHigh", "edge"], 持续回血: ["healSec", "healMiss"], 反伤: ["thorn"], 免控: ["unstop"] };
    function explain(hero, star, worn, item, opts = {}) {
      const a = detail(hero, star, worn, opts), b = detail(hero, star, [...worn, item], opts), x = I[item], gain = b.v - a.v;
      const why = gain > 0 ? Object.entries(PARTS).filter(([, ks]) => ks.some((k) => x[k] != null)).map(([name, ks]) => {
        const y = { ...x }; for (const k of ks) delete y[k];
        return { name, share: (b.v - detail(hero, star, [...worn, y], opts).v) / gain };
      }).filter((w) => w.share > 0.12).sort((p, q) => q.share - p.share).slice(0, 3) : [];
      return { before: a, after: b, pct: b.v / a.v - 1, why };
    }
    /* 评一套三件套：是最强那套的几成、哪件最没用、换哪件名次最可能变好。
       换装只看真实名次（weigh.swap）：两件都要有足够对局、差距超过误差；自己战力涨跌另外列出来 */
    function review(hero, star, set, opts = {}) {
      const base = value(hero, star, [], opts), v = value(hero, star, set, opts), best = bestSets(hero, star, [], opts, 1)[0];
      const each = set.map((i, k) => ({ item: i, pct: power(hero, star, [...set].sort(), opts) / power(hero, star, set.filter((_, j) => j !== k).sort(), opts) - 1 })).sort((x, y) => x.pct - y.pct);
      let swap = null;
      if (weigh) set.forEach((out, k) => { for (const i of CRAFT) {
        if (set.includes(i) || !knows(i)) continue;
        const w = weigh.swap(hero, i, out); if (!w.ok || (swap && w.sure <= swap.sure)) continue;
        swap = { out, in: i, ...w, k };
      } });
      // 只看自己战力最想换的一件：如果名次不支持，告诉用户为什么不推荐
      let tempt = null; const p0 = power(hero, star, [...set].sort(), opts);
      set.forEach((out, k) => { for (const i of CRAFT) { if (set.includes(i)) continue; const g = power(hero, star, set.map((y, j) => (j === k ? i : y)).sort(), opts) / p0 - 1; if (!tempt || g > tempt.power) tempt = { out, in: i, power: g }; } });
      if (tempt && weigh) Object.assign(tempt, weigh.swap(hero, tempt.in, tempt.out));
      if (swap) { const g = set.map((y, j) => (j === swap.k ? swap.in : y)); swap.v = value(hero, star, g, opts); swap.pct = swap.v / v - 1; swap.power = power(hero, star, [...g].sort(), opts) / power(hero, star, [...set].sort(), opts) - 1; }
      return { score: Math.min(1, (v - base) / Math.max(1e-9, best.v - base)), pct: power(hero, star, [...set].sort(), opts) / power(hero, star, [], opts) - 1, each, swap, tempt, best };
    }
    /* 技能说明的文字变了 = 机制可能改了，拆解要复查 */
    const stale = Object.keys(H).filter((n) => skills[n] && H[n].shape && skills[n].shape !== H[n].shape);
    const missing = Object.keys(skills).filter((n) => !H[n] && skills[n].mana[1] < 9999);
    if (outcomes && root.Weigh) setWeigh(root.Weigh.create({ outcomes, groupOf, has, config: config.weigh || {} }));
    /* 放进“这套阵容里的真实名次”：之后所有推荐都会带上它 */
    const setLineup = (x) => { if (weigh) { weigh.setLineup(x); cache = new Map(); } };
    return { weigh: () => weigh, setWeigh, setLineup, groupOf, fitOf, power, sim, value, detail, explain, rank, bestSets, review, unit: (n) => H[n], profile, has, knows, traitGear, item: (n) => I[n], CRAFT, stale, missing, config: C };
  }
  root.Mech = { create, parseItem, parseTrait, DEFAULTS };
})(typeof window !== "undefined" ? window : globalThis);
