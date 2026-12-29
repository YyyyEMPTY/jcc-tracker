/* 金铲铲记阵容 — 前端逻辑
 * 数据：/data/gamedata.json（赛季资料）、stats.json（当前补丁统计）、comps.json（阵容/站位）、strategy.json（通用运营规则）
 * 推荐：advisor.js（按手上的棋子和散件算，不要求先选阵容）+ heroes.json（每个棋子自己的装备数据）
 * 识别：截图 → POST /api/ocr → 文字框 → 解析阶段/等级/经验/金币/血量、海克斯名字、棋子和羁绊名字
 */
"use strict";
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const LS = {
  get: (k, d) => { try { const v = localStorage.getItem("jcc." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => localStorage.setItem("jcc." + k, JSON.stringify(v)),
};

const S = {
  game: null, stats: null, comps: [], strat: null, prev: null, status: null,
  itemStat: {}, hexStat: {}, prevHexStat: {}, prevItemStat: {}, itemByName: {}, hexByName: {},
  parts: LS.get("parts", {}), compId: LS.get("compId", ""), anchors: LS.get("anchors", {}),
  manualHexes: [], ocrHexes: [], iconHits: [], lastOcr: null,
  roster: [], rosterByName: {}, traitBreaks: {}, mine: {}, ocrTraitCounts: {},
  copies: LS.get("copies", null) ?? Object.fromEntries(Object.entries(LS.get("mine", {})).map(([n, st]) => [n, st >= 3 ? 9 : st === 2 ? 3 : 1])),
  ledgerLog: LS.get("ledgerLog", []), track: {}, lastImage: null, detectedHeroes: [], detectedTraits: [],
  live: null, busy: false, lastThumb: null,
  equipped: LS.get("equipped", {}), finished: LS.get("finished", {}),   // 已经上身的装备 / 手上还没上的成装
  emblemNow: {},                                              // 这一帧在棋子身上读到的转职纹章
  heroData: null, prevHeroData: null, adv: null,
  seenOnly: {}, shopNow: [], boardNow: null, boardVote: { key: "", t: 0 }, boardNote: "", noAuto: {}, partsTouched: 0, evid: {}, lineKey: null, lineState: "",
};

/* ---------------- 数据加载 ---------------- */
async function getJSON(url) { const r = await fetch(url, { cache: "no-store" }); if (!r.ok) throw new Error(url + " " + r.status); return r.json(); }
const safeName = (s) => String(s).replace(/[^0-9A-Za-z._-]+/g, "_");

async function loadData() {
  const [game, stats, comps, strat, compsExtra] = await Promise.all([
    getJSON("/data/gamedata.json"), getJSON("/data/stats.json"), getJSON("/data/comps.json"), getJSON("/data/strategy.json"),
    getJSON("/data/comps_extra.json").catch(() => ({ comps: [] })),   // 攻略站补充的阵容（只进“预估阵容”，不动原来的推荐数据）
  ]);
  Object.assign(S, { game, stats, comps: comps.comps, compsExtra: compsExtra.comps || [], earlyBoards: comps.early || [], strat });
  // 预估用的「清洗合并」阵容库：traits 集合 Jaccard>=0.6 的近似阵容并成一个代表（优先留 dataj 主库 33 套）。
  // 同一体系的不同攻略版本不再重复计票，覆盖率差距更有区分度；S.comps / S.compsExtra 原样保留给阵容页。
  S.compsMerged = (function mergeComps(base, extra) {
    const all = [...(base || []), ...(extra || [])];
    const sets = all.map((c) => new Set(c.traits || []));
    const jac = (A, B) => { let i = 0; for (const x of A) if (B.has(x)) i++; const u = A.size + B.size - i; return u ? i / u : 0; };
    const used = new Array(all.length).fill(false), out = [];
    for (let i = 0; i < all.length; i++) {
      if (used[i]) continue; used[i] = true;
      let rep = (base || []).includes(all[i]) ? all[i] : null;
      for (let j = i + 1; j < all.length; j++) {
        if (used[j] || jac(sets[i], sets[j]) < 0.6) continue;
        used[j] = true;
        if (!rep && (base || []).includes(all[j])) rep = all[j];
      }
      out.push(rep || all[i]);
    }
    return out;
  })(comps.comps, compsExtra.comps || []);
  S.itemByName = Object.fromEntries(game.items.map((i) => [i.name, i]));
  S.hexByName = Object.fromEntries(game.hexes.map((h) => [h.name, h]));
  S.itemStat = Object.fromEntries(stats.items.map((i) => [i.name, i]));
  S.hexStat = Object.fromEntries(stats.hexes.map((h) => [h.name, h]));
  // 上一个补丁（本地存档），用于热补丁对比和小样本混合
  const vs = stats.meta.versions || [];
  const idx = vs.findIndex((v) => v.gameVersion === stats.meta.version);
  S.prev = null; S.prevHexStat = {}; S.prevItemStat = {};
  const have = new Set(S.status?.history || []);
  for (const v of vs.slice(idx + 1)) {
    if (!have.has(safeName(v.gameVersion) + "_stats.json")) continue;
    try {
      const p = await getJSON("/data/history/" + safeName(v.gameVersion) + "_stats.json");
      S.prev = p;
      S.prevHexStat = Object.fromEntries(p.hexes.map((h) => [h.name, h]));
      S.prevItemStat = Object.fromEntries(p.items.map((i) => [i.name, i]));
      break;
    } catch { /* 没有存档就继续找更早的 */ }
  }
  const [champ, traitsFile] = await Promise.all([
    getJSON("/data/champions_s19.json").catch(() => null), getJSON("/data/traits_s19.json").catch(() => null),
  ]);
  buildRoster(champ, traitsFile);
  S.heroData = await getJSON("/data/heroes.json").catch(() => null);
  S.mechanics = await getJSON("/data/mechanics.json").catch(() => null);
  S.prevHeroData = null;
  if (S.heroData) for (const v of vs) {
    const f = safeName(v.gameVersion) + "_heroes.json";
    if (v.gameVersion === S.heroData.meta.version || !have.has(f)) continue;
    S.prevHeroData = await getJSON("/data/history/" + f).catch(() => null); break;
  }
  buildAdvisor();
  buildHexMatcher();
  renderRoster();
  $("#mechList").innerHTML = S.roster.map((h) => `<option value="${esc(h.name)}">`).join("");
  $("#itemList").innerHTML = game.items.filter((i) => i.type !== "基础装备").map((i) => `<option value="${esc(i.name)}">`).join("");
  $("#hexList").innerHTML = game.hexes.map((h) => `<option value="${esc(h.name)}">`).join("");
  renderBadge();
  renderParts();
  renderCompSelect();
  renderAll();
  showSamples();
}

async function refreshStatus() {
  try { S.status = await getJSON("/api/status"); } catch { S.status = null; }
  renderBadge();
  const st = S.status;
  $("#ovBox").classList.toggle("hidden", !st?.overlay); $("#btnPip").classList.toggle("hidden", !!st?.overlay);   // Windows 用透明小窗，别的系统用浏览器的置顶小窗
  $("#ocrStatus").textContent = st ? "识别引擎：" + st.engine : "本地服务未连接（请用 启动.bat 打开）";
  return st;
}

function renderBadge() {
  const m = S.stats?.meta; const st = S.status; const b = $("#dataBadge");
  if (!m) { b.textContent = "没有数据：点“更新数据”"; return; }
  const age = st?.ageHours;
  const ageTxt = age == null ? "" : age < 1 ? "，刚更新" : `，${age.toFixed(age < 10 ? 1 : 0)} 小时前更新`;
  b.textContent = `${m.season} · 补丁 ${m.version}（${(m.battleCount || 0).toLocaleString()} 局${ageTxt}）`;
  const stale = age != null && age > (S.strat?.staleHours || 6);
  b.className = "badge " + (stale ? "stale" : "fresh");
  const banner = $("#banner"); const msgs = [];
  if (st?.updating) msgs.push("正在更新数据：" + (st.log?.slice(-1)[0] || "") );
  if (st?.lastError) msgs.push(st.lastError);
  if (st?.onlineVersion && st.onlineVersion !== m.version) msgs.push(`线上已有新补丁 ${st.onlineVersion}，正在/需要更新`);
  if ((m.battleCount || 0) < S.strat?.smallSampleBattles) msgs.push(`新补丁样本还少（${m.battleCount} 局），推荐里混合了上一补丁的数据，过几小时再更新会更准`);
  const odd = [...(S.mech?.stale || []), ...(S.mech?.missing || [])];
  if (odd.length) msgs.push(`这个补丁改了技能说明，${odd.slice(0, 5).join("、")}${odd.length > 5 ? ` 等 ${odd.length} 个` : ""}的装备计算要重新核对，先别太当真`);
  if (stale && !st?.updating) msgs.push("数据超过 6 小时没更新，建议点“更新数据”");
  banner.textContent = msgs.join("；");
  banner.classList.toggle("hidden", !msgs.length);
}

$("#btnUpdate").onclick = async () => {
  try { await fetch("/api/update", { method: "POST" }); } catch { alert("本地服务未连接"); return; }
  $("#btnUpdate").disabled = true;
  const wasVersion = S.stats?.meta?.fetchedAt;
  const poll = setInterval(async () => {
    const st = await refreshStatus();
    if (st && !st.updating) {
      clearInterval(poll); $("#btnUpdate").disabled = false;
      if (st.meta?.fetchedAt !== wasVersion) await loadData();
    }
  }, 2000);
};

/* ---------------- 统计打分（热补丁自适应） ---------------- */
// 平均名次越低越好。样本少时向 4.5 收缩；当前补丁样本不足时与上一补丁按样本量混合。
function adjAvg(cur, prev, k) {
  k = k ?? S.strat?.shrinkSamples ?? 300;
  let n = cur?.sample || 0, sum = (cur?.avg || 0) * n;
  const small = (S.stats?.meta?.battleCount || 0) < (S.strat?.smallSampleBattles || 10000);
  if (small && prev?.sample) { const w = 0.5; n += prev.sample * w; sum += prev.avg * prev.sample * w; }
  return (sum + 4.5 * k) / (n + k);
}
function stageKey(stage) {
  const m = /^(\d)-(\d)$/.exec(stage || ""); if (!m) return null;
  const s = +m[1]; return s <= 2 ? "2-1" : s === 3 ? "3-2" : "4-2";
}
function hexScore(name, stage) {
  const cur = S.hexStat[name], prev = S.prevHexStat[name];
  const key = stageKey(stage);
  const pick = (x) => (key && x?.rounds?.[key]?.sample ? { ...x.rounds[key] } : x);
  return { adj: adjAvg(pick(cur), pick(prev)), cur: pick(cur), byStage: !!(key && cur?.rounds?.[key]) };
}
/* 几个海克斯排先后：这一阶段的平均名次，本阵容常拿的略加分 */
function rankHexes(names, stage, comp) {
  const mine = new Set((comp?.hexes || []).map((h) => h.name));
  return [...new Set(names)].map((n) => { const sc = hexScore(n, stage), inComp = mine.has(n); return { n, ...sc, inComp, adj2: sc.adj - (inComp ? 0.1 : 0) }; }).sort((a, b) => a.adj2 - b.adj2);
}
function itemScore(name) { return adjAvg(S.itemStat[name], S.prevItemStat[name], 200); }

/* ---------------- OCR 文字解析 ---------------- */
const norm = (s) => String(s || "").replace(/[\s·・,，.。:：!！'"“”‘’()（）【】\[\]]/g, "")
  .replace(/[Ⅰ]/g, "I").replace(/[Ⅱ]/g, "II").replace(/[Ⅲ]/g, "III").replace(/＋/g, "+").toUpperCase();
let HEX_KEYS = [], OTHER_NAMES = new Set();
function buildHexMatcher() {
  const hexSet = new Set(S.game.hexes.map((h) => norm(h.name)));
  OTHER_NAMES = new Set([...S.game.heroes, ...S.game.traits, ...S.game.items].map((x) => norm(x.name)).filter((n) => !hexSet.has(n)));
  HEX_KEYS = S.game.hexes.map((h) => ({ name: h.name, key: norm(h.name) })).filter((h) => h.key.length >= 2)
    .sort((a, b) => b.key.length - a.key.length);
}
function lev(a, b) {
  const m = a.length, n = b.length; if (!m) return n; if (!n) return m;
  let p = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) { const c = [i]; for (let j = 1; j <= n; j++) c[j] = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); p = c; }
  return p[n];
}
function matchHex(text) {
  const t = norm(text); if (t.length < 2) return null;
  for (const h of HEX_KEYS) if (t === h.key) return h.name;
  if (t.length > 16) return null; // 长句是描述，不是名字
  for (const h of HEX_KEYS) if (h.key.length >= 3 && t.includes(h.key) && t.length - h.key.length <= 3) return h.name;
  if (t.length >= 4) {
    let best = null, bestR = 0;
    for (const h of HEX_KEYS) {
      if (Math.abs(h.key.length - t.length) > 2) continue;
      const r = 1 - lev(t, h.key) / Math.max(t.length, h.key.length);
      if (r > bestR) { bestR = r; best = h.name; }
    }
    if (bestR >= 0.75) return best;
  }
  return null;
}

const FIELD_RE = {
  stage: /^(?:阶段)?([1-7])\s*[-－—–~]\s*([1-7])$/,
  level: /^(?:Lv\.?|LV\.?|等级)?\s*(\d{1,2})\s*级?$/,
  xp: /^(\d{1,3})\s*[\/／]\s*(\d{1,3})$/,
  int: /^(\d{1,3})$/,
};
function center(b) { return { x: b.x + b.w / 2, y: b.y + b.h / 2 }; }
function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

function parseOcr(res) {
  const boxes = res.boxes.map(({ used, ...b }) => ({ ...b, n: norm(b.t) }));
  const out = { panel: res.panel, goldBox: res.goldBox, hpBox: res.hpBox, streak: res.streak, fast: !!res.fast, pcOther: !!res.pcOther };
  // 羁绊栏：只认最左边那一列（商店卡片上也印着羁绊名，不能算）。优先用服务端放大后再读一次的结果
  const asp = res.width && res.height ? res.height / res.width : 0.5625;
  let rows = res.panel?.length ? BoardReader.readPanel(res.panel, S.traitBreaks, asp) : [];
  if (!rows.length) rows = BoardReader.readPanel(res.boxes.filter((b) => b.x < 0.25 && b.y < 0.85), S.traitBreaks, asp);
  out.rows = rows;
  out.traitCounts = Object.fromEntries(rows.map((r) => [r.trait, r.count ?? r.min]));
  out.traits = rows.map((r) => r.trait);
  if (rows.length) {
    const L = Math.min(...rows.map((r) => r.box.x)), h = rows[0].box.h;
    const z = { x0: L - h * asp * 3.5, x1: Math.max(...rows.map((r) => r.box.x + r.box.w)) + 0.01, y0: Math.min(...rows.map((r) => r.box.y)) - h, y1: Math.max(...rows.map((r) => r.box.y)) + h * 3 };
    for (const b of boxes) if (b.x >= z.x0 && b.x + b.w <= z.x1 && b.y >= z.y0 && b.y <= z.y1) b.used = "羁绊栏";
  }
  // 阶段：靠上方的 “3-2”
  const st = boxes.filter((b) => !b.used && FIELD_RE.stage.test(b.n.replace(/^[^\d]+/, ""))).sort((a, b) => a.y - b.y)[0];
  if (st) { const m = FIELD_RE.stage.exec(st.n.replace(/^[^\d]+/, "")); out.stage = `${m[1]}-${m[2]}`; st.used = "阶段"; }
  // 经验 “4/20”（分母≥2，分子<分母；排除血量/羁绊计数常见的 x/2、x/3…优先取校准点附近）
  const xpC = boxes.filter((b) => { const m = !b.used && FIELD_RE.xp.exec(b.n); return m && +m[2] >= 2 && +m[1] < +m[2] && +m[2] <= 200; });
  const xpB = nearest(xpC, S.anchors.xp) || xpC.sort((a, b) => (+FIELD_RE.xp.exec(b.n)[2]) - (+FIELD_RE.xp.exec(a.n)[2]))[0];
  if (xpB) { const m = FIELD_RE.xp.exec(xpB.n); out.xp = +m[1]; out.xpNeed = +m[2]; xpB.used = "经验"; }
  // 等级 “6级” / “Lv.6”
  const lvC = boxes.filter((b) => /级|LV/.test(b.n) && FIELD_RE.level.test(b.n) && +FIELD_RE.level.exec(b.n)[1] <= 11 && +FIELD_RE.level.exec(b.n)[1] >= 1);
  const lvB = nearest(lvC, S.anchors.level) || (xpB ? nearest(lvC, center(xpB)) : lvC[0]);
  if (lvB) { out.level = +FIELD_RE.level.exec(lvB.n)[1]; lvB.used = "等级"; }
  // 商店：画面最下面一排卡片上的棋子名（同一张牌可能有两三张）
  const shop = [];
  for (const b of boxes) {
    if (b.used || b.y < 0.7 || (b.n.length < 2 && !b.shop) || b.n.length > 10) continue;   // 一个字的名字（烬、蔚）只信固定格子里读到的
    const h = S.roster.find((r) => r.key === b.n || norm(r.name) === b.n)
      || (b.y > 0.85 && b.n.length >= 4 ? S.roster.find((r) => r.key.length === b.n.length && lev(r.key, b.n) === 1) : null);   // 长名字允许错一个字
    if (h) { shop.push({ name: h.name, x: b.x + b.w / 2, y: b.y + b.h / 2 }); b.used = "商店"; if (b.duet) addDuet(h); }
  }
  out.shop = shop.sort((a, b) => a.x - b.x); out.heroes = [...new Set(shop.map((x) => x.name))];
  // 金币：服务端放大读到的最准；否则按校准点，再不行取商店上沿正中附近的数字
  const ints = boxes.filter((b) => !b.used && FIELD_RE.int.test(b.n));
  const goldB = nearest(ints, S.anchors.gold, 0.06) || (!S.anchors.gold && (nearest(ints.filter((b) => b.x > 0.5395), { x: 0.552, y: 0.823 }, 0.02) || nearest(ints, { x: 0.51, y: 0.785 }, 0.06)));
  if (res.goldBox) {
    out.gold = +res.goldBox.t; out.goldGuess = false;
    const g = nearest(boxes.filter((b) => !b.used), center(res.goldBox), 0.02); if (g) g.used = "金币"; else boxes.push({ ...res.goldBox, n: res.goldBox.t, used: "金币" });
  } else if (goldB) { out.gold = +goldB.n; goldB.used = "金币"; out.goldGuess = !S.anchors.gold; }
  // 血量：右边一列玩家里，自己的数字字号明显更大（名次变了位置也会变，所以先看字号，再看校准点）
  const hpCol = ints.filter((b) => !b.used && b.x > 0.8 && b.y > 0.04 && b.y < 0.75 && +b.n <= 100).sort((a, b) => b.h - a.h);
  const mineHp = hpCol.length >= 3 && hpCol[0].h > 1.12 * hpCol[1].h ? hpCol[0] : null;
  const pcHp = res.hpBox && ints.find((b) => Math.abs(b.x - res.hpBox.x) < 0.005 && Math.abs(b.y - res.hpBox.y) < 0.005);   // 电脑版：按黄圈和没有名字认出自己
  const hpB = pcHp || mineHp || nearest(ints.filter((b) => !b.used), S.anchors.hp, 0.05);
  if (hpB && +hpB.n <= 100) { out.hp = +hpB.n; hpB.used = "血量"; }
  // 海克斯名字
  const hexHits = [];
  for (const b of boxes) {
    if (b.used || OTHER_NAMES.has(b.n)) continue; // 和棋子/羁绊/装备同名的文字不当成海克斯
    const h = matchHex(b.t);
    if (h && !hexHits.some((x) => x.name === h)) hexHits.push({ name: h, b });
  }
  // 选海克斯界面会同时出现 2~3 个名字；只有 1 个多半是误识别
  out.hexes = hexHits.length >= 2 ? hexHits.map((x) => x.name) : [];
  if (res.pick) { out.hexes = res.pick.filter(Boolean); out.pick = res.pick; out.rolls = res.rolls || []; }   // 电脑版：服务端确认是选海克斯，按三张牌的位置读的（没读出来的是 null）
  if (out.hexes.length) hexHits.forEach((x) => (x.b.used = "海克斯"));
  out.boxes = boxes; out.width = res.width; out.height = res.height;
  return out;
}
/* “合奏”每局随机给一组棋子：从商店牌面上看到谁有，就给谁加上，换新的一局时清掉 */
function addDuet(h) { if (!h.traits.includes(BoardReader.VARY)) { h.traits.push(BoardReader.VARY); h.duet = true; S.advKey = null; } }
function clearDuet() { for (const h of S.roster || []) if (h.duet) { h.traits = h.traits.filter((t) => t !== BoardReader.VARY); h.duet = false; } S.advKey = null; }
function nearest(list, anchor, maxD = 0.08) {
  if (!anchor || !list.length) return null;
  let best = null, bd = 1e9;
  for (const b of list) { const d = dist(center(b), anchor); if (d < bd) { bd = d; best = b; } }
  return bd <= maxD ? best : null;
}

/* 开了新的一局吗：是的话上一局的棋子、装备要清掉。网页刷新过、工具重启过，页面上没有阶段，就和上次存下来的阶段比 */
function isNewGame(stage) {
  const no = (s) => { const [a, b] = String(s).split("-"); return +a * 10 + +b; }, old = LS.get("gameAt", null);
  if (S.stageSeen) return no(stage) < 20 && no(S.stageSeen) >= 20;                     // 连着看的时候，只认“又回到第 1 阶段”，免得一次读错就清空
  return !old || no(stage) < no(old.stage) || Date.now() - old.t > 45 * 60000;
}
function applyParsed(p) {
  const set = JCC_WORKER ? (() => {}) : (id, v) => { if (v != null && v !== "") $(id).value = v; };   // 工作页（无头）不写 DOM
  if (p.pcOther) p = { ...p, level: null, xp: null, xpNeed: null, gold: null, hp: null, streak: null, shop: S.shopNow.map((name) => ({ name })), traits: [], heroes: [] };   // 选秀、看别人棋盘：等级、金币都可能是别人的
  if (S.live && p.stage) {
    const fresh = isNewGame(p.stage);
    if (fresh && steady("newgame", "new", "", 600)) newGame(); else if (fresh) p = { ...p, stage: null }; else if (S.waits) delete S.waits.newgame;
    if (p.stage) { if (S.stageSeen !== p.stage) LS.set("gameAt", { stage: p.stage, t: Date.now() }); S.stageSeen = p.stage; }   // 只在阶段变化时写 localStorage
  }
  set("#fStage", p.stage); set("#fLevel", p.level); set("#fXp", p.xp); set("#fXpNeed", p.xpNeed);
  set("#fGold", p.gold); set("#fHp", p.hp);
  if (p.hexes.length) { S.ocrHexes = p.hexes; S.manualHexes = []; }
  S.detectedHeroes = p.heroes; S.detectedTraits = p.traits; S.shopNow = p.shop.map((x) => x.name);
  if (!JCC_WORKER && p.streak != null) { const a = Math.abs(p.streak); $("#fStreak").value = a < 2 ? "0" : String(Math.sign(p.streak) * (a >= 5 ? 5 : a >= 3 ? 3 : 2)); }
  if (p.traits.length) S.ocrTraitCounts = p.traitCounts;   // 这一帧没看到羁绊栏就保留上一次的
  const bits = [];
  if (p.stage) bits.push("阶段 " + p.stage);
  if (p.level) bits.push("等级 " + p.level);
  if (p.xpNeed) bits.push(`经验 ${p.xp}/${p.xpNeed}`);
  if (p.gold != null) bits.push(`金币 ${p.gold}${p.goldGuess ? "（推测，点画面上的金币数字可校准）" : ""}`);
  if (p.hp != null) bits.push("血量 " + p.hp);
  if (p.hexes.length) bits.push("海克斯：" + p.hexes.join("、"));
  if (p.traits.length) bits.push("羁绊栏：" + p.traits.map((t) => `${t} ${p.traitCounts[t]}`).join("、"));
  if (p.shop.length) bits.push("商店：" + p.shop.map((x) => x.name).join("、"));
  if (!JCC_WORKER) $("#detected").textContent = bits.length ? "识别到 → " + bits.join("；") : "这张图没识别到可用信息（可以手动填写）。";
}

/* ---------------- 截图 / 实时画面 ---------------- */
const canvas = $("#preview"), ctx = canvas.getContext("2d");
const MAX_W = 1600, MAX_H = 900;
/* 带鱼屏：和服务端 pc_layout.flat 一样，拼成普通的 1600×900，网页上画的框、小窗、棋子小图就都对得上。inset = 界面离屏幕边多远 */
const LEFT_END = 300, RIGHT_START = 1400;
function flatten(img, inset) {
  const side = img.width - MAX_W; if (inset == null || side < 20 || img.height !== MAX_H) return img;
  const c = document.createElement("canvas"); c.width = MAX_W; c.height = MAX_H; const g = c.getContext("2d"), put = (from, x0, x1) => g.drawImage(img, from, 0, x1 - x0, MAX_H, x0, 0, x1 - x0, MAX_H);
  if (inset > 0) put(Math.floor(side / 2), 0, MAX_W);
  else { put(0, 0, LEFT_END); put(Math.floor(side / 2) + LEFT_END, LEFT_END, RIGHT_START); put(side + RIGHT_START, RIGHT_START, MAX_W); }
  return c;
}

/* 全屏放 16:9 的画面时，上下或左右可能有黑边：只有切掉黑边后正好是 16:9 才切 */
function trimBars(src, w, h) {
  const full = { x: 0, y: 0, w, h }, wide = w / h > 16 / 9;
  if (Math.abs(w / h - 16 / 9) < 0.03) return full;
  const n = wide ? w : h, c = document.createElement("canvas"); c.width = wide ? n : 64; c.height = wide ? 64 : n;
  const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(src, 0, 0, c.width, c.height);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  const dark = (i) => { for (let k = 0; k < 64; k++) { const o = 4 * (wide ? k * n + i : i * 64 + k); if (d[o] + d[o + 1] + d[o + 2] > 60) return false; } return true; };
  let a = 0, b = n; while (a < n / 2 && dark(a)) a++; while (b > n / 2 && dark(b - 1)) b--;
  const r = wide ? { x: a, y: 0, w: b - a, h } : { x: 0, y: a, w, h: b - a };
  return Math.abs(r.w / r.h - 16 / 9) < 0.03 ? r : full;
}
/* 战斗/转场门闸：自己棋盘上出现上半场单位（y<=235）就进入“战斗中”，
   战斗帧里单位会飞、技能特效会挡字，OCR 出来的羁绊/名字/星级都不稳，这一帧不采信（冻结上一帧的状态）。
   直到重新看到全部单位都在自己半场（准备阶段）或超过 25 秒才退出；看别人棋盘时不拦（走侦察流程）。 */
function combatGate(res, p) {
  if (!p.fast || p.pcOther) { S.combat = false; S.combatAt = 0; return false; }
  const us = (res.units || []).filter((u) => u && u.y != null);
  if (us.length && us.some((u) => u.y <= 235)) { S.combat = true; S.combatAt = Date.now(); return true; }
  if (!S.combat) return false;
  if (us.length && us.every((u) => u.y > 235)) { S.combat = false; S.combatAt = 0; return false; }   // 回到准备阶段
  if (Date.now() - (S.combatAt || 0) > 25000) { S.combat = false; S.combatAt = 0; return false; }
  return true;
}
async function handleImageSource(src, w, h) {
  const box = trimBars(src, w, h); ({ w, h } = box);
  const scale = Math.min(1, Math.max(MAX_W / w, MAX_H / h));          // 带鱼屏按高度缩，不然字太小
  const off = document.createElement("canvas");
  off.width = Math.round(w * scale); off.height = Math.round(h * scale);
  off.getContext("2d").drawImage(src, box.x, box.y, w, h, 0, 0, off.width, off.height);
  if (src === video) hidePip(off, box);
  S.lastImage = flatten(off, S.lastInset);
  const live = S.live, units = false;      // 只做「羁绊 → 阵容推荐」：不再请求棋子星级/装备/外观识别（units 那步最慢）
  if (!live) drawPreview();
  // 不用 toBlob：网页被游戏挡住时浏览器会把它拖慢到 1 秒
  const raw = atob(off.toDataURL("image/jpeg", 0.9).split(",")[1]), bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const blob = new Blob([bytes], { type: "image/jpeg" });
  if (!live) $("#ocrStatus").textContent = "识别中…";
  try {
    const r = await fetch("/api/ocr?icons=1" + (window.JCC_TRACKER ? "&scout=1&noitems=1" : "") + (units ? "&units=1" : "") + (S.live?.at != null ? "&noitems=1" : "") + ($("#collect").checked && S.live ? `&collect=${S.live.id}&t=${(S.live.at ?? performance.now() / 1000).toFixed(1)}` : "") + ($("#keepFrames").checked && S.live?.stream ? `&keep=${S.live.id}` : "") + (S.anchors.gold ? `&gold=${S.anchors.gold.x.toFixed(4)},${S.anchors.gold.y.toFixed(4)}` : ""), { method: "POST", body: blob, headers: { "Content-Type": "image/jpeg" } });
    const res = await r.json();
    await processOcrResult(res, off);
  } catch (e) {
    try { $("#ocrStatus").textContent = "识别失败：" + e.message; } catch (e2) {}
  }
}
/* OCR 结果的处理（实时上传 与 工作页 native 直通 共用）。off = 本地画布（native 直通时为 null，不碰预览图） */
async function processOcrResult(res, off) {
  const t0 = Date.now(), live = S.live;
  try {
    if (res.error) throw new Error(res.error);
    if (live && res.units) live.unitsAt = Date.now();
    if (res.inset !== S.lastInset) { S.lastInset = res.inset; if (off) S.lastImage = flatten(off, res.inset); }
    const p = parseOcr(res);
    p.frame = res.frame; p.rowGap = !!res.rowGap;
    // 战斗中/转场：这一帧不采信（不更新棋盘/羁绊/账本/对手/装备，冻结上一帧的结果）
    if (combatGate(res, p)) {
      if (live) S.live.combatSkipped = (S.live.combatSkipped || 0) + 1;
      if (!JCC_WORKER) $("#ocrStatus").textContent = "战斗/转场中… 本帧不采信（保留上一份识别结果）";
      // 只冻结“识别类”的东西（棋盘/羁绊/装备/侦察/阵亡）；金币+商店的自动记账照常跑，
      // 否则战斗中买/卖/刷新的牌不进账本，记牌器的“已有/剩余上限”就会错
      try { trackFrame(p); } catch (e) { /* 记账不能影响主流程 */ }
      // 战斗帧也要让 HUD 知道“还在对局中”：sendOverlay 看 S.lastOcr 的 fast/pcOther 来判 match，
      // 如果不赋上，F5 后正好在战斗时重连会一直被认为“没看到对局画面” → HUD 不显示
      S.lastOcr = p;
      // 玩家行/清台计时/调试/HUD 不依赖棋盘反推，战斗帧也照常跑：玩家列表在战斗中会按血量重排，必须跟着更新 i
      try { if (window.JccTracker && window.JccTracker.onFrame) window.JccTracker.onFrame(res, p); } catch (e) {}
      // 冻结帧也要继续喂 HUD 上一份结果：否则 overlay 5 秒没消息会自己收起，战斗中 HUD 就没了
      try { if (window.JccTracker && window.JccTracker.sendOverlay) window.JccTracker.sendOverlay(); } catch (e) {}
      return;
    }
    if (res.units?.length) S.emblemNow = emblemCountsFrom(res.units);   // 单位身上的转职纹章：会额外多一个羁绊（实时模式不是每帧都识别棋子，别清空）
    if (res.pcOther) { p.pics = {}; S.lastPics = {}; } else {
      p.pics = S.lastPics = glanceUnits(res) || {};
      // 外观模型的高分也参与反推消歧义（只在准备阶段：所有单位都在自己半场 y>235）。
      // 取每单位 s 的最高分（>=0.5 且领先第二名 >=0.08），填进 pics：infer 会给这些棋子更低代价、并惩罚“认出来却不在解里”。
      const us0 = res.units || [];
      if (us0.length && us0.every((u) => u.y > 235)) {
        for (const u of us0) {
          if (u.bench || !u.s) continue;
          const t = Object.entries(u.s).sort((x, y) => y[1] - x[1]);
          if (t.length && t[0][1] >= 0.5 && (t.length < 2 || t[0][1] - t[1][1] >= 0.08)) p.pics[t[0][0]] = Math.max(p.pics[t[0][0]] || 0, t[0][1]);
        }
      }
    }
    S.lastOcr = p;
    S.quiet = true;                                // 下面几步各自改完都会要求重画，攒到最后画一次
    applyParsed(p);
    S.bought = null;
    if (window.JCC_TRACKER) {
      /* 记阵容模式：只保留羁绊/来牌/商店(applyParsed 里已更新)；棋盘反推/读棋子/账本(trackFrame) 全部跳过 */
    } else {
      inferBoard(p); trackFrame(p); fillBoard(p);   // 先认场上是谁，再判断买卖，最后把漏记的补上
      if (!p.pcOther) readUnits(res);                // 再看画面上每个棋子几星、带什么（看别人棋盘时不能改自己的账本）
    }
    if (window.JccTracker && window.JccTracker.onFrame) window.JccTracker.onFrame(res, p);
    if (p.frame) collectFrame(p);
    S.iconHits = res.items || [];
    // 选秀回合（x-4）画面里的散件是别人的，不自动采用
    if ((S.iconHits.length || res.fast) && $("#autoParts").checked && (res.fast || !isCarousel()) && Date.now() - S.partsTouched > 60000) { steadyParts(); steadyHeld(res.held); }   // 刚手动改过就先不覆盖
    if (res.web && S.webVer && res.web !== S.webVer) S.newVer = true;
        if (!JCC_WORKER) {
    $("#ocrStatus").textContent = (S.newVer ? "⚠ 工具有新版：请刷新网页再重新连接 · " : "") + `识别引擎：${res.engine} · ${res.boxes.length} 段文字 · ${res.ms} ms` +
      (res.iconMs != null ? ` · 散件 ${S.iconHits.length} 个 ${res.iconMs} ms` : "") + (res.kept ? ` · 已存整屏画面 ${res.kept} 张` : "");
    }
    S.quiet = false;
    if (live) (live.times = (live.times || []).slice(-40)).push({ at: Date.now(), ms: Date.now() - t0 });
    if (S.live && !S.pip && !res.keptName) renderLive(); else renderAll();
    if (res.keptName) fetch("/api/keepstate", { method: "POST", body: JSON.stringify({ session: S.live?.id, name: res.keptName, state: { s: readState(), web: S.webVer, interval: $("#interval").value, pip: !!S.pip,
      todo: $("#nowOut .todo")?.textContent, board: S.boardNow?.names, sure: S.boardNow?.sure, copies: S.copies, seenOnly: Object.keys(S.seenOnly), parts: S.parts, finished: S.finished, equipped: S.equipped, log: S.ledgerLog.slice(0, 5).map((x) => x.text.replace(/<[^>]+>/g, "")) } }) }).catch(() => {});   // 校准用，正式版去掉
  } catch (e) {
    $("#ocrStatus").textContent = "识别失败：" + e.message;
  } finally { S.quiet = false; }
}

function drawPreview() {
  const img = S.lastImage; if (!img) return;
  canvas.width = img.width; canvas.height = img.height;
  canvas.style.display = "block"; $("#dropHint").style.display = "none";
  ctx.drawImage(img, 0, 0);
  if (!$("#showBoxes").checked || !S.lastOcr) return;
  ctx.lineWidth = Math.max(2, img.width / 500);
  ctx.font = `${Math.max(12, img.width / 70)}px sans-serif`;
  ctx.strokeStyle = "#5cc98a"; ctx.fillStyle = "#5cc98a";
  for (const it of S.iconHits) {
    const x = it.x * img.width, y = it.y * img.height, w = it.w * img.width, h = it.h * img.height;
    ctx.strokeRect(x, y, w, h); ctx.fillText(it.name, x + w + 4, y + h / 2 + Math.max(5, img.width / 200));
  }
  for (const b of S.lastOcr.boxes) {
    const x = b.x * img.width, y = b.y * img.height, w = b.w * img.width, h = b.h * img.height;
    ctx.strokeStyle = b.used ? "#e8b84a" : "rgba(106,168,255,.55)";
    ctx.strokeRect(x, y, w, h);
    if (b.used) { ctx.fillStyle = "#e8b84a"; ctx.fillText(b.used, x, Math.max(12, y - 3)); }
  }
}
$("#showBoxes").onchange = drawPreview;

// 点识别框 → 校准字段位置
canvas.addEventListener("click", (ev) => {
  if (!S.lastOcr) return;
  const r = canvas.getBoundingClientRect();
  const pt = { x: (ev.clientX - r.left) / r.width, y: (ev.clientY - r.top) / r.height };
  const hit = S.lastOcr.boxes.filter((b) => pt.x >= b.x && pt.x <= b.x + b.w && pt.y >= b.y && pt.y <= b.y + b.h)[0];
  const menu = $("#calibMenu");
  if (!hit) { menu.classList.add("hidden"); return; }
  const c = center(hit);
  menu.innerHTML = `“${esc(hit.t)}” 是：` +
    [["gold", "金币"], ["hp", "我的血量"], ["level", "等级"], ["xp", "经验"]].map(([k, n]) => `<button data-k="${k}">${n}</button>`).join("") +
    `<button data-k="">取消</button> <span class="muted">（记住位置，以后自动按这里读）</span>`;
  menu.classList.remove("hidden");
  menu.onclick = (e) => {
    const k = e.target.dataset?.k; if (k === undefined) return;
    if (k) { S.anchors[k] = c; LS.set("anchors", S.anchors); }
    menu.classList.add("hidden");
    if (S.lastOcr) { const p = parseOcr({ ...S.lastOcr, goldBox: k === "gold" ? null : S.lastOcr.goldBox }); S.lastOcr = p; applyParsed(p); drawPreview(); renderAll(); }
  };
});

function loadBlob(blob) {
  const img = new Image();
  img.onload = () => { handleImageSource(img, img.naturalWidth, img.naturalHeight); URL.revokeObjectURL(img.src); };
  img.src = URL.createObjectURL(blob);
}
$("#fileInput").onchange = (e) => { const f = e.target.files[0]; if (f) loadBlob(f); e.target.value = ""; };
document.addEventListener("paste", (e) => {
  const it = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith("image/"));
  if (it) { e.preventDefault(); loadBlob(it.getAsFile()); }
});
const drop = $("#drop");
drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => {
  e.preventDefault(); drop.classList.remove("over");
  const f = [...e.dataTransfer.files].find((f) => f.type.startsWith("image/")); if (f) loadBlob(f);
});

// 实时：浏览器共享游戏窗口，定时取一帧识别（画面没变化就跳过）
const video = $("#video");
/* 网页被全屏游戏挡住时，浏览器会把定时器拖慢；放到后台线程里计时就不会 */
const sleeper = new Worker(URL.createObjectURL(new Blob(["onmessage = (e) => setTimeout(() => postMessage(e.data.id), e.data.ms)"]))), naps = new Map();
sleeper.onmessage = (e) => { const f = naps.get(e.data); naps.delete(e.data); f?.(); };
let napId = 0;
const nap = (f, ms) => { naps.set(++napId, f); sleeper.postMessage({ id: napId, ms }); return napId; };
$("#interval").value = LS.get("interval", "0.1"); if (!$("#interval").value) $("#interval").value = "0.1";      // 以前存的 0.3 也当“尽快”
$("#interval").onchange = (e) => LS.set("interval", e.target.value);
/* 原生采集（服务端直接抓游戏窗口画面）：不用浏览器共享窗口，打完一把/窗口重建也不会断；页面打开就自动接上 */
let nativeSeq = 0, nativeMiss = 0, nativeGen = 0, nativeWatch = null;
const JCC_WORKER = /[?&]worker=1/.test(location.search);   // 服务端起的无头工作页：专门跑识别 → HUD
const PASSIVE_ONLY = /[?&]passive=1/.test(location.search);   // 只读展示页（副屏/手动打开）：即使工作页没起来也不自己抓帧+OCR
async function nativeTick() {
  const me = S.live;
  if (!me || !me.native) return;
  const myGen = me.gen;
  me.beat = Date.now();                        // 心跳：看门狗靠它判断循环是否卡住
  let wait = 50;
  try {
    if (JCC_WORKER) {
      // 工作页直通：服务端直接用它抓的帧（已涂黑、1600x900）跑 OCR，只回 JSON —— 不下载图片、不画 canvas、不重编码上传
      const r = await fetch("/api/ocr?icons=1&scout=1&noitems=1&native=1&after=" + nativeSeq, { method: "POST" });
      const res = await r.json();
      if (res.nativeIdle) { wait = 250; nativeMiss = 0; }   // 没新帧/游戏不在前台：250ms 再看一次（90ms 太密，造成大量 TIME_WAIT）
      else {
        if (res.error) throw new Error(res.error);
        nativeSeq = +res.nativeSeq || nativeSeq; nativeMiss = 0;
        if (S.live === me && me.native && me.gen === myGen) await processOcrResult(res, null);
        wait = 600;   // 每次处理完歇 ~600ms 再看下一帧（之前 50ms 追帧，服务端抓帧+OCR 跑满 1 个多核 → 越来越卡；约 1.5 次/秒够记羁绊/推荐用）
      }
      if (S.live === me && me.native && me.gen === myGen) { me.beat = Date.now(); me.timer = nap(nativeTick, wait); }
      return;
    }
    const r = await fetch("/api/nativeframe?after=" + nativeSeq, { cache: "no-store" });
    if (r.status !== 200) { wait = 180; if (++nativeMiss > 25) { nativeSeq = 0; nativeMiss = 0; } }   // 连续没帧：把 after 归零重新同步（服务重启后序号可能比本地记的小）
    else nativeMiss = 0;
    if (r.status === 200) {
      nativeSeq = +r.headers.get("X-Frame-Seq") || nativeSeq;
      const blob = await r.blob(), url = URL.createObjectURL(blob), img = new Image();
      await new Promise((ok, bad) => { img.onload = ok; img.onerror = bad; img.src = url; });
      if (S.live === me && me.native && me.gen === myGen) await handleImageSource(img, img.naturalWidth, img.naturalHeight);
      URL.revokeObjectURL(url);
    }
  } catch (e) { /* 瞬时错误忽略，下一拍再试 */ }
  if (S.live === me && me.native && me.gen === myGen) { me.beat = Date.now(); me.timer = nap(nativeTick, wait); }   // Worker 定时器：页面被游戏挡住时不被降频到 1 秒
}
function startNativeLive() {
  if (S.live) return;
  S.live = { stream: null, timer: null, id: newSession(), native: true, gen: ++nativeGen, beat: Date.now() };
  try { $("#btnLive").classList.add("hidden"); $("#btnStop").classList.remove("hidden"); } catch (e) {}
  nativeSeq = 0;
  nativeTick();
  if (!nativeWatch) nativeWatch = setInterval(() => {   // 看门狗：页面被浏览器冻住/请求挂起导致循环丢了，6 秒没心跳就重启循环（旧循环代次变了会自动退出）
    const me = S.live;
    if (me && me.native && Date.now() - (me.beat || 0) > 6000) { me.gen = ++nativeGen; nativeTick(); }
  }, 2500);
}
/* 被动展示（用户网页）：识别在服务端工作页里跑，本页只读 /api/state 展示 + 勾选常用阵容同步上去 */
function startPassiveView() {
  if (!S.live) S.live = { passive: true, stream: null, timer: null, id: 0 };   // 让页面状态显示“已连接”，但不自己抓帧
  let lastT = 0;
  setInterval(async () => {
    try {
      const j = await fetch("/api/state", { cache: "no-store" }).then((r) => r.json());
      if (!j || !j.data || j.t === lastT || Date.now() - j.t * 1000 > 15000) return;
      lastT = j.t;
      if (window.JCC_TRACKER && window.JCC_TRACKER.applyState) window.JCC_TRACKER.applyState(j.data);
    } catch (e) {}
  }, 900);
  try { $("#btnLive").classList.add("hidden"); $("#btnStop").classList.remove("hidden"); } catch (e) {}
  try { $("#ocrStatus").textContent = "识别在服务端工作页运行；本页只做展示"; } catch (e) {}
}
/* 工作页（无头）：定时把算好的状态 POST 给服务端，并同步常用阵容 + 开场把常用阵容发给服务端 */
function startWorkerSync() {
  setInterval(() => { try { if (window.JCC_TRACKER && window.JCC_TRACKER.snapshot) fetch("/api/state", { method: "POST", body: JSON.stringify(window.JCC_TRACKER.snapshot()) }).catch(() => {}); } catch (e) {} }, 900);
  const pull = () => fetch("/api/favcomps", { cache: "no-store" }).then((r) => r.json()).then((j) => { if (window.JCC_TRACKER && window.JCC_TRACKER.setFavs) window.JCC_TRACKER.setFavs(j.favComps || []); }).catch(() => {});
  pull(); setInterval(pull, 2500);
  try { $("#ocrStatus").textContent = "工作页：识别 → HUD"; } catch (e) {}
}
$("#btnLive").onclick = async () => {
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 10 }, audio: false });
    video.srcObject = stream; await video.play();
    stream.getVideoTracks()[0].addEventListener("ended", stopLive);
    S.live = { stream, timer: null, id: newSession() }; renderPip(readState());
    $("#btnLive").classList.add("hidden"); $("#btnStop").classList.remove("hidden");
    liveTick();
  } catch (e) { $("#ocrStatus").textContent = "没有开始共享：" + e.message; }
};
$("#btnStop").onclick = stopLive;

