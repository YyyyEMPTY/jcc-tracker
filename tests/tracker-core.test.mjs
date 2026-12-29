import test from "node:test";
import assert from "node:assert/strict";
import "../web/tracker-core.js";

const C = globalThis.TrackerCore;
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test("copyOf: 一星=1张，二星=3张，三星=9张", () => {
  assert.equal(C.copyOf(1), 1);
  assert.equal(C.copyOf(2), 3);
  assert.equal(C.copyOf(3), 9);
  assert.equal(C.copyOf(undefined), 1);
});

test("tally: 认出的按星级转张数，没认出分上场/备战席", () => {
  const units = [
    { star: 2, bench: false },  // 认出的 3 张
    { star: 1, bench: false },  // 认出的 1 张
    { star: 2, bench: true },   // 备战席未确认 3 张
    { star: 1, bench: false },  // 上阵未确认 1 张
  ];
  const obs = [{ sure: true, name: "伊莉丝" }, { sure: true, name: "凯隐" }, { sure: false, name: null }, { sure: false, name: "乱猜" }];
  const r = C.tally(units, obs);
  assert.deepEqual(r.counts, { 伊莉丝: 3, 凯隐: 1 });
  assert.equal(r.unknownField, 1);
  assert.equal(r.unknownBench, 1);
  assert.equal(r.unknownCopies, 4);
});

test("summarizeScouts: 多家已确认张数合并，别家棋子的张数不会丢", () => {
  const roster = { 伊莉丝: { cost: 1 }, 龙女: { cost: 4 }, 不存在: undefined };
  const scouts = [
    { counts: { 伊莉丝: 3, 龙女: 1, 不存在: 99 }, unknownCopies: 5, unknownField: 2, unknownBench: 1 },
    { counts: { 伊莉丝: 1 }, unknownCopies: 3, unknownField: 1, unknownBench: 0 },
  ];
  const r = C.summarizeScouts(scouts, roster);
  assert.deepEqual(r.byName, { 伊莉丝: 4, 龙女: 1 });
  assert.deepEqual(r.costConfirmed, { 1: 4, 4: 1 });
  assert.equal(r.confirmed, 5);
  assert.equal(r.unknownCopies, 8);
  assert.equal(r.unknownField, 3);
  assert.equal(r.unknownBench, 1);
  assert.equal(r.seen, 2);
  assert.deepEqual(C.summarizeScouts([], roster), { byName: {}, costConfirmed: {}, confirmed: 0, unknownCopies: 0, unknownField: 0, unknownBench: 0, seen: 0, loose: 0 });
});

test("summarizeScouts: loose（没认出来在看谁）不计入剩余，也不数进已看家数", () => {
  const roster = { 伊莉丝: { cost: 1 } };
  const r = C.summarizeScouts([
    { counts: { 伊莉丝: 3 }, unknownCopies: 0 },
    { counts: { 伊莉丝: 9 }, unknownCopies: 4, loose: true },
  ], roster);
  assert.deepEqual(r.byName, { 伊莉丝: 3 });
  assert.equal(r.seen, 1);
  assert.equal(r.loose, 1);
  assert.equal(r.confirmed, 3);
  assert.equal(r.unknownCopies, 0);
});

test("rosterOverlap: 同一家的两份快照重合度高，不同家低", () => {
  const a = { 约里克: 3, 扎克: 5, 艾克: 3, 辛德拉: 9 };
  assert.equal(C.rosterOverlap(a, { ...a, 玛尔扎哈: 2 }), 0.8);        // 4 个共同 / 5 个并集
  assert.equal(C.rosterOverlap(a, { ...a }), 1);
  assert.equal(C.rosterOverlap(a, { 巴德: 1, 布隆: 3 }), 0);
  assert.equal(C.rosterOverlap(a, {}), 0);
  assert.equal(C.rosterOverlap({}, { 巴德: 1 }), 0);
});

test("computeMetrics: 剩余上限 = 总数 − 自己 − 已确认对手", () => {
  const m = C.computeMetrics({ total: 30, mine: 1, opp: 3, inShop: 0, tier: 15,
    costTotal: 450, costOwned: 1, costConfirmed: 3, costShop: 0 });
  assert.equal(m.remaining, 26);
  assert.equal(m.usable, 26);
  assert.equal(m.costAvailable, 446);
  near(m.probability, 15 * 26 / 446);
});

test("computeMetrics: 当前商店里的牌不算可用，但不算已被拿走", () => {
  const m = C.computeMetrics({ total: 30, mine: 1, opp: 3, inShop: 2, tier: 15,
    costTotal: 450, costOwned: 1, costConfirmed: 3, costShop: 2 });
  assert.equal(m.remaining, 26);
  assert.equal(m.usable, 24);
  assert.equal(m.costAvailable, 444);
  near(m.probability, 15 * 24 / 444);
});

