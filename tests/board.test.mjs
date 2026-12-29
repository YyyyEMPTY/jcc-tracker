import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// 这两个是网页里的老脚本（直接挂在全局上），在 Node 里读进来测
const root = new URL("../web/", import.meta.url);
eval(fs.readFileSync(new URL("board.js", root), "utf8"));
eval(fs.readFileSync(new URL("units.js", root), "utf8"));
const { BoardReader, UnitNames } = globalThis;

// 一小撮名册：够测清楚反推的几种情况
// （金铲铲的羁绊栏会显示所有“有人”的羁绊，包括没激活的，所以名册里出现过的羁绊都要在栏里）
const roster = [
  { name: "甲", cost: 1, traits: ["乐手"] },
  { name: "乙", cost: 2, traits: ["乐手"] },
  { name: "丙", cost: 3, traits: ["鼓手"] },
  { name: "丁", cost: 4, traits: ["歌星"] },
];
const ctx = { roster, breaks: { 乐手: [2], 鼓手: [2], 歌星: [1] }, maxCost: {}, popular: {} };
const row = (trait, count) => ({ trait, count, min: count });

test("反推：人数分毫不差时给出确切阵容", () => {
  const r = BoardReader.infer({ rows: [row("乐手", 2), row("鼓手", 1)], size: 3 }, ctx);
  assert.ok(r, "应该推得出阵容");
  assert.equal(r.dev, 0);
  assert.deepEqual(r.names.sort(), ["丙", "乙", "甲"]);
});

test("反推：人数对不上时用兜底解，并标出差了几个", () => {
  // 歌星要 2 个，但名册里只有丁 1 个 → 严格解不存在，兜底层要给出差 1 的解
  const r = BoardReader.infer({ rows: [row("乐手", 2), row("歌星", 2)], size: 3 }, ctx);
  assert.ok(r, "应该还能兜底推出来");
  assert.ok(r.dev >= 1, "应该标出差的人数");
  assert.ok(r.names.includes("丁"), "名册里唯一的歌星应该在名单里");
});

test("反推：两个羁绊各差一个人时也能推出来（差值记进 dev）", () => {
  // 歌星只有丁、鼓手只有丙，面板却各要 2 个 → 两个羁绊各差 1
  const r = BoardReader.infer({ rows: [row("乐手", 2), row("歌星", 2), row("鼓手", 2)], size: 4 }, ctx);
  assert.ok(r, "两个羁绊各差 1 也应该推得出来");
  assert.equal(r.dev, 2);
  assert.ok(r.names.includes("丁") && r.names.includes("丙"));
});

test("反推：名册里没人能拥有的羁绊不参与计算（动态羁绊）", () => {
  // 明日新星 名册里没有棋子（萨勒芬妮升星才有），不该把整局都卡住
  const r = BoardReader.infer({ rows: [row("乐手", 2), row("歌星", 1), row("明日新星", 1)], size: 3 }, ctx);
  assert.ok(r, "动态羁绊不该让反推失败");
  assert.ok(r.names.includes("丁"), "歌星应该在名单里");
});

test("反推：行数太少或没有等级时返回 null", () => {
  assert.equal(BoardReader.infer({ rows: [row("乐手", 2)], size: 2 }, ctx), null);
  assert.equal(BoardReader.infer({ rows: [row("乐手", 2), row("鼓手", 1)], size: 0 }, ctx), null);
});

test("observe：名单含备战席时，人数对得上才算 full", () => {
  const units = [
    { x: 10, y: 300, star: 1, bench: false, e: [1, 0], s: {} },
    { x: 20, y: 600, star: 1, bench: true, e: [0, 1], s: {} },
  ];
  const st = UnitNames.create({}, ["甲", "乙"]);
  // 只算上场：1 个上场 vs 2 个名字 → 不 full
  const a = UnitNames.observe(st, { units, board: ["甲", "乙"], sure: ["甲", "乙"], own: [] });
  assert.equal(a.full, false);
  // 含备战席：2 个单位 vs 2 个名字 → full
  const b = UnitNames.observe(st, { units, board: ["甲", "乙"], sure: ["甲", "乙"], own: [], bench: true });
  assert.equal(b.full, true);
});