/* 采集训练图：只在“正好买了一张、没有别的可能”时存，图片留在本机 train/.runtime。哪一格是新买的由 train/label.py 判断 */
$("#collect").checked = LS.get("collect", false);
$("#collect").onchange = (e) => { LS.set("collect", e.target.checked); if (e.target.checked) $("#autoLedger").checked = true; showSamples(); };
$("#keepFrames").checked = LS.get("keepFrames", false);
$("#keepFrames").onchange = (e) => LS.set("keepFrames", e.target.checked);
function collectFrame(p) {
  if (!S.live) return;
  const post = (x) => fetch("/api/sample", { method: "POST", body: JSON.stringify({ cur: p.frame, session: S.live.id, ...x }) }).then((r) => r.json()).catch(() => ({}));
  const b = S.bought;
  if (b) post({ kind: "buy", ...b }).then((r) => r.saved && showSamples(`刚存了 ${b.label}`));
  else if (!p.shop.length) post({ kind: "change" });   // 选秀、选海克斯等，别再跟着存
}
async function showSamples(note) {
  const el = $("#collectOut"); if (!$("#collect").checked) { el.textContent = ""; return; }
  const r = await fetch("/api/samples").then((x) => x.json()).catch(() => null); if (!r) return;
  const n = Object.values(r.events), ok = n.filter((x) => x >= 5).length;
  el.textContent = `已记 ${n.reduce((a, v) => a + v, 0)} 次买入、${n.length}/${S.roster.length} 个棋子（${ok} 个够 5 次，可以训练）${note ? ` · ${note}` : ""}`;
}
/* 用自己录的对局采集：每隔几秒取一帧，从头看到尾 */
$("#videoInput").onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  stopLive(); $("#collect").checked = true; $("#autoLedger").checked = true; LS.set("collect", true);
  const v = document.createElement("video"), me = { id: newSession() }; v.muted = true; v.src = URL.createObjectURL(f);
  const ok = await new Promise((r) => { v.onloadeddata = () => r(true); v.onerror = () => r(false); });
  if (!ok) { $("#ocrStatus").textContent = "这个录像打不开，换成 mp4（H.264）再试。"; return; }
  S.live = me; S.track = {}; $("#btnLive").classList.add("hidden"); $("#btnStop").classList.remove("hidden");
  for (let t = 0; t < v.duration && S.live === me; t += Math.max(1, +$("#interval").value || 3)) {
    me.at = t; await new Promise((r) => { v.onseeked = r; v.currentTime = t; });
    await handleImageSource(v, v.videoWidth, v.videoHeight);
    $("#collectOut").title = `录像 ${Math.round(t)} / ${Math.round(v.duration)} 秒`;
  }
  URL.revokeObjectURL(v.src); if (S.live === me) { stopLive(); $("#ocrStatus").textContent = "录像看完了"; }
  showSamples();
};
const newSession = () => new Date().toISOString().slice(0, 19).replace(/\D/g, "");
function stopLive() {
  if (!S.live) return;
  naps.delete(S.live.timer); S.live.stream?.getTracks().forEach((t) => t.stop()); S.live = null;
  $("#btnLive").classList.remove("hidden"); $("#btnStop").classList.add("hidden");
  showLive(); $("#ocrStatus").textContent = "已停止实时识别"; renderPip(readState()); postOverlay({ rows: [] });
}
function thumbDiff() {
  const t = document.createElement("canvas"); t.width = 48; t.height = 27;
  const c = t.getContext("2d"); c.drawImage(video, 0, 0, 48, 27); hidePip(t);
  const d = c.getImageData(0, 0, 48, 27).data; let diff = 0;
  if (S.lastThumb) for (let i = 0; i < d.length; i += 4) diff += Math.abs(d[i] - S.lastThumb[i]) + Math.abs(d[i + 1] - S.lastThumb[i + 1]);
  const first = !S.lastThumb;
  S.lastThumb = d;
  return first ? null : diff / (48 * 27);
}
async function liveTick() {
  if (!S.live) return;
  let took = 0;
  if (video.videoWidth && !S.busy) {
    const d = thumbDiff(), t0 = Date.now();
    // 画面完全没动就跳过；但金币、海克斯名字这种小地方的变化很难从缩略图看出来，所以最多跳过 0.3 秒，选海克斯时不跳
    if (d === null || d > 0.3 || !S.lastOcr || S.lastOcr.pick || t0 - (S.live.readAt || 0) > 300 || Object.keys(S.waits || {}).length) {
      S.live.readAt = t0;
      S.busy = true;
      try { await handleImageSource(video, video.videoWidth, video.videoHeight); } finally { S.busy = false; }
      took = Date.now() - t0;
    }
  }
  const gap = (+$("#interval").value || 3) * 1000;
  if (S.live) S.live.timer = nap(liveTick, S.combat ? 700 : (gap > 100 ? gap : Math.min(400, Math.max(100, took / 2))));      // 战斗中放慢到 0.7 秒一帧（省 CPU）；平时读得慢就多歇会儿
}