test("computeMetrics: 不会出现负剩余 / 负概率；没有等级数据就没有概率", () => {
  const over = C.computeMetrics({ total: 9, mine: 5, opp: 6, inShop: 0, tier: 15, costTotal: 90, costOwned: 5, costConfirmed: 6, costShop: 0 });
  assert.equal(over.remaining, 0);
  assert.equal(over.usable, 0);
  assert.equal(over.probability, null);
  const noLevel = C.computeMetrics({ total: 30, mine: 0, opp: 0, inShop: 0, tier: null, costTotal: 450, costOwned: 0, costConfirmed: 0, costShop: 0 });
  assert.equal(noLevel.probability, null);
  const emptyCost = C.computeMetrics({ total: 30, mine: 0, opp: 0, inShop: 0, tier: 15, costTotal: 30, costOwned: 30, costConfirmed: 0, costShop: 0 });
  assert.equal(emptyCost.probability, null);
});

test("mergeMarks: 手动选的在前，本局自动加的接在后面且不重复", () => {
  assert.deepEqual(C.mergeMarks(["甲", "乙"], ["乙", "丙"]), ["甲", "乙", "丙"]);
  assert.deepEqual(C.mergeMarks([], ["丙"]), ["丙"]);
  assert.deepEqual(C.mergeMarks(["甲"], []), ["甲"]);
  assert.deepEqual(C.mergeMarks(undefined, undefined), []);
});

test("autoMarkStep: 连续稳定够久才自动加", () => {
  let r = C.autoMarkStep({}, ["甲", "乙"], [], 1000);
  assert.deepEqual(r.add, []);
  r = C.autoMarkStep(r.state, ["甲", "乙"], [], 2000);      // 才 1000ms，没到 1500
  assert.deepEqual(r.add, []);
  r = C.autoMarkStep(r.state, ["甲", "乙"], [], 2600);      // 1600ms：够了
  assert.deepEqual(r.add, ["甲", "乙"]);
  assert.deepEqual(r.state, {});
});

test("autoMarkStep: 缺席超过 gapMs 就重新计时", () => {
  let r = C.autoMarkStep({}, ["甲"], [], 0);
  r = C.autoMarkStep(r.state, [], [], 1500);               // 缺席 1500ms > 1000ms
  r = C.autoMarkStep(r.state, ["甲"], [], 1600);
  r = C.autoMarkStep(r.state, ["甲"], [], 2500);           // 重新计时后只过了 900ms
  assert.deepEqual(r.add, []);
});

test("autoMarkStep: 缺席没超过 gapMs 不重新计时", () => {
  let r = C.autoMarkStep({}, ["甲"], [], 0);
  r = C.autoMarkStep(r.state, [], [], 300);                // 闪了一帧
  r = C.autoMarkStep(r.state, ["甲"], [], 600);
  r = C.autoMarkStep(r.state, ["甲"], [], 1600);
  assert.deepEqual(r.add, ["甲"]);
});

test("autoMarkStep: 已在关注里或本局被移掉的名字不再进候选", () => {
  let r = C.autoMarkStep({}, ["甲", "乙", "丙"], ["乙"], 0);
  r = C.autoMarkStep(r.state, ["甲", "乙", "丙"], ["乙"], 900);
  r = C.autoMarkStep(r.state, ["甲", "乙", "丙"], ["乙", "丙"], 1600);
  assert.deepEqual(r.add, ["甲"]);
  assert.deepEqual(r.state, {});
});

test("autoMarkStep: holdMs=0 时第一帧就加（单张截图模式）", () => {
  const r = C.autoMarkStep({}, ["甲", "甲"], [], 1000, 0);
  assert.deepEqual(r.add, ["甲"]);
});

test("autoMarkDrop: 一直不在场上才移出；中间回来就重新计时", () => {
  const auto = ["甲", "乙"];
  let r = C.autoMarkDrop({}, ["甲", "乙"], auto, 0);            // 都在
  assert.deepEqual(r.drop, []);
  for (let t = 1000; t <= 9000; t += 1000) r = C.autoMarkDrop(r.state, ["甲"], auto, t);   // 乙从 1 秒缺席到 9 秒：满 8 秒、9 帧
  assert.deepEqual(r.drop, ["乙"]);
  assert.deepEqual(r.state, {});
  // 丙：缺席 5 秒后回来 → 重新计时，不该被移出
  let s = C.autoMarkDrop({}, [], ["丙"], 0).state;
  for (let t = 1000; t <= 5000; t += 1000) s = C.autoMarkDrop(s, [], ["丙"], t).state;
  r = C.autoMarkDrop(s, ["丙"], ["丙"], 6000);
  assert.deepEqual(r.drop, []);
  for (let t = 7000; t <= 14000; t += 1000) r = C.autoMarkDrop(r.state, [], ["丙"], t);
  assert.deepEqual(r.drop, []);                               // 回来之后只缺席了 7 秒
  r = C.autoMarkDrop(r.state, [], ["丙"], 15000);
  assert.deepEqual(r.drop, ["丙"]);
});