/* ---------------- 当前局面 ---------------- */
function readState() {
  const num = (id) => { const v = $(id).value.trim(); return v === "" ? null : +v; };
  return { stage: $("#fStage").value.trim(), level: num("#fLevel"), xp: num("#fXp"), xpNeed: num("#fXpNeed"),
    gold: num("#fGold"), hp: num("#fHp"), streak: +$("#fStreak").value };
}
["#fStage", "#fLevel", "#fXp", "#fXpNeed", "#fGold", "#fHp", "#fStreak"].forEach((id) => $(id).addEventListener("input", () => renderAll()));

/* 过渡站位的成绩：4~6 人口有胜率，7 人口以上是“以这个人口结束”的平均名次；都没有就只说场次 */
function buildRank(b) {
  if (b.win != null) return ["胜率最高", `${b.win}% 胜率，${b.sample} 场`];
  if (b.avg != null) return ["名次最好", `以这个人口结束的 ${b.sample} 场，平均第 ${b.avg.toFixed(2)} 名${b.top4 != null ? `，前四 ${b.top4.toFixed(0)}%` : ""}`];
  return ["最常见", `${b.sample} 场`];
}
function currentComp() { return S.comps.find((c) => c.id === S.compId) || null; }

/* ---------------- 经济运营 ---------------- */
function compPlan(comp) {
  if (!comp) return null;
  const carries = comp.heroes.filter((h) => h.carry);
  const main = carries.sort((a, b) => (b.price || 0) - (a.price || 0))[0] || comp.heroes[0];
  if (!main) return null;
  const reroll = carries.some((h) => h.star === 3) || (main.price || 5) <= 3;
  const st = S.strat;
  const lvl = reroll ? st.rerollLevelByCost[Math.min(main.price, 3)] : st.fastLevelByCost[Math.max(main.price, 4)] || 8;
  return { reroll, main, rollLevel: lvl };
}
function stageNum(stage) { const m = /^(\d)-(\d)$/.exec(stage || ""); return m ? [+m[1], +m[2]] : null; }
/* 几级在哪个回合到。strategy.json 里没改过就用 early.js 里核对过的（分连胜、连败、常规）；自己改过的照自己的 */
function levelCurve(streak = 0) {
  const own = S.strat.levelCurve, stock = !own || (own["4-1"] === 7 && own["4-2"] === 8 && !own["3-5"]);
  return stock ? Early.CURVE[streak >= 3 ? "win" : streak <= -3 ? "lose" : "mid"] : own;
}
function targetLevel(stage, streak) {
  const sn = stageNum(stage); if (!sn) return null;
  let t = null;
  for (const [k, v] of Object.entries(levelCurve(streak))) { const [a, b] = k.split("-").map(Number); if (sn[0] > a || (sn[0] === a && sn[1] >= b)) t = v; }
  return t;
}