test("stageTick: 读错一位的跳变不算换局（3-2 读成 7-2 再回到 3-2）", () => {
  let r = C.stageTick(null, 32, 0);
  assert.equal(r.code, 32);
  r = C.stageTick(r.state, 72, 100);                       // 读成 7-2
  assert.equal(r.reset, false);
  assert.equal(r.code, 32);                                // 没连续 3 帧，不认
  for (let i = 0; i < 10; i++) r = C.stageTick(r.state, 32, 200 + i * 100);
  assert.equal(r.reset, false);                            // 回到 3-2：不该当成换局
  assert.equal(r.code, 32);
});

test("stageTick: 真的推进要连续 3 帧才认；真的换局要连续 5 帧且满 1.5 秒", () => {
  let r = C.stageTick(null, 36, 0);
  r = C.stageTick(r.state, 41, 100); assert.equal(r.code, 36);      // 4-1 第一帧
  r = C.stageTick(r.state, 41, 200); assert.equal(r.code, 36);
  r = C.stageTick(r.state, 41, 300); assert.equal(r.code, 41);      // 第三帧才认
  assert.equal(r.reset, false);
  let s = r.state;
  for (let i = 0; i < 4; i++) { r = C.stageTick(s, 11, 1000 + i * 100); s = r.state; assert.equal(r.reset, false); }
  r = C.stageTick(s, 11, 1500); assert.equal(r.reset, false);       // 帧数够了，但才 0.5 秒
  r = C.stageTick(r.state, 11, 2600); assert.equal(r.reset, true);  // 满 1.5 秒：换局
  assert.equal(r.code, 11);
});

test("stageTick: 只闪一帧的小回合号不算换局", () => {
  let r = C.stageTick(null, 32, 0);
  r = C.stageTick(r.state, 11, 100); assert.equal(r.reset, false);
  r = C.stageTick(r.state, 32, 200); assert.equal(r.reset, false); assert.equal(r.code, 32);
});

test("autoMarkDrop: 帧数不够不移出；隔太久没识别就重新计时", () => {
  let r = C.autoMarkDrop({}, [], ["甲"], 0);
  r = C.autoMarkDrop(r.state, [], ["甲"], 9000);                // 隔了 9 秒才下一帧：重新计时，只算 1 帧
  assert.deepEqual(r.drop, []);
  r = C.autoMarkDrop(r.state, [], ["甲"], 9500);
  assert.deepEqual(r.drop, []);                               // 才 2 帧、0.5 秒
  r = C.autoMarkDrop({}, [], ["甲"], 0);
  for (let t = 100; t <= 700; t += 100) r = C.autoMarkDrop(r.state, [], ["甲"], t);   // 7 帧但只过了 0.7 秒
  assert.deepEqual(r.drop, []);
});

test("highestTrait: 取人数最多的羁绊；空/0 返回 null", () => {
  const rows = [{ t: "舞者", n: 4 }, { t: "心之钢", n: 3 }, { t: "离子火花", n: 3 }];
  assert.deepEqual(C.highestTrait(rows), { t: "舞者", n: 4 });
  assert.equal(C.highestTrait([]), null);
  assert.equal(C.highestTrait([{ t: "舞者", n: 0 }]), null);
  assert.deepEqual(C.highestTrait([{ t: "甲", n: 2 }, { t: "乙", n: 2 }]), { t: "甲", n: 2 });   // 并列取先读到的
});

test("estimateComp: 覆盖率高且甩开第二名才算置信；否则不估", () => {
  const comps = [
    { id: "a", name: "五杀摇滚", tier: "A", traits: ["五杀乐队", "法师", "主宰"] },
    { id: "b", name: "永恩亚索", tier: "B", traits: ["舞者", "心之钢", "护卫"] },
  ];
  const sure = C.estimateComp([{ t: "五杀乐队", n: 5 }, { t: "法师", n: 2 }, { t: "主宰", n: 2 }], comps);
  assert.equal(sure.confident, true);
  assert.equal(sure.name, "五杀摇滚");
  assert.equal(sure.share, 1);
  const vague = C.estimateComp([{ t: "舞者", n: 2 }, { t: "心之钢", n: 1 }, { t: "五杀乐队", n: 2 }, { t: "法师", n: 1 }], comps);
  assert.equal(vague.confident, false);              // 两边都只盖住一半 → 不硬说
  assert.equal(C.estimateComp([], comps), null);
});