function econAdvice(s, comp) {
  const st = S.strat, out = [];
  const add = (cls, text, sub, short) => out.push({ cls, text, sub, short });   // short：游戏上的小窗用的短句
  if (s.gold == null && !s.stage) { add("info", "截一张对局图（或手动填阶段、金币、等级），这里会给出存钱 / 升级 / 搜牌建议。"); return out; }
  const g = s.gold ?? 0, interest = Math.min(Math.floor(g / st.interestStep), st.interestCap);
  const plan = compPlan(comp), tgt = targetLevel(s.stage, s.streak), sn = stageNum(s.stage);
  const hp = s.hp;
  const xpCost = s.xpNeed != null && s.xp != null ? Math.ceil(Math.max(0, s.xpNeed - s.xp) / st.xpPerBuy) * st.goldPerBuy : null;

  const T = tempoNow(s, comp); S.tempoRes = T;        // 现在做什么、为什么（why.js）；阶段、金币、等级都有才算得出来
  if (T) add(T.cls, T.act, "", T.short);
  else {
    if (hp != null && hp <= st.hpDanger) add("bad", `血量 ${hp}，很危险：不要再存利息，现在就把钱花在升级和刷新上，先保住名次。`, "", `血量 ${hp} 很危险：别存钱了，升级和刷新`);
    else if (hp != null && hp <= st.hpLow && sn && sn[0] >= 4) add("warn", `血量 ${hp} 偏低：可以把金币花到 ${st.interestStep * 2}~${st.interestStep * 3} 左右来提升战力，别再贪满利息。`, "", `血量 ${hp} 偏低：花到 ${st.interestStep * 2}~${st.interestStep * 3} 金提升战力`);
  }

  const starUp = [...new Set(S.detectedHeroes)].map((n) => ({ n, c: S.copies[n] || 0 })).filter((x) => x.c % 3 === 2 && x.c < 9);
  if (starUp.length) add("good", `买下就升星：<b>${starUp.map((x) => `${esc(x.n)}（→${x.c === 2 ? 2 : 3}★）`).join("、")}</b>`, "商店里有这张牌，你已经有 " + starUp.map((x) => `${x.n} ${x.c} 张`).join("、"));
  const target = comp || (S.goal ? null : bestMatches()[0]?.c);      // 前期已经在凑一套真实棋盘时，不再拿后期阵容来说
  if (target && S.detectedHeroes.length) {
    const need = new Set(target.heroes.filter((h) => h.price > 0).map((h) => heroKey(h.name)));
    const hits = S.detectedHeroes.filter((n) => need.has(heroKey(n)));
    if (hits.length) {
      const own = mineKeys();
      const lacking = hits.filter((n) => !own.has(heroKey(n)));
      const upgrade = hits.filter((n) => own.has(heroKey(n)) && (S.mine[n] || S.mine[Object.keys(S.mine).find((m) => heroKey(m) === heroKey(n))] || 1) < 3);
      const who = comp ? "本阵容" : `最接近阵容「${esc(target.name)}」`;
      const parts = [];
      if (lacking.length) parts.push(`还没有的：<b>${lacking.map(esc).join("、")}</b>`);
      if (upgrade.length) parts.push(`可以升星的：${upgrade.map(esc).join("、")}`);
      if (parts.length) add("good", `画面里有${who}要的牌——${parts.join("；")}`, "这些多半是商店里的牌，钱够就买下");
    }
  }
  if (augmentRounds().includes(s.stage)) add("info", `${s.stage} 是选海克斯的回合：截图后看“海克斯强化”里的排序。`);

  const danger = hp != null && hp <= st.hpDanger;
  if (!T) {
    if (plan && s.level != null) {
      if (plan.reroll) {
        if (s.level < plan.rollLevel) add("info", `当前阵容是 ${plan.main.price} 费主C（${plan.main.name}）赌狗：先升到 ${plan.rollLevel} 级再开始慢 D。`, "", `先升到 ${plan.rollLevel} 级再慢 D 找 ${plan.main.name}`);
        else if (g > 50) add("good", `已到 ${plan.rollLevel} 级：保持 50 金以上，多出来的 ${g - 50} 金用来刷新找 ${plan.main.name} 三星（慢 D）。`, "", `慢 D：多出来的 ${g - 50} 金刷新找 ${plan.main.name}`);
        else if (hp == null || hp > st.hpLow) add("info", `赌狗阵容：金币 ${g}，先攒回 50 再慢 D；血量健康时不要 D 到 50 以下。`, "", "先攒回 50 金再慢 D");
      } else {
        add("info", `当前阵容主C ${plan.main.name}（${plan.main.price} 费）：运营到 ${plan.rollLevel} 级再集中搜牌，中途以升级保血为主。`);
        if (sn && sn[0] >= 4 && s.level >= plan.rollLevel - 0 && g >= 30) add("good", `已到 ${s.level} 级：可以开始大搜 ${plan.main.name} 和核心 4 费卡。`, "", `可以大搜 ${plan.main.name} 和核心 4 费卡`);
      }
    }

    const slowRolling = plan?.reroll && s.level != null && s.level >= plan.rollLevel;
    if (tgt && s.level != null && s.level < tgt && !slowRolling) {
      const left = xpCost != null ? g - xpCost : null;
      const txt = xpCost != null
        ? `按标准节奏 ${s.stage} 应该 ${tgt} 级。升到 ${s.level + 1} 级需要 ${xpCost} 金，升完剩 ${left} 金（利息 ${Math.min(Math.floor(Math.max(left, 0) / st.interestStep), st.interestCap)}）。`
        : `按标准节奏 ${s.stage} 应该 ${tgt} 级（你现在 ${s.level} 级）。`;
      add(left != null && left < 0 ? "warn" : "info", txt, "通用节奏，赌狗阵容会故意慢升；不确定就以阵容为准。",
        left == null ? `按节奏该 ${tgt} 级了` : left < 0 ? `按节奏该 ${tgt} 级了，升级还差 ${-left} 金` : `按节奏该 ${tgt} 级了：升级 ${xpCost} 金，剩 ${left}`);
    } else if (xpCost != null && s.level != null && xpCost > 0 && g - xpCost >= 50) {
      add("good", `升到 ${s.level + 1} 级只要 ${xpCost} 金，升完还剩 ${g - xpCost} 金满利息：可以直接升。`, "", `直接升 ${s.level + 1} 级：只要 ${xpCost} 金，还满利息`);
    }
  }

  if (T || danger) { /* 节奏里已经说过钱怎么花；血量危险时不谈利息 */ }
  else if (g >= st.interestStep * st.interestCap) add("good", `利息已满（+${st.interestCap}）。超出 ${st.interestStep * st.interestCap} 的 ${g - st.interestStep * st.interestCap} 金可以随意升级或刷新。`, "", g > st.interestStep * st.interestCap ? `利息已满，多出来的 ${g - st.interestStep * st.interestCap} 金可以花` : "");
  else {
    const next = (interest + 1) * st.interestStep;
    add("info", `现在利息 +${interest}。再攒 ${next - g} 金到 ${next} 金，利息变成 +${interest + 1}。`, g % st.interestStep >= 8 ? "差一点就到下一档，这回合别乱花。" : "", g % st.interestStep >= 7 ? `再攒 ${next - g} 金就到 ${next}，先别花` : "");
  }

  const abNote = mergedTraitCounts()["真实伤害"] >= 3 ? "真实伤害：赢了按击杀给珠光贵气，连败（B 面）每多输一场多给 4；但在 B 面赢一场会丢掉 20%，别输赢来回换。" : "";
  if (T) { if (abNote) add("info", abNote); }
  else if (s.streak >= 3) add("good", "连胜中：继续保持战力（必要时升级或小刷），别为了利息断掉连胜。", abNote);
  if (!T && s.streak <= -3) add(hp != null && hp <= st.hpLow ? "warn" : "info", hp != null && hp <= st.hpLow ? "连败而且血量不多了：该止损了，花钱提升战力。" : "连败中：血量还够就继续攒钱吃连败奖励，到关键回合再一次性升级/搜牌。", abNote);

  const b = comp?.builds?.[String(s.level)];
  if (b) add("info", `${s.level} 人口${buildRank(b)[0]}的上场组合（${buildRank(b)[1]}）：${b.heroes.map((h) => h.name + (h.star > 1 ? h.star + "星" : "")).join("、")}`);
  return out;
}

/* ---------------- 海克斯 ---------------- */
$("#hexSearch").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const v = e.target.value.trim(); const name = S.hexByName[v] ? v : matchHex(v);
  if (name && !S.manualHexes.includes(name)) S.manualHexes.push(name);
  e.target.value = ""; renderAll();
});
$("#hexClear").onclick = () => { S.manualHexes = []; S.ocrHexes = []; renderAll(); };

function renderHexes(s, comp) {
  const names = [...new Set([...S.ocrHexes, ...S.manualHexes])];
  const el = $("#hexOut");
  if (!names.length) {
    const key = stageKey(s.stage) || "2-1";
    const top = S.stats.hexes.filter((h) => h.rounds?.[key]?.sample >= 300)
      .map((h) => ({ name: h.name, adj: adjAvg(h.rounds[key], S.prevHexStat[h.name]?.rounds?.[key]) }))
      .sort((a, b) => a.adj - b.adj).slice(0, 8);
    const compHex = comp?.hexes?.length ? `<h3>${esc(comp.name)} 常拿的海克斯</h3><div class="small">${comp.hexes.map((h) => esc(h.name)).join("、")}</div>` : "";
    el.innerHTML = `<p class="hint">选海克斯时截图，或在上面输入名字。下面是当前补丁 ${esc(key)} 阶段平均名次最好的海克斯（样本≥300）：</p>` +
      `<table><tr><th>海克斯</th><th>平均名次</th><th>前四率</th></tr>${top.map((h) => {
        const st = S.hexStat[h.name].rounds[key];
        return `<tr><td>${hexLabel(h.name)}</td><td>${st.avg.toFixed(2)}</td><td>${st.top4.toFixed(1)}%</td></tr>`;
      }).join("")}</table>${compHex}`;
    return;
  }
  const rows = rankHexes(names, s.stage, comp);
  el.innerHTML = rows.map((r, i) => {
    const g = S.hexByName[r.n] || {};
    const c = r.cur;
    const stat = c?.sample ? `平均名次 ${c.avg.toFixed(2)} · 前四 ${c.top4.toFixed(1)}% · ${c.sample} 场${r.byStage ? `（${stageKey(s.stage)} 阶段）` : ""}` : "当前补丁暂无统计";
    return `<div class="hexcard ${i === 0 ? "best" : ""}"><b>${i === 0 ? "推荐：" : ""}${hexLabel(r.n)}</b>${r.inComp ? '<span class="tag core">本阵容常拿</span>' : ""}
      <div class="small">${stat}</div><div class="desc">${esc(g.desc || "")}</div></div>`;
  }).join("") + `<p class="hint">排序 = 当前补丁这一阶段的平均名次（样本少时向平均收缩）${comp?.hexes?.length ? "，本阵容常拿的略加分" : ""}。海克斯强弱随热补丁变化，更新数据后会自动重排。</p>`;
}
function hexLabel(name) {
  const h = S.hexByName[name]; const t = h?.tier;
  return `${h?.icon ? `<img class="icon" src="${esc(h.icon)}" alt="">` : ""}${esc(name)}${t ? `<span class="tag t${t}">${["", "银", "金", "彩"][t]}</span>` : ""}`;
}

/* ---------------- 装备 ---------------- */
function components() { return S.game.items.filter((i) => i.type === "基础装备"); }
function renderParts() {
  $("#parts").innerHTML = components().map((c) => {
    const n = S.parts[c.name] || 0;
    return `<div class="part ${n ? "" : "zero"}" data-n="${esc(c.name)}" title="${esc(c.desc || c.name)}">
      <img src="${esc(c.icon)}" alt=""><span>${esc(c.name)}</span><span class="n">${n}</span></div>`;
  }).join("");
}
function iconCounts() {
  const c = {}; for (const it of S.iconHits) c[it.name] = (c[it.name] || 0) + 1; return c;
}
/* 拖动装备时，拖起来的那一格会变暗、读不出来：少了的要多等一会儿才信 */
function steadyParts() {
  const k = (o) => Object.entries(o).filter(([, n]) => n > 0).map(([a, n]) => a + n).sort().join("|"), sum = (o) => Object.values(o).reduce((a, b) => a + b, 0), c = iconCounts();
  if ((!S.live || steady("parts", k(c), k(S.parts), sum(c) < sum(S.parts) ? 2000 : 800)) && k(c) !== k(S.parts)) adoptParts();
}
/* 手上的成装：以装备栏里看到的为准（工具自己推的会错：卖掉棋子退回来的、转给别人的） */
function steadyHeld(held) {
  if (!S.live || !held) return;
  const c = {}; for (const n of held) c[n] = (c[n] || 0) + 1;
  for (const [n, k] of Object.entries(S.finByHand || {})) { if (S.finished[n]) c[n] = Math.max(c[n] || 0, Math.min(k, S.finished[n])); else delete S.finByHand[n]; }       // 自己手动加的留着
  const k = (o) => Object.entries(o).filter(([, n]) => n > 0).map(([a, n]) => a + n).sort().join("|"), sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
  if (k(c) !== k(S.finished) && steady("held", k(c), k(S.finished), sum(c) < sum(S.finished) ? 2000 : 800)) { S.finished = c; saveGear(); renderAll(); }
  else if (k(c) === k(S.finished) && S.waits) delete S.waits.held;
}
function adoptParts() {
  S.parts = iconCounts(); LS.set("parts", S.parts); renderParts(); renderAll();
}
function renderIconHits() {
  const el = $("#iconOut");
  if (!S.iconHits.length) { el.innerHTML = S.lastOcr ? `<span class="muted">这张图里没认出散件（装备栏不在画面里，或图标太小）。</span>` : ""; return; }
  const c = iconCounts();
  const same = Object.keys(c).length === Object.keys(S.parts).filter((k) => S.parts[k] > 0).length && Object.entries(c).every(([k, n]) => S.parts[k] === n);
  el.innerHTML = `<div class="found">画面里识别到散件：${Object.entries(c).map(([k, n]) => `${esc(k)}×${n}`).join("、")}` +
    (same ? ` <span class="muted">（已采用）</span>` : ` <button id="adoptParts">采用</button>`) + `</div>`;
  const b = $("#adoptParts"); if (b) b.onclick = adoptParts;
}
const isCarousel = () => /^\d-4$/.test($("#fStage").value.trim());
$("#autoParts").checked = LS.get("autoParts", true);
$("#autoParts").onchange = (e) => { LS.set("autoParts", e.target.checked); if (e.target.checked && S.iconHits.length) adoptParts(); };
$("#partsClear").onclick = () => { S.parts = {}; LS.set("parts", S.parts); renderParts(); renderAll(); };
function bump(name, d) {
  S.partsTouched = Date.now();
  S.parts[name] = Math.max(0, (S.parts[name] || 0) + d); LS.set("parts", S.parts); renderParts(); renderAll();
}
$("#parts").addEventListener("click", (e) => { const p = e.target.closest(".part"); if (p) bump(p.dataset.n, 1); });
$("#parts").addEventListener("contextmenu", (e) => { const p = e.target.closest(".part"); if (p) { e.preventDefault(); bump(p.dataset.n, -1); } });
let pressT; $("#parts").addEventListener("touchstart", (e) => { const p = e.target.closest(".part"); if (p) pressT = setTimeout(() => { bump(p.dataset.n, -1); pressT = null; }, 500); });
$("#parts").addEventListener("touchend", (e) => { if (pressT) clearTimeout(pressT); });

function compCoreItems(comp) {
  const m = {}; if (!comp) return m;
  for (const [hero, items] of Object.entries(comp.items || {})) for (const it of items) (m[it] ||= []).push(hero);
  return m;
}
function itemValue(name, core, comp) {
  let v = 4.5 - itemScore(name);
  // 选了阵容但还没点棋子：看这件对阵容里要带装备的人实际有多大用，不因为“阵容推荐”就直接加分
  if (comp && S.adv?.mech) v += 0.7 * Math.max(0, ...Object.keys(comp.items || {}).filter((h) => S.mech.has(h)).map((h) => S.adv.fit(name, h))) + (core[name] ? 0.05 : 0);
  else if (core[name]) v += 0.6;
  const it = S.itemByName[name];
  if (it?.type === "转职纹章") {
    const trait = name.replace(/纹章$/, "");
    v = comp?.traits?.includes(trait) ? v + 0.2 : -1; // 纹章只在本阵容用得上时才推荐
  }
  return v;
}
function bestPlan(parts, cands) {
  // 在手上的散件里选出互不冲突、总价值最高的合成组合（散件很少，直接搜索）
  const names = Object.keys(parts).filter((k) => parts[k] > 0);
  const memo = new Map();
  function go(p) {
    const key = names.map((n) => p[n]).join(",");
    if (memo.has(key)) return memo.get(key);
    let best = { v: 0, list: [] };
    for (const c of cands) {
      const [a, b] = c.recipe;
      if (!(p[a] > 0) || !(p[b] > 0) || (a === b && p[a] < 2)) continue;
      if (c.v <= 0) continue;
      p[a]--; p[b]--;
      const r = go(p);
      p[a]++; p[b]++;
      if (r.v + c.v > best.v) best = { v: r.v + c.v, list: [c, ...r.list] };
    }
    memo.set(key, best);
    return best;
  }
  return go({ ...parts });
}
function renderItems(comp) {
  const el = $("#itemOut"); const parts = S.parts; const total = Object.values(parts).reduce((a, b) => a + b, 0);
  const core = compCoreItems(comp);
  const recipes = S.game.items.filter((i) => i.recipe && i.type !== "基础装备");
  const cands = recipes.map((i) => ({ ...i, v: itemValue(i.name, core, comp) }));
  let html = "";
  if (total) {
    const craftable = cands.filter((c) => { const [a, b] = c.recipe; return parts[a] > 0 && parts[b] > 0 && (a !== b || parts[a] >= 2); })
      .sort((a, b) => b.v - a.v);
    const plan = bestPlan(parts, cands);
    const used = {}; plan.list.forEach((c) => c.recipe.forEach((r) => (used[r] = (used[r] || 0) + 1)));
    const left = Object.entries(parts).map(([k, n]) => [k, n - (used[k] || 0)]).filter(([, n]) => n > 0);
    const byUnit = S.adv && Object.keys(S.mine).length;
    if (byUnit) html += `<p class="hint">合什么、给谁，看中间的“现在怎么做最强”。</p>`;
    else if (plan.list.length) html += `<h3>建议这样合（总体最优）</h3><ul class="advice">${plan.list.map((c) => `<li class="good">${itemLabel(c.name)} = ${c.recipe.join(" + ")}${core[c.name] ? `<span class="tag core">给 ${esc(core[c.name].join("/"))}</span>` : ""}<small>${statLine(c.name)}</small></li>`).join("")}</ul>`;
    if (!byUnit && left.length) html += `<p class="hint">先留着：${left.map(([k, n]) => `${esc(k)}×${n}`).join("、")}${comp ? "（等凑核心装）" : ""}</p>`;
    if (craftable.length) html += `<h3>现在能合的全部装备（按当前补丁强度）</h3><table><tr><th>装备</th><th>配方</th><th>平均名次</th></tr>${craftable.slice(0, 12).map((c, i) => `<tr class="${i === 0 ? "best" : ""}"><td>${itemLabel(c.name)}${core[c.name] ? '<span class="tag core">核心</span>' : ""}</td><td class="small">${c.recipe.join("+")}</td><td>${S.itemStat[c.name]?.avg?.toFixed(2) ?? "—"}</td></tr>`).join("")}</table>`;
  } else html += `<p class="hint">点上面你拿到的散件。没有选阵容时按装备整体强度推荐；选了阵容会优先合核心装。</p>`;
  if (comp && Object.keys(core).length) {
    html += `<h3>${esc(comp.name)} 的核心装进度</h3><table>${Object.entries(comp.items).map(([hero, items]) => `<tr><td>${esc(hero)}</td><td>${items.map((n) => {
      const r = S.itemByName[n]?.recipe; if (!r) return esc(n);
      const p = { ...parts }; let miss = [];
      for (const x of r) { if (p[x] > 0) p[x]--; else miss.push(x); }
      return `${itemLabel(n)}<span class="small ${miss.length ? "muted" : ""}">${miss.length ? " 缺 " + miss.join("+") : " ✓可合"}</span>`;
    }).join("<br>")}</td></tr>`).join("")}</table>`;
  }
  el.innerHTML = html;
}
function itemLabel(name) { const i = S.itemByName[name]; return `${i?.icon ? `<img class="icon" src="${esc(i.icon)}" alt="">` : ""}${esc(name)}`; }
function statLine(name) {
  const s = S.itemStat[name]; if (!s) return "当前补丁暂无统计";
  return `平均名次 ${s.avg.toFixed(2)} · 前四 ${s.top4.toFixed(1)}%${s.heroes?.length ? " · 常给：" + s.heroes.slice(0, 3).join("、") : ""}`;
}

/* ---------------- 阵容 / 站位 ---------------- */
function renderCompSelect() {
  const sel = $("#compSelect");
  const list = [...S.comps].sort((a, b) => (a.avg || 9) - (b.avg || 9));
  sel.innerHTML = `<option value="">（不指定阵容：只看通用推荐）</option>` + list.map((c) =>
    `<option value="${esc(c.id)}">${esc(c.tier || "-")} · ${esc(c.name)} · 均名 ${c.avg?.toFixed(2) ?? "-"} · ${c.sample} 场${c.builds ? "" : "（无站位详情）"}</option>`).join("");
  sel.value = S.compId;
  sel.onchange = () => { S.compId = sel.value; LS.set("compId", S.compId); renderAll(); };
}
function boardHtml(heroes, carryNames) {
  const own = mineKeys();
  const grid = Array.from({ length: 4 }, () => Array(7).fill(null));
  for (const h of heroes) {
    const m = /^(\d),(\d)$/.exec(h.pos || ""); if (!m) continue;
    const r = +m[1] - 1, c = +m[2] - 1; if (r >= 0 && r < 4 && c >= 0 && c < 7) grid[r][c] = h;
  }
  return `<div class="board-label">↑ 敌方方向（第 1 排是前排）</div><div class="board">${grid.map((row, i) => `<div class="r ${i % 2 ? "shift" : ""}">${row.map((h) =>
    h ? `<div class="cell u ${carryNames.has(h.name) ? "carry" : ""} ${own.has(heroKey(h.name)) ? "own" : ""}">${esc(h.name)}${h.star > 1 ? `<br>${h.star}★` : ""}</div>` : `<div class="cell"></div>`).join("")}</div>`).join("")}</div>`;
}
function renderComp(s, comp) {
  const top = bestMatches()[0];
  $("#compGuess").innerHTML = top && top.c.id !== S.compId ? `按你的棋子/羁绊，最接近：<a href="#" data-id="${esc(top.c.id)}">${esc(top.c.name)}</a>（匹配 ${Math.round(top.score * 100)}%）` : "";
  $("#compGuess").onclick = (e) => { const id = e.target.dataset?.id; if (id) { e.preventDefault(); selectComp(id); } };
  const el = $("#compOut");
  if (!comp) { el.innerHTML = `<p class="hint">选一个阵容可以看到：最终站位、当前人口的最佳上场组合、核心装和常拿海克斯。阵容排名按当前补丁平均名次排序。</p>`; return; }
  const carry = new Set(comp.heroes.filter((h) => h.carry || h.subCarry).map((h) => h.name));
  const m = matchComp(comp);
  let html = Object.keys(S.mine).length ? `<div class="small">已有 <b>${m.have.length}/${m.total}</b>${m.have.length ? "：" + m.have.map(esc).join("、") : ""}${m.missing.length ? `；还缺：${m.missing.map((h) => `${esc(h.name)}(${h.price}费)`).join("、")}` : "；全齐了"}（棋盘上绿框 = 已有）</div>` : "";
  html += `<div class="small">当前补丁：平均名次 <b>${comp.avg?.toFixed(2)}</b> · 前四 ${comp.top4?.toFixed(1)}% · 吃鸡 ${comp.win?.toFixed(1)}% · ${comp.sample} 场 · 羁绊：${comp.traits.map(esc).join("、")}</div>`;
  if (comp.heroes.some((h) => h.pos)) html += `<h3>最终站位（金色 = 主C/副C）</h3>` + boardHtml(comp.heroes, carry);
  else html += `<p class="hint">这个阵容样本较少，没有抓取站位详情。</p>`;
  const lv = s.level && comp.builds?.[String(s.level)];
  if (lv) html += `<h3>${s.level} 人口${buildRank(lv)[0]}的站位（${buildRank(lv)[1]}）</h3>` + boardHtml(lv.heroes, carry);
  else if (comp.builds && Object.keys(comp.builds).length) html += `<p class="hint">有这些人口的过渡站位：${Object.keys(comp.builds).join("、")} 人口（填写/识别等级后显示）。</p>`;
  html += `<h3>站位要点</h3><ul class="advice">${positionTips(comp).map((t) => `<li class="info">${t}</li>`).join("")}</ul>`;
  const starNotes = comp.heroes.filter((h) => h.starAvg && h.starAvg[3] != null && h.starAvg[2] != null && h.starAvg[2] - h.starAvg[3] > 1.5 && (h.carry || h.price <= 3))
    .map((h) => `${esc(h.name)} 三星平均 ${h.starAvg[3].toFixed(2)} 名（二星 ${h.starAvg[2].toFixed(2)}）`);
  if (starNotes.length) html += `<p class="small">三星收益：${starNotes.join("；")}</p>`;
  if (comp.hexes?.length) html += `<h3>常拿海克斯</h3><div class="small">${comp.hexes.map((h) => `${hexLabel(h.name)} <span class="muted">${h.pick}%</span>`).join("　")}</div>`;
  if (comp.code) html += `<h3>阵容码（游戏里可导入）</h3><code>${esc(comp.code)}</code> <button class="ghost" id="copyCode">复制</button>`;
  el.innerHTML = html;
  const cb = $("#copyCode"); if (cb) cb.onclick = () => navigator.clipboard.writeText(comp.code).then(() => (cb.textContent = "已复制"));
}
function positionTips(comp) {
  const tips = [];
  const pos = comp.heroes.filter((h) => h.pos).map((h) => ({ ...h, r: +h.pos.split(",")[0], c: +h.pos.split(",")[1] }));
  const carries = pos.filter((h) => h.carry);
  for (const h of carries) {
    const side = h.c <= 2 ? "左侧角落" : h.c >= 6 ? "右侧角落" : "中间";
    tips.push(`主C <b>${esc(h.name)}</b> 放第 ${h.r} 排${side}（第 ${h.c} 列）${h.r === 4 ? "，后排最安全的位置" : ""}。`);
  }
  const front = pos.filter((h) => h.r === 1).map((h) => esc(h.name));
  if (front.length) tips.push(`前排：${front.join("、")}，负责吸收伤害。`);
  if (carries.length && carries[0].r >= 3) tips.push("对手如果有刺客/钩子，把主C挪到另一侧角落，或在它前面多放一个坦克。");
  tips.push("站位来自当前补丁高分段统计；热补丁后更新数据会自动换成新站位。");
  return tips;
}

/* ---------------- 我的阵容：棋子面板 + 羁绊 + 匹配 ---------------- */
function heroKey(n) { return norm(String(n || "").replace(/[（(].*?[)）]/g, "")); }
function mineKeys() { return new Set(Object.keys(S.mine).map(heroKey)); }
function buildRoster(champ, traitsFile) {
  let list;
  if (champ?.champions?.length) {
    list = champ.champions.map((c) => ({ name: c.name, cost: c.cost, traits: c.traits || [], icon: c.icon, unlock: c.availability === "unlock", cond: c.unlock_condition, starStats: c.star_stats }));
  } else {
    list = S.game.heroes.filter((h) => h.traits.length).map((h) => ({ name: h.name, cost: h.price, traits: h.traits, icon: h.icon, unlock: false }));
  }
  // 羁绊名以数据站（和游戏画面一致）为准：棋子资料里有的写了简称，如“8比特”= “8比特音乐”
  const tn = S.game.traits.map((t) => t.name);
  const full = (t) => { if (tn.includes(t)) return t; const c = tn.filter((x) => x.startsWith(t) || x.endsWith(t)); return c.length === 1 ? c[0] : t; };
  list.forEach((h) => { h.key = heroKey(h.name); h.traits = h.traits.map(full); });
  S.roster = list.sort((a, b) => a.cost - b.cost || a.name.localeCompare(b.name, "zh"));
  S.rosterByName = Object.fromEntries(list.map((h) => [h.name, h]));
  S.traitBreaks = {}; S.traitDesc = {};
  for (const t of traitsFile?.traits || []) S.traitDesc[full(t.name)] = t.description || "";
  for (const t of traitsFile?.traits || []) S.traitBreaks[full(t.name)] = (t.breakpoints || []).map((b) => b.units).filter(Boolean);
  for (const t of S.game.traits) {   // 两份资料里档位更全的那份为准（官方资料缺了离子火花 10、K/DA 5 以上）
    const lv = String(t.levels || "").split(/[|,，\s]+/).map(Number).filter(Boolean);
    if (lv.length > (S.traitBreaks[t.name] || []).length) S.traitBreaks[t.name] = lv;
  }
  for (const n of Object.keys(S.copies)) if (!S.rosterByName[n]) delete S.copies[n];  // 换赛季后清掉不存在的棋子
  syncMine();
}
const starOf = (c) => (c >= 9 ? 3 : c >= 3 ? 2 : c >= 1 ? 1 : 0);
function syncMine() {
  S.mine = {};
  for (const [n, c] of Object.entries(S.copies)) if (c > 0) S.mine[n] = starOf(c);
}
function priceOf(n) { const h = S.rosterByName[n]; return h ? (h.price ?? h.cost) : 0; }
function logEvent(text, undo, alts) {
  S.ledgerLog.unshift({ id: Date.now() + Math.random(), stage: $("#fStage").value.trim(), text, undo, alts: alts || null });
  S.ledgerLog = S.ledgerLog.slice(0, 30); LS.set("ledgerLog", S.ledgerLog);
}
// 张数变化；kind = 'buy' | 'sell' | null（手动，不记日志）；alts = 自动判断时的其他可能
function addCopies(name, d, kind, alts) {
  const old = S.copies[name] || 0, now = Math.max(0, old + d);
  if (now) S.copies[name] = now; else delete S.copies[name];
  if (kind === "seen" && !old) S.seenOnly[name] = true; else if (kind !== "seen") delete S.seenOnly[name];   // 只是在场上看到过，没有买牌记录
  LS.set("copies", S.copies); syncMine();
  if (!now && S.equipped[name]?.length) {   // 卖掉后装备会退回来
    giveBack(name);
  }
  const guess = alts?.length ? '<span class="muted">（自动判断）</span>' : "";
  if (kind === "buy") logEvent(`买入 <b>${esc(name)}</b>${guess}（-${priceOf(name) * d} 金，现在 ${now} 张）`, { name, d }, alts);
  if (kind === "seen") logEvent(`羁绊栏看到 <b>${esc(name)}</b> 在场上，补记 1 张<span class="muted">（星级看不出来，是 2★ 就在下面点成 3 张）</span>`, { name, d, seen: true });
  if (kind === "sell") logEvent(`卖出 <b>${esc(name)}</b> ×${-d}${guess}（现在 ${now} 张）`, { name, d }, alts);
  if (d > 0 && starOf(now) > starOf(old) && starOf(now) >= 2) logEvent(`⭐ <b>${esc(name)}</b> 升到 ${starOf(now)} 星！`, null);
  renderRoster(); renderAll();
}
function renderRoster() {
  const q = norm($("#heroFilter").value);
  const groups = {};
  for (const h of S.roster) {
    const owned = S.mine[h.name];
    if (q && !owned && !norm(h.name).includes(q) && !h.traits.some((t) => norm(t).includes(q))) continue;
    (groups[h.cost] ||= []).push(h);
  }
  $("#roster").innerHTML = Object.keys(groups).sort((a, b) => a - b).map((c) => `<div class="cost-row"><span class="cost c${c}">${c}费</span>${groups[c].map((h) => {
    const st = S.mine[h.name], c = S.copies[h.name] || 0;
    return `<span class="chip ${st ? "on" : ""}" data-n="${esc(h.name)}" title="${esc(h.traits.join(" / "))}${h.unlock ? "（解锁棋子）" : ""}">${h.icon ? `<img src="${esc(h.icon)}" alt="">` : ""}${esc(h.name)}${c ? `<i>×${c}</i>` : ""}${st > 1 ? `<b>${st}★</b>` : ""}</span>`;
  }).join("")}</div>`).join("") || `<p class="hint">没有匹配的棋子。</p>`;
}
$("#roster").addEventListener("click", (e) => { const c = e.target.closest(".chip"); if (c) addCopies(c.dataset.n, 1, null); });
$("#roster").addEventListener("contextmenu", (e) => {
  const c = e.target.closest(".chip"); if (!c) return; e.preventDefault(); addCopies(c.dataset.n, -1, null);
});
$("#heroFilter").addEventListener("input", renderRoster);
function resetLedger() {
  S.copies = {}; S.seenOnly = {}; S.ledgerLog = []; S.track = {}; S.equipped = {}; S.finished = {}; S.finByHand = {}; saveGear(); resetUnits();
  S.boardNow = null; S.lastBoard = null; S.boardLeft = []; S.boardVote = { key: "", t: 0 }; S.boardNote = ""; S.noAuto = {}; S.shopNow = []; S.detectedHeroes = [];
  LS.set("copies", S.copies); LS.set("ledgerLog", S.ledgerLog); syncMine();
}
$("#mineClear").onclick = () => { resetLedger(); renderRoster(); renderAll(); };
function newGame() {
  clearDuet(); resetLedger(); S.parts = {}; S.manualHexes = []; S.ocrHexes = []; S.ocrTraitCounts = {}; S.iconHits = [];
  LS.set("parts", S.parts);
  ["#fStage", "#fLevel", "#fXp", "#fXpNeed", "#fGold", "#fHp"].forEach((id) => ($(id).value = ""));
  $("#fStreak").value = "0"; renderRoster(); renderParts(); renderAll();
}
$("#newGame").onclick = newGame;

/* 自动记账：对比前后两帧的商店牌和金币
 * 买入：商店里有牌消失，且金币正好少了这些牌的费用（找得到唯一一组就记）
 * 卖出：同一回合、商店没变、金币变多 → 按金额列出可能卖掉的棋子，让你确认
 * 换回合（阶段变了）有收入和免费刷新，不判断 */
function trackFrame(p) {
  if (!$("#autoLedger").checked || p.pcOther) return;
  const cur = { shop: p.shop || [], gold: p.gold ?? null, stage: p.stage || $("#fStage").value.trim(), frame: p.frame, xp: `${p.level}|${p.xp}` };
  const prev = S.track; S.track = cur;
  if (!prev.shop || prev.gold == null || cur.gold == null) return;
  if (prev.stage && cur.stage && prev.stage !== cur.stage) { S.roundAt = Date.now(); return; }
  const same = (a, b) => a.name === b.name && Math.abs(a.x - b.x) < 0.03;
  const vanished = prev.shop.filter((a) => !cur.shop.some((b) => same(a, b)));
  const appeared = cur.shop.filter((b) => !prev.shop.some((a) => same(a, b)));
  const drop = prev.gold - cur.gold;
  // 牌和金币的变化可能落在前后几帧：先记着买之前的样子，最多等 1.4 秒（按时间算，一秒看几次都一样）
  const now = Date.now(), wait = () => { const from = prev.hold || now; if (now - from < 1400) S.track = { ...prev, hold: from }; };
  if (!appeared.length && ((vanished.length && drop <= 0) || (drop > 0 && !vanished.length && prev.xp === cur.xp))) return wait();
  if (vanished.length && !appeared.length && drop > 0) {
    // 可能是刷新动画（旧牌先没了、扣 2 金，新牌还没出来）：过一会儿还是这样才算买的。少了 3 张以上更像刷新，多等一会儿
    const sig = vanished.map((v) => v.name).join("+") + drop;
    if (S.live && (prev.sig !== sig || now - prev.sigAt < (vanished.length >= 3 || drop === 2 ? 700 : 250))) { S.track = { ...prev, sig, sigAt: prev.sig === sig ? prev.sigAt : now, gone: vanished, paid: drop }; return; }
    if (!recordBuy(vanished, drop, prev)) wait();
    return;
  }
  if (appeared.length && prev.paid && drop === prev.paid + 2) { recordBuy(prev.gone, prev.paid, prev); return; }   // 刚买完马上刷新：比买的时候又少了 2 金；要只是刷新动画，钱不会再少
  if (drop === -1 && p.fast && p.hp == null) return;   // 对战刚打完（这时右边血量栏在动）多 1 金是打赢的奖励，不是卖牌
  if (drop < 0 && !vanished.length && !appeared.length) {
    if (S.live && now - (S.roundAt || 0) < 2500) return;         // 刚换回合：利息、连胜的钱会比阶段数字晚一点到
    const sig = "+" + -drop;                                     // 看到两次都是这么多才算，免得金币一下读错就当成卖牌
    if (S.live && (prev.sig !== sig || now - prev.sigAt < 300)) { S.track = { ...prev, sig, sigAt: prev.sig === sig ? prev.sigAt : now, paid: null }; return; }
    proposeSell(-drop, cur.stage);
  }
}
/* 少了这些牌、花了这么多金币：是买了哪几张。对不上价钱返回 false */
function recordBuy(vanished, drop, prev) {
  const subsets = [];
  for (let mask = 1; mask < 1 << vanished.length; mask++) {
    const pick = vanished.filter((_, i) => mask & (1 << i));
    if (pick.reduce((a, v) => a + priceOf(v.name), 0) === drop) subsets.push(pick);
  }
  const uniq = [...new Map(subsets.map((sb) => [sb.map((v) => v.name).sort().join("+"), sb])).values()];
  if (!uniq.length) return false;
  // 多种可能时：优先本阵容要的、已经有的（买来升星）
  const inComp = compNeedKeys();
  const score = (sb) => sb.reduce((a, v) => a + (inComp.has(heroKey(v.name)) ? 2 : 0) + (S.copies[v.name] ? 1 : 0), 0);
  uniq.sort((a, b) => score(b) - score(a));
  const [best, ...others] = uniq;
  const alts = others.filter((sb) => sb.length === 1 && best.length === 1).map((sb) => ({ name: sb[0].name, d: 1 }));
  for (const v of best) addCopies(v.name, 1, "buy", best.length === 1 ? alts : null);
  S.bought = uniq.length === 1 && best.length === 1 && prev.frame ? { label: best[0].name, prev: prev.frame } : null;   // 只有一种可能才拿来当训练图
  return true;
}
/* 实时画面里，一个新读数要连续两次以上、并且过了 ms 毫秒还没变，才采用；和现在用的一样就不用等 */
function steady(id, key, now, ms) {
  const w = (S.waits ||= {}); if (key === now) { delete w[id]; return true; }
  if (w[id]?.key !== key) { w[id] = { key, t: Date.now() }; return false; }
  if (Date.now() - w[id].t < ms) return false;
  delete w[id]; return true;
}
/* 场上是谁：用羁绊栏的人数反推（board.js），和买牌记录对照，漏记的自动补上 */
function inferBoard(p) {
  S.boardRaw = null;
  if (!p.rows?.length) return;                       // 这一帧没有羁绊栏（选秀、结算等），保留上一次的结果
  if (p.pcOther || (p.fast && p.rows.some((r) => r.count == null))) return;   // 电脑版：看别人棋盘时没有自己的商店栏；有人数没读清也不猜，等下一帧
  if (p.rowGap) return;                              // 中间少了一行：被装备说明之类挡住了
  const size = p.level || readState().level, own = Object.keys(S.mine);
  const owned = Object.fromEntries(Object.entries(S.mine).filter(([n]) => !S.seenOnly[n]));   // 只信买牌记录；自己以前猜的不能拿来证明自己
  S.boardNote = ""; S.boardLeft = [];
  const before = S.boardNow; if (before) S.lastBoard = before.names;
  const ctx = {
    roster: S.roster, breaks: S.traitBreaks, maxCost: S.strat.quality?.maxCostByLevel || Advisor.DEFAULTS.maxCostByLevel,
    popular: Object.fromEntries(Object.entries(S.heroData?.heroes || {}).map(([n, h]) => [n, h.sample || 0])),
  };
  const maxRows = Math.abs(p.width / p.height - 16 / 9) < 0.04 ? 10 : 7;
  // 金铲铲的羁绊栏把备战席也算进去了，光按等级（上场人数）常常凑不出来；
  // 凑不出来就往上多试几个棋子（备战席最多 9 个位置），上次成功用几个下次先试那个。
  let r = null, bench = false;
  if (p.rows.length >= 2 && size) {
    const tries = [...new Set([S.boardSize, size, size + 1, size + 2, size + 3, size + 4, size + 5, size + 6, size + 7, size + 8, size + 9])].filter((s) => s >= 1);
    const deadline = Date.now() + 700;                 // 整帧反推最多 700ms，别把界面卡住
    let best = null, bestSz = 0, bestScore = null;
    for (const sz of tries) {
      if (best && Date.now() > deadline) break;
      let cand = null;
      try { cand = BoardReader.infer({ rows: p.rows, size: sz, owned, last: before?.names, pics: p.pics, emblems: emblemCounts(), maxRows, limitMs: 120, deadline }, ctx); }
      catch (e) { console.warn("[board] 反推阵容失败", e); cand = null; }
      if (!cand || !cand.names?.length) continue;
      // 先看人数差得少不少（dev），再看有多少个没解释（hidden）；完全对上就收工
      const score = [cand.dev || 0, cand.hidden || 0];
      if (!best || score[0] < bestScore[0] || (score[0] === bestScore[0] && score[1] < bestScore[1])) { best = cand; bestScore = score; bestSz = sz; }
      if (!score[0] && !score[1]) break;
    }
    r = best; if (r) { bench = bestSz !== size; S.boardSize = bestSz; }
  }
  S.boardNow = r;
  S.boardBench = bench;                               // 名单里是不是含备战席的棋子
  S.boardDev = r ? (r.dev || 0) : null;
  if (r && S.boardDev > 0) S.boardNote = `羁绊人数对不上 ${S.boardDev} 处，这一阵容是估的，没往账本里记`;               // 人数差了几个（0 = 分毫不差）
  S.boardRaw = r && p.fast ? r.names : null;         // 这一帧羁绊栏里还在场上的人（不等稳定），判断卖了谁时用
  if (!r && p.fast && before) { S.boardNow = before; return; }   // 这一帧没推出来，先用上一次的
  if (r && before && S.live && !steady("board", [...r.names].sort().join("|"), [...before.names].sort().join("|"), 800)) { S.boardNow = before; return; }   // 闪一下的不算，稳定了再换
  // 看别人的棋盘时，羁绊栏显示的是别人的：和我手上的棋子大多对不上就不采用
  if (r && !p.fast && own.length && r.names.filter((n) => S.mine[n]).length < Math.min(own.length, r.names.length) * 0.5) {
    S.boardNow = null; S.ocrTraitCounts = {}; S.boardNote = "这一帧的羁绊和你手上的棋子对不上，像是在看别人的棋盘，没有采用。";
  } else if (r) S.boardLeft = (S.lastBoard || []).filter((n) => !r.names.includes(n));   // 刚下场的：判断卖了谁时用
}
function fillBoard() {
  const r = S.boardNow; if (!r || !$("#autoLedger").checked) return;
  if (S.boardDev) return;                      // 羁绊人数没对上：阵容只是估的，不往账本里补记
  const miss = r.sure.filter((n) => !S.mine[n] && !S.noAuto[n]);
  // 实时模式下过了 0.6 秒还是这么判断才补记；单张截图直接补
  const key = r.sure.slice().sort().join("|");
  if (S.boardVote.key !== key) S.boardVote = { key, t: Date.now() };
  if (!miss.length || (S.live && Date.now() - S.boardVote.t < 600)) return;
  for (const n of miss) addCopies(n, 1, "seen");
}
function emblemCounts() {
  const c = {};
  for (const [n, l] of Object.entries(S.equipped)) for (const it of l) { const t = S.adv?.emblemOf(it); if (t && !S.rosterByName[n]?.traits.includes(t)) c[t] = (c[t] || 0) + 1; }
  for (const [t, k] of Object.entries(S.emblemNow || {})) if (k > (c[t] || 0)) c[t] = k;   // 画面上直接读到的更准
  return c;
}
/* 单位身上读到的转职纹章：纹章给棋子多一个羁绊，面板上的人数要把这层算进去 */
function emblemCountsFrom(units) {
  const c = {};
  for (const u of units || []) for (const it of u.items || []) { const t = S.adv?.emblemOf(it); if (t) c[t] = (c[t] || 0) + 1; }
  return c;
}
function sellValue(cost, star) {   // 规则在 strategy.json 的 sell 里（默认沿用云顶规则，待在金铲铲里核对）
  const r = S.strat.sell || { mult: { 1: 1, 2: 3, 3: 9 }, minus: { 1: 0, 2: 1, 3: 1 }, noMinusCost: [1] };
  return r.mult[star] * cost - ((r.noMinusCost || []).includes(cost) ? 0 : r.minus[star] || 0);
}
// 选海克斯的回合：从金铲铲大数据的海克斯统计里读（哪些回合有人选），读不到才用 strategy.json 里的
function augmentRounds() {
  const set = new Set();
  for (const h of S.stats?.hexes || []) for (const [r, v] of Object.entries(h.rounds || {})) if ((v.sample || 0) >= 30) set.add(r);
  return set.size ? [...set].sort() : S.strat.augmentRounds;
}
function proposeSell(delta, stage) {
  let cands = [];
  for (const [n, c] of Object.entries(S.copies)) {
    const cost = priceOf(n);
    if (c % 3 >= 1 && sellValue(cost, 1) === delta) cands.push({ name: n, n: 1, star: 1 });
    if (c % 9 >= 3 && sellValue(cost, 2) === delta) cands.push({ name: n, n: 3, star: 2 });
    if (c >= 9 && sellValue(cost, 3) === delta) cands.push({ name: n, n: 9, star: 3 });
  }
  if (S.boardRaw) cands = cands.filter((c) => !(S.boardRaw.includes(c.name) && c.n >= (S.copies[c.name] || 0)));   // 羁绊栏显示它还在场上，卖的就不是它
  if (!cands.length) return;   // 没有对得上的棋子：多半是海克斯/羁绊/战利品的收入
  // 多种可能时：优先不在阵容里的（一般卖的是不要的牌），其次 1 星散张
  const inComp = compNeedKeys();
  const onBoard = new Set(S.boardNow?.sure || []);             // 羁绊栏显示它还在场上 → 卖的不是它
  const score = (c) => (onBoard.has(c.name) && c.n >= (S.copies[c.name] || 0) ? -5 : 0) + (S.boardLeft?.includes(c.name) ? 3 : 0) - (c.star === 1 && S.copies[c.name] === 2 ? 1 : 0) + (inComp.has(heroKey(c.name)) ? 0 : 2) + (c.star === 1 ? 1 : 0) + (c.star === 1 && (S.copies[c.name] || 0) % 3 ? 0.5 : 0);
  cands.sort((a, b) => score(b) - score(a));
  const [best, ...others] = cands;
  addCopies(best.name, -best.n, "sell", others.map((c) => ({ name: c.name, d: -c.n, star: c.star })));
}
function compNeedKeys() {
  const t = currentComp() || bestMatches()[0]?.c;
  return new Set((t?.heroes || []).filter((h) => h.price > 0).map((h) => heroKey(h.name)));
}
function renderLedger() {
  const el = $("#ledger"); let html = "";
  if (S.ledgerLog.length) html += `<div class="log">${S.ledgerLog.slice(0, 8).map((e) => `<div>${e.stage ? `<span class="muted">${esc(e.stage)}</span> ` : ""}${e.text}` +
    (e.undo && !e.undone ? ` <a href="#" data-undo="${e.id}">撤销</a>` : e.undone ? ' <span class="muted">（已撤销）</span>' : "") +
    (e.alts?.length && !e.undone ? ` <span class="muted">不对？是：</span>${e.alts.map((a, i) => `<a href="#" data-alt="${e.id}|${i}">${esc(a.name)}${a.star > 1 ? a.star + "★" : ""}</a>`).join(" ")}` : "") + `</div>`).join("")}</div>`;
  el.innerHTML = html;
}
$("#ledger").addEventListener("click", (e) => {
  const uv = e.target.dataset?.undo, av = e.target.dataset?.alt;
  if (av !== undefined) {   // 自动判断错了：撤销原记录，换成另一个
    e.preventDefault();
    const [id, i] = av.split("|"); const ev = S.ledgerLog.find((x) => String(x.id) === id);
    if (ev?.undo && !ev.undone) {
      const alt = ev.alts[+i]; ev.undone = true;
      addCopies(ev.undo.name, -ev.undo.d, null);
      addCopies(alt.name, alt.d, alt.d > 0 ? "buy" : "sell");
      LS.set("ledgerLog", S.ledgerLog);
    }
  }
  if (uv !== undefined) {
    e.preventDefault();
    const ev = S.ledgerLog.find((x) => String(x.id) === uv);
    if (ev?.undo && !ev.undone) { ev.undone = true; if (ev.undo.seen) S.noAuto[ev.undo.name] = true; addCopies(ev.undo.name, -ev.undo.d, null); LS.set("ledgerLog", S.ledgerLog); }
  }
});
$("#autoLedger").checked = LS.get("autoLedger", true);
$("#autoLedger").onchange = (e) => { LS.set("autoLedger", e.target.checked); S.track = {}; };