test("powerScore: 费用×星级 + 装备 + 羁绊；winProb: 同战力 50%、强者更高", () => {
  assert.equal(C.powerScore([{ cost: 1, star: 1 }], []), 1);
  assert.equal(C.powerScore([{ cost: 5, star: 3 }], []), 22.5);
  assert.equal(C.powerScore([{ cost: 1, star: 2, items: 3 }], []), 2.1 + 3 * 0.55);   // 2★1费 + 3 件装备
  assert.equal(C.powerScore([], [{ t: "护卫", n: 4 }, { t: "法师", n: 1 }]), 1.5);    // 4 人羁绊 +0.5*3，1 人不加
  assert.equal(C.winProb(10, 10), 0.5);
  const hi = C.winProb(15, 10), lo = C.winProb(10, 15);
  assert.ok(hi > 0.5 && lo < 0.5);
  near(hi + lo, 1);
  assert.equal(C.winProb(0, 10), null);
  assert.equal(C.winProb(10, 0), null);
  assert.ok(C.winProb(999, 1) <= 0.92 && C.winProb(1, 999) >= 0.08);
});

test("recommendComps: 只推预选阵容，羁绊搭/来牌多/本局刷到过的排前面", () => {
  const comps = [
    { id: "a", name: "花射", traits: ["花式射手", "主宰"], heroes: [{ name: "布隆", core: true }, { name: "拉克丝", carry: true }] },
    { id: "b", name: "五杀", traits: ["五杀乐队", "摇滚恶魔"], heroes: ["奥拉夫", "纳尔", "卡尔萨斯"] },
  ];
  // 我方羁绊是 主宰2 花式射手1 → 花射契合 1.0；五杀 0
  const traits = [{ t: "主宰", n: 2 }, { t: "花式射手", n: 1 }];
  let r = C.recommendComps(traits, [], {}, comps);
  assert.equal(r[0].id, "a");
  assert.equal(r[0].fitTrait, 1);
  assert.equal(r[1].fitTrait, 0);
  // 商店来了 拉克丝(carry w=2) → 花射来牌命中；再刷到布隆过 → seen 也加分
  r = C.recommendComps(traits, ["拉克丝", "盖伦"], { "布隆": 1 }, comps);
  assert.deepEqual(r[0].shopHits, ["拉克丝"]);
  assert.deepEqual(r[0].heroNames, ["布隆", "拉克丝"]);      // 详细棋子名单
  assert.equal(r[0].seenHits, 1);
  // 羁绊不搭但一直来牌：五杀的牌全在商店 → shop 分上去
  const r2 = C.recommendComps([{ t: "法师", n: 2 }], ["奥拉夫", "纳尔", "卡尔萨斯", "拉克丝"], {}, comps);
  assert.equal(r2[0].id, "b");
  assert.ok(r2[0].score > r2[1].score);
  // 无信号 → 全是 0 分，不报错
  assert.equal(C.recommendComps([], [], {}, comps)[0].score, 0);
  assert.deepEqual(C.recommendComps([], [], {}, []), []);
});

test("confirmComp: 严于预估——总羁绊≥4、我的覆盖≥0.8 且阵容侧覆盖≥0.5；优先精准阵容、wide-trait 不乱确认", () => {
  const main = { id: "m1", name: "摇滚VN", traits: ["主宰", "五杀乐队", "花式射手", "K/DA", "摇滚恶魔"] };
  const wide = { id: "ex", name: "花式射手 布隆", traits: ["主宰", "五杀乐队", "花式射手", "K/DA", "摇滚恶魔", "甲", "乙", "丙", "丁"] };
  const rows = [{ t: "主宰", n: 2 }, { t: "五杀乐队", n: 2 }, { t: "花式射手", n: 1 }, { t: "K/DA", n: 1 }, { t: "摇滚恶魔", n: 1 }];
  const r = C.confirmComp(rows, [wide, main]);
  assert.equal(r.name, "摇滚VN");                       // 精准阵容分数更高
  assert.ok(r.share >= 0.8 && r.cov >= 0.5);
  // 只有 wide 阵容且我的羁绊覆盖不到它一半 → 不确认
  assert.equal(C.confirmComp([{ t: "主宰", n: 2 }, { t: "护卫", n: 1 }, { t: "五杀乐队", n: 1 }, { t: "离子火花", n: 1 }, { t: "天才", n: 1 }],
    [{ id: "ex2", name: "非主流 伊芙琳", traits: ["主宰", "护卫", "五杀乐队", "离子火花", "梦魇", "刺客", "甲", "乙", "丙"] }]), null);
  // 总羁绊人数 < 4 → 不确认
  assert.equal(C.confirmComp([{ t: "主宰", n: 1 }, { t: "五杀乐队", n: 1 }], [main]), null);
  assert.equal(C.confirmComp([], [main]), null);
});