function mineTraitCounts() {
  const c = {};
  const seen = new Set();
  for (const n of Object.keys(S.mine)) {
    const h = S.rosterByName[n]; if (!h || seen.has(h.key)) continue; seen.add(h.key);
    for (const t of h.traits) c[t] = (c[t] || 0) + 1;
  }
  return c;
}
function mergedTraitCounts() {
  const a = mineTraitCounts(), b = S.ocrTraitCounts || {}, out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = Math.max(out[k] || 0, v);
  return out;
}
function traitLine(counts) {
  return Object.entries(counts).sort((x, y) => y[1] - x[1]).map(([t, n]) => {
    const br = S.traitBreaks[t] || [];
    const next = br.find((b) => b > n); const active = br.length ? n >= br[0] : n >= 2;
    return `<span class="tchip ${active ? "act" : ""}">${esc(t)} ${n}${next ? `<small>（差 ${next - n} 到 ${next}）</small>` : br.length ? "<small>（满）</small>" : ""}</span>`;
  }).join("");
}
function matchComp(comp, keys = mineKeys(), traits = mergedTraitCounts()) {
  const hs = comp.heroes.filter((h) => h.price > 0);
  const w = (h) => (h.carry ? 3 : h.subCarry || h.core ? 2 : 1);
  let hw = 0, hmax = 0; const have = [], missing = [];
  for (const h of hs) { hmax += w(h); if (keys.has(heroKey(h.name))) { hw += w(h); have.push(h.name); } else missing.push(h); }
  missing.sort((a, b) => a.price - b.price);
  let tp = 0; for (const t of comp.traits) tp += Math.min(traits[t] || 0, 4) / 4;
  const tmax = comp.traits.length || 1;
  const score = keys.size ? 0.7 * (hmax ? hw / hmax : 0) + 0.3 * tp / tmax : tp / tmax;
  return { score, have, missing, total: hs.length };
}
function bestMatches(n = 3) {
  const keys = mineKeys(), traits = mergedTraitCounts();
  if (!keys.size && !Object.keys(traits).length) return [];
  return S.comps.map((c) => ({ c, ...matchComp(c, keys, traits) }))
    .filter((x) => x.score >= 0.15)
    .sort((a, b) => (b.score + (4.5 - (b.c.avg || 4.5)) * 0.05) - (a.score + (4.5 - (a.c.avg || 4.5)) * 0.05))
    .slice(0, n);
}
function selectComp(id) { S.compId = id; LS.set("compId", id); $("#compSelect").value = id; renderAll(); }
function renderMine() {
  const mt = mineTraitCounts(), ot = S.ocrTraitCounts || {};
  let html = "";
  if (Object.keys(mt).length) html += `<div class="tline"><span class="muted">按你点的棋子：</span>${traitLine(mt)}</div>`;
  if (Object.keys(ot).length) html += `<div class="tline"><span class="muted">羁绊栏识别：</span>${traitLine(ot)} <a href="#" id="clearOcrTraits">清除</a></div>`;
  $("#mineTraits").innerHTML = html;
  const ct = $("#clearOcrTraits"); if (ct) ct.onclick = (e) => { e.preventDefault(); S.ocrTraitCounts = {}; renderAll(); };
  const ms = bestMatches();
  $("#matchOut").innerHTML = !ms.length
    ? `<p class="hint">点几个你场上/备战席的棋子，或截一张带羁绊栏的图，这里会算出最接近的阵容和还缺谁。</p>`
    : `<h3>最接近的阵容</h3>` + ms.map((x, i) => `<div class="hexcard ${i === 0 ? "best" : ""}">
        <b>${esc(x.c.name)}</b> <span class="tag">${esc(x.c.tier || "-")}</span> 匹配 ${Math.round(x.score * 100)}% · 均名 ${x.c.avg?.toFixed(2) ?? "-"}
        ${x.c.id === S.compId ? '<span class="tag core">当前</span>' : `<button class="ghost" data-id="${esc(x.c.id)}">选用</button>`}
        <div class="small">已有 ${x.have.length}/${x.total}${x.missing.length ? ` · 还缺：${x.missing.map((h) => `${esc(h.name)}(${h.price}费)`).join("、")}` : " · 全齐了"}</div></div>`).join("");
  $("#matchOut").onclick = (e) => { const id = e.target.dataset?.id; if (id) selectComp(id); };
}

/* ---------------- 现在怎么做最强 ---------------- */
function buildAdvisor() {
  S.tempo = Tempo.create(S.strat);
  S.comps.forEach((c) => c.heroes.forEach((h) => (h.key = heroKey(h.name))));
  S.advKey = null;
  // 机制模型：技能怎么算伤害是人工拆的（mechanics.json），数值跟着当前补丁走
  S.mech = S.mechanics && S.game.skills ? Mech.create({ skills: S.game.skills, items: S.game.items, traits: S.game.traits, mechanics: S.mechanics, outcomes: S.heroData?.heroes, config: S.strat.mech || {} }) : null;
  S.mechMemo = new Map(); S.lineKey = null; S.lineState = "";
  S.adv = S.heroData ? Advisor.create({
    mech: S.mech,
    roster: S.roster, traitBreaks: S.traitBreaks, comps: S.comps,
    recipes: S.game.items.filter((i) => i.recipe && i.type !== "基础装备"),
    heroes: S.heroData, prevHeroes: S.prevHeroData, quality: S.strat.quality,
    smallSample: (S.heroData.meta.battleCount || 0) < (S.strat.smallSampleBattles || 10000),
  }) : null;
  buildEarly(); warmUp();
}
/* 每个棋子适合带什么要模拟几百场：趁空先一个一个算好存着，商店刷出来时就不用现算 */
function warmUp() {
  const adv = S.adv, list = [...S.roster]; if (!adv) return;
  const id = (S.warmId = (S.warmId || 0) + 1), step = () => { if (S.warmId !== id || S.adv !== adv || !list.length) return; if (!S.busy) adv.topItems(list.shift().name, 8); nap(step, 30); };
  nap(step, 1000);
}
function saveGear() { LS.set("equipped", S.equipped); LS.set("finished", S.finished); }
const otherPart = (item, held) => { const r = S.itemByName[item].recipe; return r[0] === held ? r[1] : r[0]; };
function equip(item, hero, craft) {
  const l = S.equipped[hero] || [], on = craft && !l.includes("秘法手套") ? l.findIndex((i) => S.itemByName[item].recipe.includes(i)) : -1, held = on >= 0 ? l.splice(on, 1)[0] : null;   // 身上挂着一半的，手上只用掉另一半
  if (craft) { S.partsTouched = Date.now(); for (const r of held ? [otherPart(item, held)] : S.itemByName[item].recipe) S.parts[r] = Math.max(0, (S.parts[r] || 0) - 1); LS.set("parts", S.parts); renderParts(); }
  else if (S.finished[item] > 1) S.finished[item]--; else delete S.finished[item];
  (S.equipped[hero] ||= []).push(item); saveGear(); renderAll();
}
function unequip(hero, i) {
  const [it] = S.equipped[hero].splice(i, 1); if (!S.equipped[hero].length) delete S.equipped[hero];
  S.finished[it] = (S.finished[it] || 0) + 1; saveGear(); renderAll();
}
const starOfMine = (n) => (S.seenOnly[n] || !S.mine[n] ? "?★" : S.mine[n] + "★");   // 只在场上看到过的，星级不知道
function unitChip(n, cls = "") {
  const h = S.rosterByName[n];
  return `<span class="unit ${cls}">${h?.icon ? `<img class="face" src="${esc(h.icon)}" alt="">` : ""}${esc(n)}<b title="${S.seenOnly[n] ? "没有买牌记录，看不出几星" : ""}">${starOfMine(n)}</b>${(S.equipped[n] || []).map((it, i) =>
    `<img class="eq" src="${esc(S.itemByName[it]?.icon)}" alt="${esc(it)}" title="${esc(it)}（点一下取下来）" data-off="${esc(n)}|${i}">`).join("")}</span>`;
}
const num = (x) => (x >= 10000 ? (x / 10000).toFixed(1) + "万" : String(Math.round(x)));
const castTxt = (x) => x.toFixed(x % 1 ? 1 : 0);
/* 一件装备的两个数：自己战力（模拟，0~1，1 = 最好的单件）和 预计名次变化（真实对局加权，正数更好） */
function worth(item, hero) {
  const w = S.mech?.weigh(); if (!w || !S.mech.has(hero)) return null;
  const r = w.score(hero, item); return { ...r, fit: S.mech.fitOf(item, hero), sure: Math.abs(r.d) > r.sd };
}
const rankTxt = (d) => `<b class="${d >= 0 ? "pct" : "lowpct"}">${d >= 0 ? "▲" : "▼"}${Math.abs(d).toFixed(2)} 名</b>`;
const RANK_TIP = "和这个棋子平均一件装备比，预计名次变化；来自真实对局，按局数加权，并打五折去掉“活得久的人装备本来就多”的假象";
function worthHtml(item, hero) {
  const w = worth(item, hero); if (!w || Math.max(w.n, w.nc) < 20) return "";
  const tag = w.sure && w.fit != null ? (w.d >= 0.1 && w.fit < 0.75 ? `<span class="tag up" title="自己战力只有最好那件的 ${Math.round(w.fit * 100)}%，但真实名次更好">对阵容提升大</span>` : w.d <= -0.06 && w.fit >= 0.85 ? `<span class="tag down" title="模拟出来的数字好看，真实名次却偏差">数字好看，名次一般</span>` : "") : "";
  const src = w.nc >= 20 ? `你这套阵容 ${w.nc} 局 + 平时 ${w.n} 局` : `${w.n} 局`;
  return ` · <span title="${RANK_TIP}">对阵容 ${rankTxt(w.d)}</span><span class="muted">（${src}）</span>${tag}`;
}
/* 为什么：先说按技能算出来的变化，再附上高分段的实际情况 */
function whyItem(item, hero, env) {
  const f = S.adv.fitInfo(item, hero), e = env && S.adv.explain(item, hero, { ...env, star: S.mine[hero] || 1, worn: env.worn(hero, item) });
  if (e) {
    const a = e.before, b = e.after, bits = [];
    const dmg = b.dmg - a.dmg, tank = b.tank - a.tank;
    if (dmg > a.dmg * 0.04) bits.push(`伤害 ${num(a.dmg)}→<b>${num(b.dmg)}</b>`);
    if (tank > a.tank * 0.08) bits.push(`多扛 ${num(tank)}`);
    if (b.casts - a.casts >= 0.5) bits.push(`技能 ${castTxt(a.casts)}→${castTxt(b.casts)} 次`);
    if (e.why.length) bits.push(`主要靠${e.why.slice(0, 2).map((w) => w.name).join("、")}`);
    const seen = f && f.sample >= 40;
    return `自己：${bits.join(" · ") || "提升不大"}${worthHtml(item, hero)}${seen ? "" : `<span class="muted">（高分段几乎没人这样带，没法验证）</span>`}`;
  }
  if (!f) return "";
  const d = f.heroAvg - f.avg;
  return `高分段 ${Math.round(f.use * 100)}% 的${esc(hero)}带这件 · 平均名次 ${f.avg.toFixed(2)}${f.sample >= 100 && Math.abs(d) >= 0.05 ? `（比${esc(hero)}带其他装备${d > 0 ? "好" : "差"} ${Math.abs(d).toFixed(2)}）` : ""}`;
}
function renderFinished() {
  $("#finOut").innerHTML = Object.entries(S.finished).map(([n, c]) => `<span class="unit">${itemLabel(n)}${c > 1 ? "×" + c : ""} <a href="#" data-fin="${esc(n)}">去掉</a></span>`).join("");
}
const starTxt = (n) => `${S.seenOnly[n] || !S.mine[n] ? "" : S.mine[n] + "★"}${esc(n)}`;
const partIcon = (n) => `<img class="icon" src="${esc(S.itemByName[n]?.icon)}" alt="">${esc(n)}`;
/* 真实对局核对（按需向数据站查，服务端按补丁缓存）；查到后重画一次 */
function evidence(hero, star) {
  const k = hero + "|" + star; if (k in S.evid) return S.evid[k];
  S.evid[k] = null;
  fetch(`/api/evidence?hero=${encodeURIComponent(hero)}&star=${star}`).then((r) => r.json())
    .then((r) => { S.evid[k] = r.error ? { n: 0 } : r; renderAll(); }).catch(() => { S.evid[k] = { n: 0 }; });
  return null;
}
/* 你这套阵容里的装备名次（按需向数据站查，服务端按补丁缓存 24 小时）。
   核心 = 所选阵容里带装备的棋子；没选阵容就取场上最像主C/主坦的。等核心 8 秒没变再查，免得来回换 */
function coreTrio(comp) {
  const mine = Object.keys(S.mine).filter((n) => S.mech.has(n) && S.heroData.heroes[n]?.id);
  const rec = (comp?.heroes || []).filter((h) => comp.items?.[h.name]).sort((a, b) => (b.carry ? 2 : b.subCarry ? 1 : 0) - (a.carry ? 2 : a.subCarry ? 1 : 0))
    .map((h) => S.rosterByName[h.name] || S.roster.find((x) => x.key === h.key)).filter((h) => h && S.heroData.heroes[h.name]?.id).map((h) => h.name);
  const have = rec.filter((n) => mine.includes(n));
  if (rec.length >= 2 && (have.length >= 2 || mine.length < 4)) return (have.length >= 2 ? have : rec).slice(0, 3);
  if (mine.length < 4) return [];
  const W = S.adv.holderWeights(mine, S.mine, {}); return mine.filter((n) => (S.heroData.heroes[n].combos || []).length).sort((a, b) => W[b] - W[a]).slice(0, 3);
}
function watchLineup(comp) {
  if (!S.mech?.weigh() || !S.adv) return;
  const trio = coreTrio(comp).sort(), key = trio.join(","); if (key === S.lineKey) return;
  S.lineKey = key; clearTimeout(S.lineTimer); setLineup(null); S.lineState = trio.length >= 2 ? "wait" : "";
  if (trio.length < 2) return;
  const ask = async (t) => {
    const r = await fetch(`/api/lineup?heroes=${encodeURIComponent(t.join(","))}`).then((x) => x.json()).catch((e) => ({ error: e.message }));
    if (S.lineKey !== key) return;
    if (!r.error && r.n < 150 && t.length === 3) return ask(coreTrio(comp).slice(0, 2));      // 三个一起太少见，就看前两个
    S.lineState = r.error ? "fail" : r.n < 150 ? "few" : "ok"; setLineup(S.lineState === "ok" ? r : null); renderAll();
  };
  S.lineTimer = setTimeout(() => ask(trio), 8000);
}
function setLineup(x) {
  if (!x && !S.mech.weigh().lineup()) return;
  S.mech.setLineup(x); S.adv.refresh(); S.mechMemo.clear(); S.advKey = S.mechKey = null; warmUp();
}
function lineNote() {
  const l = S.mech?.weigh()?.lineup();
  return l ? `已算上 <b>${l.heroes.map(esc).join(" + ")}</b> 一起上场的 ${l.n.toLocaleString()} 局。` : S.lineState === "wait" ? "正在查你这套阵容的对局（约 10 秒），先用每个棋子的整体数据。" : S.lineState === "few" ? "你这套阵容的对局太少，用每个棋子的整体数据。" : S.lineState === "fail" ? "阵容对局没查到，用每个棋子的整体数据。" : "";
}
/* “给谁更合理”：把次选摆在一起，说清楚差在哪 */
function compareHtml(c) {
  const [a, ...rest] = c.rows, b = rest[0], M = !!a.mech;
  const row = (r) => M ? `<tr class="${r === a ? "best" : ""}"><td>${r.star}★${esc(r.hero)}</td><td>${num(r.before.dmg)}→${num(r.after.dmg)}</td><td>${num(r.before.tank)}→${num(r.after.tank)}</td><td>${castTxt(r.before.casts)}→${castTxt(r.after.casts)}</td><td><b>${Math.round(r.rel * 100)}</b></td></tr>` : `<tr class="${r === a ? "best" : ""}"><td>${r.star}★${esc(r.hero)}</td><td>${Math.round(r.now * 100)}</td><td>${Math.round(r.fit * 100)}</td><td>${Math.round(r.hold * 100)}%</td><td><b>${Math.round(r.rel * 100)}</b></td></tr>`;
  const more = [], less = [];
  const put = (better, txt1, txt2) => (better ? more : less).push(better ? txt1 : txt2);
  if (M) {
    const g = (r) => r.after.dmg - r.before.dmg, t = (r) => r.after.tank - r.before.tank;
    const big = Math.max(Math.abs(g(a)), Math.abs(g(b))), bigT = Math.max(Math.abs(t(a)), Math.abs(t(b)));
    if (Math.abs(g(a) - g(b)) > big * 0.08) put(g(a) > g(b), `多打 ${num(g(a))} 伤害（${esc(b.hero)}只多 ${num(Math.max(0, g(b)))}）`, `${esc(b.hero)}多打的伤害更高`);
    if (bigT > 400 && Math.abs(t(a) - t(b)) > bigT * 0.15) put(t(a) > t(b), `多扛 ${num(t(a))}`, `${esc(b.hero)}多扛得更多`);
  } else if (Math.abs(a.now / b.now - 1) > 0.08) put(a.now > b.now, "现在更强", `${esc(b.hero)}现在更强`);
  if (!M && Math.abs(a.fit - b.fit) > 0.06) put(a.fit > b.fit, "更吃这几件", `${esc(b.hero)}更吃这几件`);
  if (!M && Math.abs(a.hold - b.hold) > 0.1) put(a.hold > b.hold, "本来就是带装备的位置", `${esc(b.hero)}更常当主C/主坦`);
  let say = `给 <b>${a.star}★${esc(a.hero)}</b>：${more.join("，") || (M && b.rel < 0.8 ? "眼前提升差不多，但算上以后升星和真实名次，在它身上更值" : "总分略高")}${less.length ? `；虽然${less.join("，")}` : ""}。`;
  const nowRel = M ? b.gainNow / Math.max(1e-9, a.gainNow) : 0;      // 只看眼前、不算以后升星
  if (M && nowRel > 1.05) say += ` 只看眼前这一战，${b.star}★${esc(b.hero)}反而多 ${Math.round((nowRel - 1) * 100)}%；选${esc(a.hero)}是因为它升星后更值。`;
  else if (M && more.length && nowRel > 0.9 && b.rel < 0.85) say += ` 眼前其实差不多，差别在以后：${esc(a.hero)}升星后提升大得多。`;
  else if (b.rel > 0.85) say += " 两个人差距不大，都说得过去。";
  const tips = [];
  for (const r of rest) if (r.flip) tips.push(`<b>${esc(r.hero)}</b> 再来 ${r.flip.need} 张到 ${r.flip.star}★ 就会反超：到时卖掉${esc(a.hero)}，装备会退回来，再转给它。`);
  // 主C 还是 1 星：告诉他升不升得上去很关键
  const st = S.heroData?.heroes?.[a.hero]?.stars;
  if (a.star === 1 && a.hold > 0.4 && st?.[1]?.sample >= 50 && st?.[2]?.sample >= 50) {
    const up = (st[2].sample + (st[3]?.sample || 0)) / (st[1].sample + st[2].sample + (st[3]?.sample || 0));
    tips.push(`${esc(a.hero)}停在 1★ 平均第 ${st[1].avg.toFixed(1)} 名，到 2★ 是第 ${st[2].avg.toFixed(1)} 名（高分段 ${Math.round(up * 100)}% 升到了 2★）：给了它就要尽快找第 2 星。`);
  }
  if (a.star === 1 && b.star >= 2 && b.now > a.now * 1.2 && b.rel >= 0.6) tips.push(`要是正在掉血、这几回合又找不到${esc(a.hero)}，先给 ${b.star}★${esc(b.hero)} 过渡也行：以后卖掉它，装备会退回来，再转给${esc(a.hero)}。`);
  const ev = [a, b].map((r) => ({ r, e: evidence(r.hero, r.star) })).filter((x) => x.e?.n);
  const evTxt = ev.length ? `<div class="muted">真实对局（结束时带满 3 件）：${ev.map(({ r, e }) => `${r.star}★${esc(r.hero)} ${e.n} 局，平均第 ${e.avg.toFixed(1)} 名${e.n < 50 ? "（局数太少，只作参考）" : ""}`).join("；")}</div>` : "";
  return `<details class="cmp" open><summary>${c.items.map((i) => itemLabel(i)).join(" ")} 给谁更合理？</summary><div>${say}</div>
    <table>${M ? `<tr><th></th><th title="模拟一场 30 秒战斗打出的伤害（估算）">伤害</th><th title="扛下来的伤害（估算）">扛伤</th><th>放技能</th><th title="按提升算，第一名 = 100；已算上以后升 2★ 的可能">总分</th></tr>` : `<tr><th></th><th title="费用 × 官方星级血量攻击 × 这个星级的实际名次">现在强度</th><th title="高分段有多少人这样带、带了之后名次好多少">装备合适</th><th title="平均带几件装备 ÷ 3">带装备位</th><th>总分</th></tr>`}${c.rows.map(row).join("")}</table>
    ${tips.map((t) => `<div class="tip">${t}</div>`).join("")}${evTxt}</details>`;
}
/* 选散件：排行 + 为什么 */
function partsHtml(want) {
  const seen = isCarousel() ? iconCounts() : {};                       // 选秀时画面里的散件就是能拿的
  const here = want.filter((w) => seen[w.part]), list = here.length ? here : want;
  const why = (w) => {
    const bits = [];
    if (w.now) bits.push(`现在就能和 ${esc(w.now.other)} 合 <b>${esc(w.now.item)}</b> 给 <b>${starTxt(w.now.hero)}</b>${whyPart(w.now.item, w.now.hero)}`);
    if (w.later.length) bits.push(`${w.now ? "以后也能" : "以后"}${w.later.map((l) => `配${esc(l.other)}合 ${esc(l.item)} 给${esc(l.hero)}`).join("、")}`);
    return bits.join("；") || "对你现在这些棋子用处不大";
  };
  const li = (w, i) => `<li class="${i === 0 ? "good" : "info"}"><b>${i + 1}. ${partIcon(w.part)}</b>${here.length ? '<span class="tag core">画面里有</span>' : ""} <span class="bar"><i style="width:${Math.round(w.rel * 100)}%"></i></span> ${Math.round(w.rel * 100)}<small>${why(w)}</small></li>`;
  return `<ul class="advice">${list.slice(0, here.length ? 5 : 3).map(li).join("")}</ul>` +
    (!here.length && list.length > 3 ? `<details class="small"><summary class="muted">其余散件排行</summary><ul class="advice">${list.slice(3).map((w, i) => li(w, i + 3)).join("")}</ul></details>` : "");
}
function whyPart(item, hero) {
  const t = S.adv.emblemOf(item), f = S.adv.fitInfo(item, hero);
  if (t && !S.rosterByName[hero]?.traits.includes(t)) return `（多 1 个${esc(t)}）`;
  if (S.mech?.knows(item) && S.mech.has(hero)) { const e = S.adv.explain(item, hero, { star: S.mine[hero] || 1, stage: readState().stage, worn: S.equipped[hero] }); if (e?.pct > 0.02) return `（战力 +${Math.round(e.pct * 100)}%${e.why[0] ? "，靠" + e.why[0].name : ""}）`; }
  return f ? `（高分段 ${Math.round(f.use * 100)}% 的人这样带）` : "";
}
/* 来牌：每张牌买不买、开什么羁绊、带什么 */
function cardsHtml(cards, gold, give) {
  const has = (it, n) => give.some((g) => g.item === it && g.hero === n);
  const V = { buy: ["good", "买"], hold: ["warn", "可留"], skip: ["info", "不用"] };
  return `<ul class="advice">${cards.map((c) => {
    const [cls, v] = V[c.verdict], bits = [];
    if (c.up) bits.push(`<b>买 ${c.buy} 张升到 ${c.star}★</b>`);
    else if (c.have) bits.push(`已有 ${c.have} 张${c.toStar && c.toStar <= 3 ? `，买后还差 ${c.toStar} 张升星` : ""}`);
    if (c.traits.length) bits.push(`开羁绊 <b>${c.traits.map((x) => `${esc(x.t)} ${x.n}`).join("、")}</b>`);
    if (c.near.length) bits.push(`买后再有 1 个就开 ${c.near.map((x) => `${esc(x.t)} ${x.next}`).join("、")}`);
    if (c.lost.length) bits.push(`会掉 ${c.lost.map((x) => `${esc(x.t)} ${x.n}`).join("、")}`);
    if (c.replace.length) bits.push(`换下 ${c.replace.map(esc).join("、")}${c.blind ? "（看不出它几星，换之前自己看一眼）" : ""}`);
    const move = c.wear.filter((i) => !has(i, c.name));
    if (c.toGoal) bits.push(`前期要凑的就差它（这套每回合赢 ${Math.round((S.goal?.win || 0) * 100)}%）`);
    else if (c.toLane) bits.push("这样开局后来常走的几套都用得上它");
    if (c.holder && !c.up) bits.push("装备就是给它的，要尽快凑到 2★");
    if (move.length) bits.push(`装备改给它：<b>${move.map(esc).join("、")}</b>`);
    else if (!c.wear.length && c.like.length && c.verdict !== "skip") { const can = c.like.filter((x) => x.can).slice(0, 2); bits.push(can.length ? `适合带 <b>${can.map((x) => esc(x.item)).join("、")}</b>（你现在能合）` : `适合带 ${c.like.slice(0, 2).map((x) => esc(x.item)).join("、")}`); }
    if (c.verdict === "skip" && !c.traits.length) bits.push("买了也上不了场，场面不会变强");
    const need = c.buy * c.cost; if (gold != null && need > gold && c.verdict === "buy") bits.push(`<span style="color:var(--warn)">还差 ${need - gold} 金</span>`);
    return `<li class="${cls}"><span class="tag ${c.verdict === "buy" ? "core" : ""}">${v}</span> <b>${esc(c.name)}</b>（${c.cost}费）${c.pct >= 0.005 ? ` <span class="pct">战力 +${(c.pct * 100).toFixed(c.pct < 0.1 ? 1 : 0)}%</span>` : ""}<small>${bits.join(" · ")}</small></li>`;
  }).join("")}</ul>`;
}
/* 给推荐用的棋子：只靠羁绊栏看到过、现在又不在场上的，多半已经卖了，不再给它推荐装备 */
function activeCopies() {
  const b = S.boardNow?.names; if (!b?.length) return S.copies;
  return Object.fromEntries(Object.entries(S.copies).filter(([n]) => !S.seenOnly[n] || b.includes(n)));
}
/* 算这一刻的推荐（装备、买牌、上场），结果放在 S.advRes；输入没变就不重算 */
function adviceNow(s, comp) {
  if (!S.adv || !Object.keys(S.copies).length) return null;
  const sn = stageNum(s.stage), hp = s.hp, lowHp = hp != null && hp <= S.strat.hpLow;
  const urgent = lowHp || !!(sn && sn[0] >= 4);
  const targets = {}, core = {};
  for (const h of comp?.heroes || []) {
    const r = S.rosterByName[h.name] || S.roster.find((x) => x.key === h.key); if (!r) continue;
    if (h.carry || h.subCarry) targets[r.name] = h.carry ? 1 : 0.8;
    if (comp.items?.[h.name]) core[r.name] = comp.items[h.name];
  }
  const field = S.boardNow?.names || [], extra = field.filter((n) => !S.copies[n]), unknown = [...new Set([...Object.keys(S.seenOnly), ...extra])].sort();
  const inp = { copies: { ...activeCopies(), ...Object.fromEntries(extra.map((n) => [n, 1])) }, field, sure: S.boardNow?.sure || [], unknown, level: s.level, parts: S.parts, finished: S.finished, equipped: S.equipped, shop: S.shopNow, targets, core, urgent, lowHp, stage: sn ? sn[0] + "-1" : "", goal: S.goal && { names: S.goal.names, own: S.goal.own, miss: S.goal.miss, stars: S.goal.stars }, lean: S.lean || undefined };
  const key = JSON.stringify(inp);                          // 输入没变就不重算（实时模式每几秒刷新一次）
  if (S.advKey !== key) { S.advRes = S.adv.advise(inp); S.advKey = key; }
  return inp;
}
function renderNow(s, comp) {
  const el = $("#nowOut");
  if (!S.adv) { el.innerHTML = `<p class="hint">还没有每个棋子的装备数据，点右上角“更新数据”（第一次要几分钟）。</p>`; return; }
  const own = Object.keys(S.copies);
  if (!own.length) { el.innerHTML = `<p class="hint">连上游戏窗口后会自动认出你场上的棋子（看羁绊栏和等级），也会自动记录买卖。没连的话，先在“我的阵容”里点棋子，再点散件。</p>${S.boardNote ? `<p class="hint">${S.boardNote}</p>` : ""}`; return; }
  const inp = adviceNow(s, comp), { lowHp, core } = inp;
  const { plan, im, compare, cards } = S.advRes;
  const fin = { ...S.finished };
  const give = plan.give.map((g) => { const ready = fin[g.item] > 0; if (ready) fin[g.item]--; return { ...g, ready }; }).sort((a, b) => b.v - a.v);

  const env = { stage: inp.stage, level: s.level, lowHp, counts: S.adv.traitCounts(im.board.names), worn: (h, it) => [...(S.equipped[h] || []), ...give.filter((g) => g.hero === h && g.item !== it).map((g) => g.item)] };

  // 一句话结论
  const todo = [];
  const buy = cards.filter((c) => c.verdict === "buy");
  if (buy.length) todo.push(`买 <b>${buy.slice(0, 2).map((c) => esc(c.name)).join("、")}</b>`);
  if (give.length) todo.push(`${give[0].ready ? "把" : "合"} <b>${esc(give[0].item)}</b> 给 <b>${starTxt(give[0].hero)}</b>`);
  if (plan.want[0]) todo.push(`散件先拿 <b>${esc(plan.want[0].part)}</b>`);
  let html = todo.length ? `<div class="todo">${todo.join("　→　")}</div>` : "";

  // 现在场上
  const size = s.level || im.size, power = (names) => S.adv.boardPower(names, S.mine, S.equipped);
  const seen = S.boardNow?.names?.filter((n) => S.mine[n]);
  const list = seen?.length ? seen : null;
  if (list) {
    const nowP = power(list), sw = im.swap;
    const unsure = S.boardNow.names.filter((n) => !S.boardNow.sure.includes(n));
    html += `<h3>现在场上（自动识别） · 战力 ${Math.round(nowP * 10)}</h3><div class="units">${list.map((n) => unitChip(n)).join("")}</div>`;
    if (unsure.length) html += `<div class="small muted">羁绊人数也可能是别的组合，这几个不确定：${unsure.map(esc).join("、")}（买牌记录越全越准）</div>`;
    html += asksHtml();
    if (sw) html += `<div class="small">换上 <b>${sw.add.map(esc).join("、")}</b>${sw.off.length ? `，换下 ${sw.off.map(esc).join("、")}` : ""}：<span class="pct">战力 +${Math.round(sw.pct * 100)}%</span></div>`;
  }
  if (S.boardNote) html += `<div class="small muted">${S.boardNote}</div>`;

  html += `<h3>① 装备：合什么、给谁</h3>`;
  const total = Object.values(S.parts).reduce((a, b) => a + b, 0) + Object.values(S.finished).reduce((a, b) => a + b, 0);
  if (give.length) html += `<ul class="advice">${give.map((g) => `<li class="good"><button data-eq="${esc(g.item)}|${esc(g.hero)}|${g.ready ? 0 : 1}">${g.ready ? "上了" : "合了"}</button>${itemLabel(g.item)}${g.ready ? "（成装）" : (g.held ? `：身上已有 ${esc(g.held)}，再放 <b>${esc(otherPart(g.item, g.held))}</b>` : ` = ${S.itemByName[g.item].recipe.map(esc).join(" + ")}`)} → 给 <b>${starTxt(g.hero)}</b><small>${whyItem(g.item, g.hero, env)}${core[g.hero]?.includes(g.item) ? ' <span class="muted">· 阵容推荐也是这件</span>' : ""}</small></li>`).join("")}</ul>` + compare.map(compareHtml).join("");
  else html += `<p class="hint">${total ? "手上的散件合不出适合现在这些棋子的装备，先留着。" : "还没有散件：会从画面里自动认，也可以在右边点。"}</p>`;
  const left = Object.entries(plan.left);
  if (give.length && left.length) html += `<p class="hint">先留着：${left.map(([k, n]) => `${esc(k)}${n > 1 ? "×" + n : ""}`).join("、")}</p>`;

  if (plan.want.length) html += `<h3>② 选散件：哪个更值</h3>${partsHtml(plan.want)}`;
  html += `<h3>③ 来牌：商店这几张</h3>${cards.length ? cardsHtml(cards, s.gold, plan.give) : `<p class="hint">画面里有商店时，这里会逐张说买不买、开什么羁绊、带什么装备。</p>`}`;

  if (!im.field) html += `<h3>④ 上场：${s.level ? `${s.level} 级上这 ${im.board.names.length} 个最强` : "没填等级，先按全部上场算"}</h3><div class="units">${im.board.names.map((n) => unitChip(n)).join("")}</div>`;
  if (im.bench.length) html += `${im.field ? "<h3>④ 备战席（按买牌记录）</h3>" : `<div class="small muted">放备战席：</div>`}<div class="units">${im.bench.map((n) => unitChip(n, "bench")).join("")}</div>`;
  if (s.level && im.board.names.length < s.level) html += `<div class="small" style="color:var(--warn)">还能再上 ${s.level - im.board.names.length} 个棋子，先把人口填满。</div>`;

  const line = (x) => `<li class="info"><b>${esc(x.name)}</b>（${x.cost}费）${x.kind === "star" ? `再来 ${x.need} 张 → ${x.star}★` : "上场"}${x.kind === "new" && locked(x.name) ? `<span class="tag">要先解锁</span>` : ""} <span class="pct">+${Math.max(1, Math.round(x.pct * 100))}%</span><small>${[x.traits.length ? "激活 " + x.traits.map(esc).join("、") : "", x.replace.length ? "换下 " + x.replace.map(esc).join("、") : "", `约 ${x.gold} 金`].filter(Boolean).join(" · ")}</small></li>`;
  const rest = im.list.filter((x) => !x.inShop);
  const stars = rest.filter((x) => x.kind === "star").slice(0, 3), news = rest.filter((x) => x.kind === "new").slice(0, 4);
  if (stars.length || news.length) html += `<h3>⑤ 接下来找谁：补强最大的几步</h3>`;
  if (stars.length) html += `<div class="small">升星：</div><ul class="advice">${stars.map(line).join("")}</ul>`;
  if (news.length) html += `<div class="small">加人：</div><ul class="advice">${news.map(line).join("")}</ul>`;
  if (im.levelUp && s.level) html += `<div class="small">升到 ${size + 1} 级多上 ${im.levelUp.add.map(esc).join("、")}：<span class="pct">+${Math.round(im.levelUp.pct * 100)}%</span></div>`;
  html += `<p class="hint">“战力”、伤害、扛伤是用当前补丁的技能数值模拟的，用来看合不合适；“对阵容 ▲ 名”来自真实对局，用来排先后。都不是胜率。${lineNote()}</p>`;
  el.innerHTML = html;
}
$("#nowOut").addEventListener("click", (e) => {
  const q = e.target.dataset?.eq, o = e.target.dataset?.off;
  if (q) { const [item, hero, craft] = q.split("|"); equip(item, hero, craft === "1"); }
  if (o) { const i = o.lastIndexOf("|"); unequip(o.slice(0, i), +o.slice(i + 1)); }
});
$("#finInput").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const n = e.target.value.trim(); if (!S.itemByName[n]) return;
  S.finished[n] = (S.finished[n] || 0) + 1; (S.finByHand ||= {})[n] = S.finished[n]; S.partsTouched = Date.now(); e.target.value = ""; saveGear(); renderAll();
});
$("#finOut").addEventListener("click", (e) => {
  const n = e.target.dataset?.fin; if (!n) return; e.preventDefault();
  if (S.finished[n] > 1) S.finished[n]--; else delete S.finished[n]; if (S.finByHand) delete S.finByHand[n]; S.partsTouched = Date.now(); saveGear(); renderAll();
});

/* ---------------- 热补丁变化 ---------------- */
function renderPatch() {
  const el = $("#patchOut"); const m = S.stats.meta;
  const vs = (m.versions || []).map((v) => `${esc(v.gameVersion)}（${(v.startTime || "").slice(5, 10)} 起，${(v.battleCount || 0).toLocaleString()} 局）`).join(" → ");
  let html = `<div class="muted">版本记录：${vs}</div>`;
  if (!S.prev) {
    html += `<p>本地已存档当前补丁 ${esc(m.version)} 的统计。下次热补丁（工具运行时每小时自动检查）更新后，这里会列出平均名次变化最大的装备和海克斯，推荐也会随之调整。</p>`;
  } else {
    const diff = (cur, prev, minS) => Object.values(cur).filter((x) => x.sample >= minS && prev[x.name]?.sample >= minS)
      .map((x) => ({ name: x.name, d: x.avg - prev[x.name].avg, a: x.avg, b: prev[x.name].avg })).sort((a, b) => a.d - b.d);
    const show = (list, title) => `<h3>${title}</h3>${list.map((x) => `<div>${esc(x.name)} ${x.b.toFixed(2)} → ${x.a.toFixed(2)} <span class="tag ${x.d < 0 ? "up" : "down"}">${x.d < 0 ? "变强" : "变弱"} ${Math.abs(x.d).toFixed(2)}</span></div>`).join("") || "<div class='muted'>无明显变化</div>"}`;
    const it = diff(S.itemStat, S.prevItemStat, 500), hx = diff(S.hexStat, S.prevHexStat, 200);
    html += `<p class="muted">对比上一补丁 ${esc(S.prev.meta.version)}：</p>` +
      show(it.slice(0, 4).filter((x) => x.d < -0.05), "装备变强") + show(it.slice(-4).reverse().filter((x) => x.d > 0.05), "装备变弱") +
      show(hx.slice(0, 5).filter((x) => x.d < -0.08), "海克斯变强") + show(hx.slice(-5).reverse().filter((x) => x.d > 0.08), "海克斯变弱");
  }
  el.innerHTML = html;
}

/* ---------------- 总渲染 ---------------- */
/* ---------------- 这个棋子该带什么（按技能算） ---------------- */
const ROLE = { tank: "前排坦克", fighter: "近战", marksman: "射手", caster: "法师", assassin: "刺客" };
function mechFor(hero, star, st) {
  const k = [hero, star, st].join("|"); if (S.mechMemo.has(k)) return S.mechMemo.get(k);
  const o = { stage: st }, r = { p: S.mech.profile(hero, star, o), sets: S.mech.bestSets(hero, star, [], o, 3), rev: {} };
  S.mechMemo.set(k, r); return r;
}
function mechReview(m, hero, star, set, st) { const k = set.join("|"); return (m.rev[k] ||= S.mech.review(hero, star, set, { stage: st })); }
/* 换装的依据：优先用你这套阵容里的对局，不够再用这个棋子的全部对局 */
function proof(w) {
  const line = w.a.nc >= 40 && w.b.nc >= 40, x = line ? w.a.comp : w.a.own, y = line ? w.b.comp : w.b.own; if (!x || !y) return "";
  return `${line ? "你这套阵容里" : "真实对局"}：带${esc(w.in)}平均第 ${x.avg.toFixed(2)} 名（${Math.round(x.n)} 局），带${esc(w.out)}第 ${y.avg.toFixed(2)} 名（${Math.round(y.n)} 局）`;
}
function mechHtml(hero, star, st, compSet) {
  const m = mechFor(hero, star, st), p = m.p, pc = (x) => Math.round(x * 100) + "%";
  const eat = p.eat.filter((e) => e.pct > 0.03).slice(0, 3), bad = p.eat.filter((e) => e.pct < 0.01 && ["物理加成", "法术加成", "攻击速度", "回蓝"].includes(e.stat));
  const ty = [["物理", p.phys], ["法术", p.magic], ["真实", p.true]].filter((x) => x[1] > 0.05).map((x) => `${x[0]} ${pc(x[1])}`).join("、");
  const icons = (set) => set.map((i) => itemLabel(i)).join(" ");
  const judge = (label, set) => {
    if (!set || set.length !== 3 || !set.every((i) => S.mech.knows(i))) return "";
    const r = mechReview(m, hero, star, set, st), w = r.swap;
    const ok = !w || w.d < 0.1, own = (x) => `自己战力 ${x >= 0 ? "+" : "−"}${pc(Math.abs(x))}`, t = r.tempt;
    const say = w ? `把 <b>${esc(w.out)}</b> 换成 <b>${esc(w.in)}</b>：预计 ${rankTxt(w.d)}（<span title="只表示对局数够不够、差距是不是碰巧，不等于换了一定赢">把握 ${Math.min(99, Math.round(w.p * 100))}%</span>），${own(w.power)}${w.power < -0.03 ? "——自己数字低一点，但对阵容更好" : ""}。<br>${proof(w)}` : "没有更有把握的换法，照带就行。";
    const no = t && t.power > 0.05 && !t.ok && !(w && w.in === t.in && w.out === t.out) ? `<br>只看自己战力会想把${esc(t.out)}换成${esc(t.in)}（${own(t.power)}），但${t.proven ? (t.d < 0 ? `真实名次反而差 ${Math.abs(t.d).toFixed(2)}` : "名次上看不出更好") : "没有足够对局能证明"}，所以不推荐。` : "";
    return `<div class="judge"><span class="tag">${label}</span> ${icons(set)} <b class="${ok ? "pct" : "lowpct"}">${w ? (ok ? "基本合理" : "可以更好") : "合理"}</b><div class="muted">${say}${no}</div></div>`;
  };
  const combo = [...(S.heroData?.heroes?.[hero]?.combos || [])].sort((a, b) => b.sample - a.sample)[0], same = combo && compSet && [...combo.items].sort().join() === [...compSet].sort().join();
  return `<div class="mechbox"><div><b>${star}★${esc(hero)}</b> <span class="tag">${ROLE[p.role] || ""}</span> ${esc(p.note)}</div>
    <div class="muted">伤害来自：普攻 ${pc(p.atk)}、技能 ${pc(p.skill)}（${ty}）；不带装备一场放 ${castTxt(p.casts)} 次技能</div>
    <div>最吃 ${eat.map((e) => `<b>${esc(e.stat)}</b>`).join("、") || "—"}${bad.length ? `<span class="muted">；${bad.map((e) => esc(e.stat)).join("、")}几乎没用</span>` : ""}</div>
    <div class="sets">${m.sets.map((x, i) => `<div>${i + 1}. ${icons(x.items)} <span class="pct" title="模拟一场战斗，比不带装备多多少">战力 +${pc(S.mech.power(hero, star, [...x.items].sort(), { stage: st }) / S.mech.power(hero, star, [], { stage: st }) - 1)}</span>${S.mech.weigh() ? ` <span title="三件的平均；${RANK_TIP}">对阵容 ${rankTxt(x.items.reduce((a, i) => a + worth(i, hero).d, 0) / 3)}</span>` : ""}</div>`).join("")}</div>
    ${judge(same ? "阵容推荐 = 大家最常带" : "阵容推荐", compSet)}${same ? "" : judge("大家最常带", combo?.items)}</div>`;
}
function renderMech(s, comp) {
  const el = $("#mechOut"); if (!S.mech) { el.innerHTML = `<p class="hint">还没有技能数据，点右上角“更新数据”。</p>`; return; }
  const sn = stageNum(s.stage), st = Math.max(4, Math.min(6, sn ? sn[0] : 4)), rec = {};   // 凑齐三件套最早也在第 4 阶段
  for (const h of comp?.heroes || []) { const r = S.rosterByName[h.name] || S.roster.find((x) => x.key === h.key); if (r && comp.items?.[h.name]) rec[r.name] = comp.items[h.name]; }
  const q = $("#mechHero").value.trim();
  let list = S.rosterByName[q] ? [q] : [], from = "";
  if (!list.length && q) { el.innerHTML = `<p class="hint">没有叫“${esc(q)}”的棋子。</p>`; return; }
  if (!list.length && S.advRes && Object.keys(S.mine).length) { const W = S.advRes.plan.weights; list = Object.keys(W).filter((n) => S.mech.has(n)).sort((a, b) => W[b] - W[a]).slice(0, 3); from = "你场上最该拿装备的几个"; }
  if (!list.length) { list = Object.keys(rec).filter((n) => S.mech.has(n)); from = "所选阵容里带装备的棋子"; }
  list = list.filter((n) => S.mech.has(n));
  const key = JSON.stringify([list, st, list.map((n) => [S.mine[n], rec[n]]), S.mech.weigh()?.lineup()?.heroes]); if (S.mechKey === key && el.innerHTML) return; S.mechKey = key;
  el.innerHTML = !list.length ? `<p class="hint">输入一个棋子，或者选一套阵容，这里会拆开它的技能，算出最适合的三件套，并检查推荐装备合不合理。</p>`
    : `<p class="hint">${from ? from + "。" : ""}“战力”是模拟一场战斗，只用来判断合不合适；“对阵容”是真实对局里的名次，按局数加权、打五折去掉假象，用来排先后。${lineNote()}没有足够对局支持的换法不会推荐。</p>` + list.map((n) => mechHtml(n, S.mine[n] || 2, st, rec[n])).join("");
}
$("#mechHero").addEventListener("change", () => renderMech(readState(), currentComp()));

/* 只算，不画 */
function think(s, comp) {
  earlyNow(s, comp);                                        // 前期在凑哪个真实棋盘（why.js），下面的节奏和买牌都要用
  S.econ = econAdvice(s, comp);
  adviceNow(s, comp);
}
function renderAll() {
  if (!S.game || S.quiet) return;
  const s = readState(), comp = currentComp();
  think(s, comp); paint(s, comp); sendOverlay(s);
}
/* 连接状态：在看什么画面、一秒看几次、从取画面到小窗更新花了多久 */
function showLive() {
  const el = $("#liveState"), v = S.live;
  if (!v) { el.className = "live off"; el.textContent = "还没连上游戏画面"; return; }
  const p = S.lastOcr, l = (v.times || []).filter((x) => Date.now() - x.at < 5000), mid = l.map((x) => x.ms).sort((a, b) => a - b)[l.length >> 1];
  const what = !p ? "正在看第一帧" : p.hexes.length ? "正在选海克斯" : p.fast ? "对局中" : p.pcOther && p.stage ? "对局中（选秀、看别人或打开了面板）" : "已连接，没看到对局画面";
  el.className = "live" + (!p || (!p.fast && !p.hexes.length && !(p.pcOther && p.stage)) ? " lost" : mid > 1000 ? " slow" : "");
  el.innerHTML = `${what}<small>${l.length > 1 ? `每秒看 ${((l.length - 1) / Math.max(0.2, (l.at(-1).at - l[0].at) / 1000)).toFixed(1)} 次 · 每次 ${(mid / 1000).toFixed(2)} 秒` : ""}</small>`;
}
/* 实时识别：算完先送到游戏上的小窗，网页慢慢画（看得见时最多每 0.25 秒一次，被游戏挡住时每 1.5 秒一次） */
function renderLive() {
  if (window.JCC_TRACKER) { sendOverlay(readState()); return; }     // 记阵容模式：只发 HUD。原版推荐计算(think)与整页重画(paint)在隐藏的老页面上白耗 CPU，全部跳过
  const s = readState(), comp = currentComp(), me = S.live; think(s, comp); sendOverlay(s);
  if (me.paint) return;
  const left = (document.hidden ? 1500 : 250) - (Date.now() - (me.paintAt || 0));
  const go = () => { me.paint = null; if (S.live !== me) return; me.paintAt = Date.now(); paint(readState(), currentComp()); };
  if (left <= 0) go(); else me.paint = nap(go, left);
}
function paint(s, comp) {
  showLive();
  renderTempo(S.tempoRes);
  $("#econ").innerHTML = S.econ.slice(S.tempoRes ? 1 : 0).map((a) => `<li class="${a.cls}">${a.text}${a.sub ? `<small>${a.sub}</small>` : ""}</li>`).join("");
  watchLineup(comp);
  renderNow(s, comp);
  renderMech(s, comp);
  renderFinished();
  renderHexes(s, comp);
  renderIconHits();
  renderMine();
  renderLedger();
  renderItems(comp);
  renderComp(s, comp);
  renderPatch();
  renderPip(s);
}

const webVersion = () => fetch("/api/version").then((r) => r.json()).then((j) => j.web).catch(() => null);
(async function init() {
  S.webVer = await webVersion();
  setInterval(async () => {                // 工具更新后，没在识别的网页自己刷新；正在识别的只提醒（刷新会断开画面）
    const v = await webVersion(); if (!v || !S.webVer || v === S.webVer) return;
    S.newVer = true; if (!S.live && !S.pip) location.reload();
  }, 30000);
  await refreshStatus();
  try { await loadData(); } catch (e) { $("#dataBadge").textContent = "数据读取失败：" + e.message; }
  if (JCC_WORKER) { startNativeLive(); startWorkerSync(); }   // 工作页：跑识别 + 上报状态
  else {
    const alive = await fetch("/api/worker", { cache: "no-store" }).then((r) => r.json()).then((j) => !!j.alive).catch(() => false);
    if (alive || PASSIVE_ONLY) startPassiveView();      // 识别在服务端工作页，本页只展示（最小化/被挡都不影响 HUD）；?passive=1 永远不自己抓帧
    else startNativeLive();             // 只有非 passive 且工作页没起来：本页自己顶上（兜底）
  }
  setInterval(async () => {   // 每 2 分钟看一下服务端是否拉到了新补丁
    const old = S.stats?.meta?.fetchedAt; const st = await refreshStatus();
    if (st?.meta?.fetchedAt && st.meta.fetchedAt !== old && !st.updating) await loadData();
  }, 120000);
})();
