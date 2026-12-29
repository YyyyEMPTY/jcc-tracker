/* 金铲铲记阵容 — 前端逻辑（记羁绊 · 预选阵容 · 来牌推荐）
 *
 * 目标很窄：用户自己选关注牌，只回答“还剩多少”。不做阵容识别、运营建议、装备/海克斯推荐。
 * 数据全部来自当前页面的画面识别（app.js 的 S.copies / S.roster / S.tempo / S.lastOcr）；
 * 看对手棋盘时（app.js 的 onFrame 钩子）把对手上阵棋子反推出来，按人留存为“已确认”。
 */
"use strict";
window.JCC_TRACKER = {};

(function () {
  const TK_VERSION = "0.1.0";
  const IS_WORKER_PAGE = /[?&]worker=1/.test(location.search);   // 无头工作页：只拉取服务端的常用阵容，不上报（它本地存储是空的，会上报空列表把用户的预选覆盖掉）
  const DEFAULT_POOL = [30, 25, 18, 10, 9];
  const store = {
    get(k, d) { try { const v = localStorage.getItem("jcc.tr." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("jcc.tr." + k, JSON.stringify(v)); } catch { /* 无痕模式等，内存里还能用 */ } },
  };
  const T = {
    targets: [], scouts: [], stageCode: 0, resetStage: 0, resetCount: 0,
    ready: false, unitState: null, unitVer: "", el: {}, playerRows: [], lastScout: null,
    favComps: store.get("favComps", []) || [], mineTraits: [], shopSeen: {},
  };
  let el = T.el;

  // 计时：每帧 /api/ocr 花多久（看对手时服务端要整屏识别，最慢的就是它）
  let netLast = null, netCount = 0;
  const _fetch = window.fetch;
  window.fetch = function (u, o) {
    const url = typeof u === "string" ? u : (u && u.url) || "";
    if (!url.includes("/api/ocr")) return _fetch.apply(this, arguments);
    const t0 = performance.now();
    return _fetch.apply(this, arguments).then((r) => { netLast = { ms: Math.round(performance.now() - t0), status: r.status }; netCount++; return r; },
      (e) => { netLast = { ms: Math.round(performance.now() - t0), status: 0 }; netCount++; throw e; });
  };

  // 玩家名 OCR 会错一两个字：共用字比例（2*common/(lenA+lenB)）≥ 0.55 当成同一人
  function nameScore(a, b) {
    const x = cleanName(a).toLowerCase(), y = cleanName(b).toLowerCase();
    if (!x || !y) return 0;
    if (x === y) return 1;
    const pool = {};
    for (const ch of y) pool[ch] = (pool[ch] || 0) + 1;
    let common = 0;
    for (const ch of x) if (pool[ch] > 0) { common++; pool[ch]--; }
    return 2 * common / (x.length + y.length);
  }
  function playerKnown(name) {
    return (T.scouts || []).some((s) => !s.loose && s.playerName && nameScore(s.playerName, name) >= 0.55);
  }
  // OCR 名字变体（五费卡四月/贵卡四月/费卡四月、漏掉尾巴的「ノメ」等）→ 右侧玩家列表里最像的那一位。
  // 右侧列表的名字是跨帧合并过的，比单帧 OCR 稳；用它当统一 key，羁绊才不会被拆成好几条。
  function canonicalPlayerName(name) {
    const raw = String(name || "");
    if (!raw) return raw;
    let best = raw, bs = 0;
    for (const r of (T.playerRows || [])) {
      const n = (r && r.name) || "";
      if (!n) continue;
      const sc = Math.max(nameScore(n, raw), nameScore(String(n).replace(/\d+/g, ""), raw.replace(/\d+/g, "")));
      if (sc > bs) { bs = sc; best = n; }
    }
    return bs >= 0.55 ? best : raw;
  }

  const H = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const N = (v) => (v === null || v === undefined || v === "" || Number.isNaN(v) ? "—" : String(v));
  const copyOf = (star) => TrackerCore.copyOf(star);
  const byId = (id) => document.getElementById(id);
  const fmtPct = (p) => p == null ? "—" : p < 0.01 && p > 0 ? "<0.01%" : p.toFixed(2) + "%";
  const cleanName = (s) => String(s || "").replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, "");

  // 关注牌：存名字数组；只保留当前赛季存在的棋子
  T.targets = store.get("targets", []);
  if (!Array.isArray(T.targets)) T.targets = [];
  T.auto = store.get("autoTargets", []);                // 本局自动加的：识别到「确定」的上场棋子，换局清掉
  if (!Array.isArray(T.auto)) T.auto = [];
  T.autoOff = store.get("autoOff", []);                 // 本局被手动移掉的：这一局别再自动加回来
  if (!Array.isArray(T.autoOff)) T.autoOff = [];
  T.autoOn = store.get("autoOn", true) !== false;
  T.dead = store.get("dead", []);                        // 本局已阵亡的对手（名字，已清洗）；他们的牌归零
  if (!Array.isArray(T.dead)) T.dead = [];
  T.scouts = store.get("scouts", []);
  if (!Array.isArray(T.scouts)) T.scouts = [];
  T.stageCode = Number(store.get("stageCode", 0)) || 0;
  T.debugLog = store.get("debugLog", []);
  if (!Array.isArray(T.debugLog)) T.debugLog = [];
  T.traits = store.get("traits", {});
  if (!T.traits || typeof T.traits !== "object" || Array.isArray(T.traits)) T.traits = {};
  T.avatarNames = [];                                    // 头像特征 → 玩家名（只放内存：生僻字/OCR 读不出名字时靠头像认人；重载后按同样规则重新认出，别名仍是 玩家A/玩家B…）
  const avCache = new Map();
  function avVec(s) {
    if (!s) return null;
    let v = avCache.get(s);
    if (v) return v;
    try {
      const b = atob(s); v = new Float32Array(b.length);
      for (let i = 0; i < b.length; i++) { let x = b.charCodeAt(i); if (x > 127) x -= 256; v[i] = x; }
    } catch { v = null; }
    if (avCache.size > 80) avCache.clear();
    avCache.set(s, v);
    return v;
  }
  function avCorr(a, b) { if (!a || !b || a.length !== b.length) return -1; let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s / (127 * 127); }
  const goodName = (n) => { const x = String(n || ""); return x.length >= 2 && /[一-鿿A-Za-z]/.test(x) && !/^[0-9xX×+\-_.·\s]+$/.test(x); };
  // 每帧玩家行进来先认人：头像特征相同（相似度≥0.6）就是同一个人，名字沿用已登记的那个；
  // 头像认人只用于「读不出名字的行」：生僻字玩家给稳定别名 玩家A/B…（名字恢复可读时再迁回真名）。
  // 只在玩家列表通过校验的正常帧里调用，选秀/转场/别的面板不会产生垃圾别名。
  function avatarMatch(avs) {
    const av = avVec(avs);
    if (!av) return null;
    let best = null, bs = 0;
    for (const e of T.avatarNames) { const v = avVec(e.a); if (!v) continue; const c = avCorr(av, v); if (c > bs) { bs = c; best = e; } }
    return best && bs >= 0.6 ? best : null;
  }
  function newAlias() {
    let k = T.avatarNames.length + 1, alias = "玩家" + String.fromCharCode(64 + Math.min(26, k));
    while (T.avatarNames.some((e) => e.n === alias) && k < 26) alias = "玩家" + String.fromCharCode(64 + (++k));
    return alias;
  }

  function saveTargets() {
    store.set("targets", [...new Set(T.targets)]);
    store.set("autoTargets", T.auto); store.set("autoOff", T.autoOff); store.set("autoOn", T.autoOn);
  }
  function saveScouts() { store.set("scouts", T.scouts); }
  function saveDead() { store.set("dead", T.dead); }
  const isDead = (name) => !!name && T.dead.some((d) => nameScore(d, name) >= 0.55);
  function addManual(name) {                             // 加成手动关注：跨局保留
    if (!name || !S.rosterByName[name] || T.targets.includes(name)) return;
    T.targets.push(name);
    T.auto = T.auto.filter((n) => n !== name);          // 手动选了就不再算自动
    T.autoOff = T.autoOff.filter((n) => n !== name);
  }
  function addTarget(name) { addManual(name); saveTargets(); drawTargets(); drawMine(); drawPicker(); }
  function dropTarget(name) {
    T.targets = T.targets.filter((n) => n !== name);
    T.auto = T.auto.filter((n) => n !== name);
    if (!T.autoOff.includes(name)) T.autoOff.push(name); // 手动移掉的，这一局别再自动加回来
    saveTargets(); drawTargets(); drawMine(); drawPicker();
  }
  // 关注名单 = 手动选的 + 本局自动加的；自动的排在后面，HUD 里手动选的优先
  const inMarks = (n) => T.targets.includes(n) || T.auto.includes(n);
  const markList = () => TrackerCore.mergeMarks(T.targets, T.auto);

  // ---------- DOM ----------
  function buildDom() {
    const root = document.createElement("div");
    root.id = "tk-root";
    root.innerHTML = `
      <div class="tk-top">
        <div class="tk-brand">
          <div class="tk-mark">阵</div>
          <div><h1>金铲铲记阵容</h1><p>记羁绊 · 预选阵容 · 来牌推荐</p></div>
        </div>
        <span class="tk-spacer"></span>
        <span class="tk-status" id="tk-status"><i></i>未连接</span>
        <button class="tk-btn tk-btn-sm" id="tk-debug-btn" title="数据日志 / 调试">数据日志</button>
        <button class="tk-btn tk-primary" id="tk-connect">连接游戏窗口</button>
        <button class="tk-btn" id="tk-disconnect" hidden>断开</button>
      </div>
      <div class="tk-meta">
        <span>赛季 <b id="tk-season">—</b></span>
        <span>阶段 <b id="tk-stage">—</b></span>
        <span>等级 <b id="tk-level">—</b></span>
        <span>金币 <b id="tk-gold">—</b></span>
        <span>对手已看 <b id="tk-seen">0</b> 家</span>
        <span id="tk-meta-note"></span>
      </div>
      <div class="tk-layout">
        <div class="tk-col">
        <section class="tk-panel" id="tk-fav-panel">
          <div class="tk-panel-head">
            <div><h2>常用阵容</h2><p>你用熟的阵容；按「当前羁绊 + 来牌」推荐走哪套（游戏内 HUD 同步）</p></div>
            <div class="tk-mine-side"><div class="tk-head-row"><span class="tk-mine-summary" id="tk-fav-summary"></span><button class="tk-btn tk-btn-sm" id="tk-fav-done" hidden>完成</button><button class="tk-btn tk-btn-sm" id="tk-fav-clear" hidden>清空</button></div></div>
          </div>
          <div id="tk-fav-rec" class="tk-fav-rec"></div>
          <div id="tk-fav-list" class="tk-fav-list"></div>
          <div class="tk-fav-addrow" id="tk-fav-addrow"><button class="tk-btn tk-fav-addbtn" id="tk-fav-add">＋ 添加阵容</button></div>
          <div id="tk-fav-picker" class="tk-fav-picker" hidden></div>
        </section>
        <section class="tk-panel" id="tk-mine-panel" hidden>
          <div class="tk-panel-head">
            <div><h2>我的棋子 · 关注牌</h2><p>场上认出的棋子自动进列表（标「自动」）；也可以点「添加目标牌」手动选。剩余上限 = 池子总量 − 自己持有 − 已确认对手</p></div>
            <div class="tk-mine-side">
              <label class="tk-auto-toggle" title="识别到「确定」的上场棋子时自动加进列表，换局时自动清掉"><input type="checkbox" id="tk-auto-on"> 自动关注场上棋子</label>
              <div class="tk-head-row"><span class="tk-mine-summary" id="tk-mine-summary"></span><button class="tk-btn tk-primary" id="tk-add">＋ 添加目标牌</button></div>
            </div>
          </div>
          <div id="tk-targets" class="tk-targets"></div>
          <p class="tk-mine-foot" id="tk-mine-foot"></p>
        </section>
        </div>
        <aside class="tk-panel">
          <div class="tk-panel-head">
            <div><h2>对手</h2><p id="tk-scout-summary">还没有看到对手棋盘</p></div>
            <button class="tk-btn tk-btn-sm" id="tk-clear-scouts">清空</button>
          </div>
          <div class="tk-players-title">右侧玩家 <span>已识别 / 未识别</span></div>
          <div id="tk-players" class="tk-players"></div>
                    <div id="tk-scouts" class="tk-scouts"></div>
          <p class="tk-note">手动看对手：按 <kbd>1</kbd>~<kbd>8</kbd> 或点右侧头像切到别家棋盘，会自动记下他的羁绊（左上「同羁绊 N 家」/右侧「已识别」随之更新）；看完切回自己那行。</p>
        </aside>
      </div>
      <p class="tk-foot"><b>金铲铲记阵容</b>：只记羁绊、不看棋子。常用阵容里勾几套你熟的 → 按「当前羁绊 + 来牌」推荐走哪套，游戏内 HUD 同步显示（我的羁绊 / 同羁绊几家 / 推荐 / 来牌）。只读取你本机的游戏画面，不读内存、不上传。</p>
      <div id="tk-debug" class="tk-modal" hidden>
        <div class="tk-dialog tk-debug-dialog" role="dialog" aria-modal="true" aria-labelledby="tk-debug-title">
          <div class="tk-dialog-head"><h2 id="tk-debug-title">数据日志 · 调试</h2><button class="tk-x" id="tk-debug-close" aria-label="关闭">×</button></div>
          <p class="tk-debug-note">每帧的关键识别状态（节流，最多 240 条，存本机 localStorage）：OCR、原始血条星级、sight、boardNow/sure、copies、玩家列表、对手快照。用于复现“后期/三星不识别”。</p>
          <div class="tk-debug-actions">
            <button class="tk-btn tk-btn-sm" id="tk-debug-refresh">刷新当前</button>
            <button class="tk-btn tk-btn-sm" id="tk-debug-download">下载 JSONL</button>
            <button class="tk-btn tk-btn-sm tk-danger" id="tk-debug-clear">清空日志</button>
            <span id="tk-debug-info" class="tk-debug-info"></span>
          </div>
          <pre id="tk-debug-pre" class="tk-debug-pre"></pre>
        </div>
      </div>
      <div id="tk-picker" class="tk-modal" hidden>
        <div class="tk-dialog" role="dialog" aria-modal="true" aria-labelledby="tk-dialog-title">
          <div class="tk-dialog-head"><h2 id="tk-dialog-title">添加目标牌</h2><button class="tk-x" id="tk-picker-close" aria-label="关闭">×</button></div>
          <div class="tk-import">
            <select id="tk-comp-import"><option value="">从阵容添加整队…（自己挑，不是推荐）</option></select>
            <button class="tk-btn tk-btn-sm" id="tk-import-btn">把整套棋子加入关注</button>
          </div>
          <input id="tk-search" class="tk-search" placeholder="搜索棋子名或羁绊…" autocomplete="off">
          <div id="tk-picker-list" class="tk-picker-list"></div>
          <div class="tk-dialog-foot"><span id="tk-picker-hint"></span><button class="tk-btn tk-primary" id="tk-picker-done">完成</button></div>
        </div>
      </div>`;
    document.body.appendChild(root);
    document.documentElement.classList.add("jcc-tracker-mode");
    el.root = root;
    for (const id of ["status", "connect", "disconnect", "season", "stage", "level", "gold", "seen", "meta-note",
      "debug-btn", "debug", "debug-close", "debug-pre", "debug-info", "debug-download", "debug-clear", "debug-refresh",
      "add", "targets", "mine-summary", "mine-foot", "auto-on", "players", "scout-summary", "scouts", "clear-scouts", "picker", "picker-close", "comp-import",
      "import-btn", "search", "picker-list", "picker-hint", "picker-done", "fav-summary", "fav-clear", "fav-list", "fav-rec", "fav-add", "fav-done", "fav-picker"]) {
      el[id.replace(/-(\w)/g, (_, c) => c.toUpperCase())] = byId("tk-" + id);
    }
    el.autoOn.checked = T.autoOn;
    // 常用阵容：已选行里「✕ 删除」；选择器里「＋ 添加 / ✓ 已选」切换（已选置顶+动画，滚动位置保持不动）；「完成」返回
    const toggleFav = (id, force, anchor, just) => {
      if (!id) return;
      const on = force == null ? !(T.favComps || []).includes(id) : force;
      T.favComps = on ? [...new Set([...(T.favComps || []), id])] : (T.favComps || []).filter((x) => x !== id);
      store.set("favComps", T.favComps); lastSig = "";
      if (!IS_WORKER_PAGE) try { fetch("/api/favcomps", { method: "POST", body: JSON.stringify({ favComps: T.favComps }) }).catch(() => {}); } catch (e) {}   // 用户网页：同步给服务端工作页
      if (favPickerOpen) fillPickerList(anchor, just); else drawFavList();
      drawFavRec();
    };
    el.favList.addEventListener("click", (e) => {
      const b = e.target && e.target.closest && e.target.closest(".tk-comp-del");
      if (b) toggleFav(b.getAttribute("data-id"), false);
    });
    el.favPicker.addEventListener("click", (e) => {
      const b = e.target && e.target.closest && e.target.closest(".tk-comp-pick");
      if (!b) return;
      const id = b.getAttribute("data-id");
      // 记下操作前视口顶部那张卡（不是被点的这张）的位置，重排后用它把滚动位置放回原处
      let anchor = null;
      const list = byId("tk-comp-list");
      if (list) {
        const rows = [...list.querySelectorAll(".tk-comp-row")];
        const vis = rows.filter((r) => r.offsetTop + r.offsetHeight > list.scrollTop + 1);
        const a = vis.find((r) => r.getAttribute("data-id") !== id) || vis[0];
        if (a) anchor = { id: a.getAttribute("data-id"), off: a.offsetTop - list.scrollTop, st: list.scrollTop };
      }
      const adding = !(T.favComps || []).includes(id);
      toggleFav(id, null, anchor, adding);
    });
    el.favAdd.onclick = () => { favPickerOpen = true; drawFavList(); };
    el.favDone.onclick = () => { favPickerOpen = false; drawFavList(); drawFavRec(); };
    el.favClear.onclick = () => { T.favComps = []; store.set("favComps", []); if (!IS_WORKER_PAGE) try { fetch("/api/favcomps", { method: "POST", body: JSON.stringify({ favComps: [] }) }).catch(() => {}); } catch (e) {} drawFavList(); drawFavRec(); lastSig = ""; };
    if (!IS_WORKER_PAGE) try { fetch("/api/favcomps", { method: "POST", body: JSON.stringify({ favComps: T.favComps || [] }) }).catch(() => {}); } catch (e) {}   // 用户网页启动时把常用阵容同步给工作页（工作页不上报）
    bindEvents();
  }

  function bindEvents() {
    el.connect.onclick = () => { const b = byId("btnLive"); if (b) b.click(); };
    el.disconnect.onclick = () => { const b = byId("btnStop"); if (b) b.click(); };
    el.add.onclick = () => { if (!T.ready) return; el.picker.hidden = false; drawPicker(); el.search.focus(); };
    el.pickerClose.onclick = closePicker;
    el.pickerDone.onclick = closePicker;
    el.picker.addEventListener("mousedown", (e) => { if (e.target === el.picker) closePicker(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") { if (!el.picker.hidden) closePicker(); if (el.debug && !el.debug.hidden) el.debug.hidden = true; } });
    el.debugBtn.onclick = () => { T.debugOn = true; el.debugLogStart = Date.now(); el.debug.hidden = false; refreshDebugView(); };   // 打开调试面板后才开始录制（平时不每帧构造快照）
    el.debugClose.onclick = () => { el.debug.hidden = true; };
    el.debug.addEventListener("mousedown", (e) => { if (e.target === el.debug) el.debug.hidden = true; });
    el.debugRefresh.onclick = refreshDebugView;
    el.debugClear.onclick = () => { T.debugLog = []; store.set("debugLog", []); debugSig = ""; refreshDebugView(); };
    el.debugDownload.onclick = () => {
      const text = T.debugLog.map((x) => JSON.stringify(x)).join("\n") + "\n";
      const blob = new Blob([text], { type: "application/x-ndjson" });
      const url = URL.createObjectURL(blob), d = new Date();
      const pp = (x) => String(x).padStart(2, "0");
      const a = document.createElement("a");
      a.href = url;
      a.download = `jcc-tracker-debug-${d.getFullYear()}${pp(d.getMonth() + 1)}${pp(d.getDate())}-${pp(d.getHours())}${pp(d.getMinutes())}${pp(d.getSeconds())}.jsonl`;
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000);
    };
    el.search.addEventListener("input", drawPicker);
    el.pickerList.addEventListener("click", (e) => {
      const b = e.target.closest("[data-pick]"); if (!b) return;
      const name = b.dataset.pick;
      if (inMarks(name)) dropTarget(name); else addTarget(name);
    });
    el.compImport.addEventListener("focus", fillCompSelect);
    el.importBtn.onclick = () => {
      const c = (S.comps || []).find((x) => x.id === el.compImport.value);
      if (!c) { el.pickerHint.textContent = "先选一个阵容"; return; }
      const names = (c.heroes || []).map((h) => h.name).filter((n) => S.rosterByName[n]);
      for (const n of names) addManual(n);
      saveTargets(); drawTargets(); drawPicker();
      el.pickerHint.textContent = `已加入 ${names.length} 个棋子（来自「${c.name}」）`;
    };
    el.targets.addEventListener("click", (e) => {
      const art = e.target.closest("[data-name]"); if (!art) return;
      const name = art.dataset.name, act = e.target.closest("[data-act]")?.dataset.act;
      if (act === "remove") dropTarget(name);
      else if (act === "plus") { try { addCopies(name, 1, null); } catch { /* 数据还没加载完 */ } drawTargets(); drawMine(); }
      else if (act === "minus") { try { addCopies(name, -1, null); } catch { /* 同上 */ } drawTargets(); drawMine(); }
    });
    el.autoOn.onchange = () => {
      T.autoOn = el.autoOn.checked;
      if (!T.autoOn) { T.auto = []; T.autoOff = []; autoWait = {}; autoGone = {}; }   // 关掉就清掉自动加的，手动选的留着
      saveTargets(); lastSig = ""; drawTargets(); drawMine(); drawPicker();
    };
    el.clearScouts.onclick = () => { T.scouts = []; saveScouts(); drawScouts(); drawTargets(); drawMine(); };
    el.scouts.addEventListener("click", (e) => {
      const b = e.target.closest("[data-drop]"); if (!b) return;
      T.scouts.splice(Number(b.dataset.drop), 1); saveScouts(); drawScouts(); drawTargets(); drawMine();
    });
  }

  function closePicker() { el.picker.hidden = true; el.search.value = ""; }

  // ---------- 添加目标牌弹层 ----------
  function fillCompSelect() {
    if (!el.compImport || !S.comps) return;
    if (el.compImport.options.length > 1) return;
    const list = [...S.comps].sort((a, b) => (a.avg || 9) - (b.avg || 9));
    el.compImport.innerHTML = `<option value="">从阵容添加整队…（自己挑，不是推荐）</option>` +
      list.map((c) => `<option value="${H(c.id)}">${H(c.tier || "-")} · ${H(c.name)} · 均名 ${c.avg != null ? c.avg.toFixed(2) : "-"}</option>`).join("");
  }

  function drawPicker() {
    if (!el.pickerList || el.picker.hidden) return;
    fillCompSelect();
    const query = cleanName(el.search.value || "").toLowerCase();
    const groups = new Map();
    for (const h of S.roster || []) {
      if (query && !cleanName(h.name).toLowerCase().includes(query) && !(h.traits || []).some((t) => cleanName(t).toLowerCase().includes(query))) continue;
      const c = +h.cost || 0;
      if (!groups.has(c)) groups.set(c, []);
      groups.get(c).push(h);
    }
    const html = [...groups.keys()].sort((a, b) => a - b).map((c) => `
      <div class="tk-pick-group"><div class="tk-pick-cost">${c} 费 · ${groups.get(c).length} 个</div>
        <div class="tk-pick-grid">${groups.get(c).sort((a, b) => a.name.localeCompare(b.name, "zh"))
          .map((h) => `<button class="tk-pick ${inMarks(h.name) ? "on" : ""}" data-pick="${H(h.name)}" title="${H((h.traits || []).join(" · "))}">${H(h.name)}</button>`).join("")}</div></div>`).join("");
    el.pickerList.innerHTML = html || `<div class="tk-empty"><b>没有匹配的棋子</b><span>换个关键词试试</span></div>`;
    el.pickerHint.textContent = "已选 " + markList().length + " 张关注牌" + (T.auto.length ? "（其中 " + T.auto.length + " 张是本局自动加的）" : "");
  }

  // ---------- 数据口径 ----------
  function safeReadState() { try { return readState() || {}; } catch { return {}; } }
  function poolConfig() {
    const C = S.tempo && S.tempo.C;
    return { pool: C && Array.isArray(C.pool) && C.pool.length === 5 ? C.pool : DEFAULT_POOL, odds: C && C.odds || null };
  }
  function rosterCost(h) { return +(h.cost ?? h.price ?? 0) || 0; }
  function scoutSummary() { return TrackerCore.summarizeScouts(T.scouts, S.rosterByName); }
  function ownByCost() {
    const out = {};
    for (const [n, c] of Object.entries(S.copies || {})) {
      const h = S.rosterByName[n]; if (!h) continue;
      const cost = rosterCost(h); out[cost] = (out[cost] || 0) + c;
    }
    return out;
  }
  function costKinds() {
    const out = {};
    for (const h of S.roster || []) { const c = rosterCost(h); if (c) out[c] = (out[c] || 0) + 1; }
    return out;
  }

  function metricsFor(name) {
    const h = S.rosterByName[name]; if (!h) return null;
    const cost = rosterCost(h);
    const { pool, odds } = poolConfig();
    const total = pool[cost - 1] || 0;
    const mine = S.copies[name] || 0;
    const sc = T.summary;
    const opp = sc.byName[name] || 0;
    const shopN = (S.shopNow || []).filter((n) => n === name).length;
    const remaining = Math.max(0, total - mine - opp);          // 上限：未侦察对手没有扣
    const usable = Math.max(0, remaining - shopN);                // 当前商店里的也暂时不在池子里
    const state = safeReadState();
    const level = +(state.level ?? S.lastOcr?.level ?? 0) || 0;
    const row = odds && level ? odds[Math.min(11, level)] : null;
    const tier = row ? row[cost - 1] : null;
    const costTotal = total * (T.kinds[cost] || 1);
    const m = TrackerCore.computeMetrics({
      total, mine, opp, inShop: shopN, tier, costTotal,
      costOwned: T.ownCost[cost] || 0, costConfirmed: sc.costConfirmed[cost] || 0, costShop: T.shopCost[cost] || 0,
    });
    return { h, cost, total, mine, opp, shopN, remaining: m.remaining, usable: m.usable, prob: m.probability, tier, need2: Math.max(0, 3 - mine), need3: Math.max(0, 9 - mine), seenOnly: !!(S.seenOnly && S.seenOnly[name]) };
  }

  // 连接状态下具体在哪个界面：own 自己的棋盘 / opp 看对手 / lobby 大厅 / room 房间 / other 其他
  // 注意：大厅/房间帧有时会被服务端误判成 pcOther，所以只有 pcOther 且看得到阶段或羁绊栏才算“看对手”
  function sceneOf(res, p) {
    if (p.fast) return "own";
    if (p.pcOther && (p.stage || (p.rows && p.rows.length >= 2))) return "opp";
    let text = "";
    for (const b of (res && res.boxes) || []) text += " " + (b.t || "");
    // 房间画面顶部也带「大厅」导航，所以先认房间的关键词（实测：房间语音/房间麦/招募/战备/本局自动接受匹配/铲友观战/排位失败不掉分）
    if (/房间语音|房间麦|本局自动接受匹配|铲友观战|排位失败不掉分|战备|招募|房间|邀请|房主|队伍/.test(text)) return "room";
    if (/大厅|开始游戏|商城|魔典|藏品|宝典|召唤/.test(text)) return "lobby";
    return "other";
  }

  // ---------- 渲染 ----------
  function updateHeader() {
    const live = S.live;
    const last = S.lastOcr;
    let cls = "", text = "未连接";
    if (live) {
      const sc = T.scene || "other";
      if (sc === "own") { cls = "on"; text = "已连接 · 自己的棋盘"; }
      else if (sc === "opp") { cls = "other"; text = "已连接 · 看对手棋盘"; }
      else if (sc === "lobby") { cls = "on"; text = "已连接 · 大厅"; }
      else if (sc === "room") { cls = "on"; text = "已连接 · 在房间中"; }
      else { cls = "on"; text = "已连接 · 看画面中"; }
    }
    el.status.className = "tk-status " + cls;
    el.status.innerHTML = "<i></i>" + H(text);
    el.connect.hidden = !!live;
    el.disconnect.hidden = !live;
    const st = safeReadState();
    const season = (S.game && S.game.meta && S.game.meta.season) || "—";
    const ver = (S.stats && S.stats.meta && S.stats.meta.version) || "";
    el.season.textContent = season + (ver ? " · " + ver : "");
    el.stage.textContent = N(st.stage || (T.remote && T.remote.stage) || last?.stage);
    el.level.textContent = N(st.level || (T.remote && T.remote.level) || last?.level);
    el.gold.textContent = N(st.gold || (T.remote && T.remote.gold) || last?.gold);
    el.seen.textContent = String((T.scouts || []).filter((s) => !s.loose).length);
    const { pool } = poolConfig();
    el.metaNote.className = "tk-meta-note";
    el.metaNote.textContent = "只记羁绊 · 不看棋子";
  }

  function drawTargets() {
    if (!T.ready) { el.targets.innerHTML = `<div class="tk-empty"><b>读取赛季数据中…</b><span>稍等两秒</span></div>`; return; }
    T.summary = scoutSummary();
    T.kinds = costKinds();
    T.ownCost = ownByCost();
    T.shopCost = {};
    for (const n of S.shopNow || []) { const h = S.rosterByName[n]; if (h) { const c = rosterCost(h); T.shopCost[c] = (T.shopCost[c] || 0) + 1; } }
    const marks = markList();
    if (!marks.length) {
      el.targets.innerHTML = `<div class="tk-empty"><b>还没有关注牌</b><span>先点右上角「连接游戏窗口」，再点「添加目标牌」选你想追的棋子。<br>没有连游戏也可以手动点「已有 ＋/−」并手填局面。</span><button class="tk-btn tk-primary" id="tk-empty-add">＋ 选择目标牌</button></div>`;
      const b = byId("tk-empty-add"); if (b) b.onclick = el.add.onclick;
      return;
    }
    const mb = mineBoard();
    el.targets.innerHTML = marks.map((name) => {
      const m = metricsFor(name); if (!m) return "";
      const auto = !T.targets.includes(name) && T.auto.includes(name);   // 本局自动加的：标出来，换局会清掉
      const onField = mb.names.includes(name);
      const icon = m.h.icon ? `<img src="${H(m.h.icon)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : "";
      const prob = m.prob == null ? (m.tier == null ? "—" : "0%") : fmtPct(m.prob);
      const shopNote = m.shopN ? ` · 店${m.shopN}` : "";
      return `<article class="tk-target" data-name="${H(name)}">
        <div class="tk-name">${icon}<div><strong>${H(name)}${auto ? ' <span class="tk-auto" title="识别到它在你场上，本局自动关注；换局自动清掉">自动</span>' : ""}${onField ? ' <span class="tk-field" title="现在就在你场上">场上</span>' : ""}</strong><span class="tk-cost tk-cost-${m.cost}">${m.cost} 费</span></div></div>
        <div class="tk-metric"><small>总张数</small><b>${m.total}</b></div>
        <div class="tk-metric"><small>已有${m.seenOnly ? "（估）" : ""}</small><div class="tk-own-wrap"><b>${m.mine}</b><span class="tk-stepper"><button data-act="plus" aria-label="已有加一">＋</button><button data-act="minus" aria-label="已有减一">−</button></span></div></div>
        <div class="tk-metric tk-hide-narrow"><small>对手确认</small><b>${m.opp}</b></div>
        <div class="tk-metric tk-rem"><small>剩余上限${shopNote}</small><b>${m.remaining}</b></div>
        <div class="tk-metric tk-prob"><small>每格概率</small><b title="按当前等级估算；未侦察的对手未扣">${prob}</b></div>
        <div class="tk-metric tk-gap tk-hide-mobile"><small>还差 3★</small><b>${m.need3 ? m.need3 : "够了"}</b></div>
        <button class="tk-remove" data-act="remove" title="${auto ? "本局不再自动关注它" : "从关注里移除"}" aria-label="移除 ${H(name)}">×</button>
      </article>`;
    }).join("");
  }

  // 「我的棋子」的名单和“确定/推测”口径：羁绊栏反推的名单里 sure 是确定的那部分；
  // 名单里混着备战席时，改用画面上认出来的上场棋子。看别人棋盘时画面读到的不是我的棋子，不用。
  function mineBoard() {
    const b = S.boardNow;
    let names = b && Array.isArray(b.names) ? b.names.filter((n) => S.rosterByName[n]) : [];
    let sure = new Set((b && b.sure) || []);
    let mixed = false;                                   // 名单是“上场+备战席”，还没拆开
    if (S.boardBench && !(S.lastOcr && S.lastOcr.pcOther)) {
      const field = ((S.sight && S.sight.units) || []).filter((u) => !u.bench && u.name);
      const fn = [...new Set(field.map((u) => u.name))].filter((n) => S.rosterByName[n]);
      if (fn.length) { names = fn; sure = new Set(fn); } else mixed = true;
    }
    return { names, sure, mixed };
  }
  function drawMine() {
    if (!el.mineSummary) return;
    if (!T.ready) { el.mineSummary.textContent = ""; if (el.mineFoot) el.mineFoot.textContent = ""; return; }
    if (!T.summary) { T.summary = scoutSummary(); T.kinds = costKinds(); T.ownCost = ownByCost(); T.shopCost = {}; }
    const { names, sure, mixed } = mineBoard();
    const st = safeReadState();
    const level = +(st.level ?? 0) || 0;
    const entries = Object.entries(S.copies || {}).filter(([n, c]) => c > 0 && S.rosterByName[n]);
    const total = entries.reduce((sum, [, c]) => sum + c, 0);
    if (el.mineFoot) el.mineFoot.textContent = entries.length ? `自动记账持有（含备战席/待确认）：${entries.length} 种 · ${total} 张` : "";
    if (!names.length) { el.mineSummary.textContent = ""; return; }
    const missing = level ? Math.max(0, level - names.length) : 0;
    el.mineSummary.textContent = mixed
      ? `上场+备战席 ${names.length} 个（正在拆分）`
      : `场上 ${names.length} 个 · 确定 ${sure.size}${missing ? ` · 另有 ${missing} 个未识别` : ""}`;
    if (!mixed && el.mineFoot) {
      const guesses = names.filter((n) => !sure.has(n) && !inMarks(n));
      if (guesses.length) el.mineFoot.textContent += ` · 推测在场（未加入）：${guesses.join("、")}`;
    }
  }

  function drawPlayers() {
    if (!el.players) return;
    const rows = T.playerRows || [];
    if (!rows.length) {
      el.players.innerHTML = `<div class="tk-players-empty">看自己的棋盘时，会自动读取右侧 8 个玩家名字，并标出是否已看过/识别过他的棋盘。</div>`;
      return;
    }
    const mineInfo = myPowerInfo();
    el.players.innerHTML = rows.map((r) => {
      const dead = isDead(r.name);
      const ld = dead ? null : traitLead(r.name);
      const hit = !dead && (T.remote ? !!ld : playerKnown(r.name));   // 被动展示模式：有羁绊记录就算已识别
      const stale = !!(ld && ld.stale);                               // 上一轮观测的：保留数据，状态显示「未更新」
      // 对每家的胜率倾向：用对手最近一次快照的棋子张数（推星级）+ 羁绊；没侦察过就标未侦察
      let win = "";
      if (!dead && mineInfo) {
        const wr = winRateFor(r.name);
        win = wr ? ` <span class="tk-player-win" title="粗估：我方战力 ${wr.myPower} · 对手战力 ${wr.oppPower}（只看侦察到的棋子/羁绊，不含对手等级/装备/海克斯；仅供参考）">胜率 ~${Math.round(wr.p * 100)}%</span>`
                 : ` <span class="tk-player-win unknown" title="还没看过他的棋盘，无法估胜率">胜率 未侦察</span>`;
      }
      let sub = "";
      if (ld && ld.rows.length) {
        const t3 = ld.rows.slice(0, 3).map((x) => `${H(x.t)} ${x.n}`).join(" · ");
        const est = ld.est ? (() => {
          const lv = ld.est.level || (ld.est.confident ? "high" : "low");
          const tip = `覆盖率 ${Math.round(ld.est.share * 100)}% · 领先第二名 ${Math.round(ld.est.gap * 100)}% · 置信度 ${lv === "high" ? "高" : lv === "mid" ? "中" : "低"}`;
          if (lv === "high") return ` · <span class="tk-player-est" title="${tip}">预估 ${H(ld.est.name)}</span>`;
          return ` · <span class="tk-player-est" title="${tip}">${lv === "mid" ? "预估~" : "预估?"} ${H(ld.est.name)} ${Math.round(ld.est.share * 100)}%</span>`;
        })() : "";
        sub = `<span class="tk-player-traits">${t3}${est}</span>`;
      }
      return `<span class="tk-player${dead ? " dead" : hit ? (stale ? " stale" : " ok") : ""}"><span class="tk-player-name">${H(r.name)}</span><span class="tk-player-tag">${dead ? "已阵亡" : hit ? (stale ? "未更新" : "已识别") : "未识别"}</span>${win}${sub}</span>`;
    }).join("");
  }

  function drawScouts() {
    const sc = scoutSummary(); T.summary = sc;
    el.scoutSummary.textContent = sc.seen
      ? `已看 ${sc.seen} 家 · 已确认 ${sc.confirmed} 张 · 未确认 ${sc.unknownCopies} 张`
      : "还没有看到对手棋盘";
    if (!T.scouts.length) {
      el.scouts.innerHTML = `<div class="tk-scout-empty">还没看到对手。<br>按 <b>1~8</b> 或点右侧头像去看别家棋盘，工具会自动记下。只看自己的画面时，别人的牌只能按“没拿”算。</div>`;
      return;
    }
    // 已归属的在前（新的在前），没认出来在看谁的灰掉放后面
    const order = T.scouts.map((s, i) => ({ s, i })).sort((a, b) => (a.s.loose ? 1 : 0) - (b.s.loose ? 1 : 0) || (b.s.ts || 0) - (a.s.ts || 0));
    el.scouts.innerHTML = order.map(({ s, i }) => {
      const entries = Object.entries(s.counts || {});
      const chips = entries.length ? entries.map(([n, c]) => `<span class="tk-chip">${H(n)} <b>${c}</b></span>`).join("") : `<span class="tk-scout-unknown">没有能确认的棋子</span>`;
      const unknown = (s.unknownField || 0) + (s.unknownBench || 0)
        ? `<div class="tk-scout-unknown">未确认：上阵 ${s.unknownField || 0} 个、备战席 ${s.unknownBench || 0} 个（约 ${s.unknownCopies || 0} 张，不计入剩余）</div>` : "";
      const when = s.ts ? new Date(s.ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : "";
      const trs = (Array.isArray(s.traits) && s.traits.length) ? s.traits : ((traitEntry(s.playerName) || {}).rows || []);
      const est = trs.length ? TrackerCore.estimateComp(trs, allCompsForEst()) : null;
      const estTier = (e) => (e.level || (e.confident ? "high" : "low"));
      const estTip = (e) => `覆盖率 ${Math.round(e.share * 100)}% · 领先第二名 ${Math.round(e.gap * 100)}% · 置信度 ${estTier(e) === "high" ? "高" : estTier(e) === "mid" ? "中" : "低"}`;
      const traitHtml = trs.length ? `<div class="tk-scout-traits">${trs.slice(0, 10).map((x) => `<span class="tk-tchip">${H(x.t)} <b>${x.n}</b></span>`).join("")}${est ? `<span class="tk-est" title="${estTip(est)}">${estTier(est) === "high" ? "预估" : estTier(est) === "mid" ? "预估~" : "预估?"} ${H(est.name)} ${Math.round(est.share * 100)}%</span>` : ""}</div>` : "";
      const title = s.loose ? "没认出来在看谁 · 不计入剩余" : "对手 · " + H(s.playerName || "");
      return `<div class="tk-scout${s.loose ? " loose" : ""}">
        <div class="tk-scout-head"><b>${title}</b><small>${H(s.round || "")} ${when}</small><button class="tk-scout-del" data-drop="${i}" title="删除这个对手记录" aria-label="删除这个对手记录">×</button></div>
        <div class="tk-chipline">${chips}</div>${traitHtml}${unknown}
      </div>`;
    }).join("") + (sc.loose ? `<p class="tk-scout-loose-note">灰掉的是没认出来在看谁的观察，没计入剩余。右侧玩家列表读到名字后会自动对上；一直对不上多半是那一行被挡住了。</p>` : "");
  }

  // ---------- 数据日志（调试） ----------
  let debugSig = "", debugAt = 0, dbgViewAt = 0, debugSavedAt = 0;
  function debugSnapshot(res, p) {
    p = p || S.lastOcr || null;
    const st = safeReadState();
    const sight = (S.sight && S.sight.units) || [];
    const ru = (res && res.units) || [];
    const stars = {};
    for (const u of ru) { const k = "s" + (u.star || 0); stars[k] = (stars[k] || 0) + 1; }
    const top2 = (u) => { const sx = u.s || {}; return Object.keys(sx).sort((a, b) => sx[b] - sx[a]).slice(0, 2); };
    return {
      t: Date.now(),
      stage: st.stage || (p && p.stage) || null, level: st.level ?? null, gold: st.gold ?? null,
      ocr: p ? { fast: !!p.fast, pcOther: !!p.pcOther, stage: p.stage || null, rows: (p.rows || []).length, boxes: (p.boxes || []).length, shop: (p.shop || []).map((x) => x.name), hexes: (p.hexes || []).length } : null,
      rawUnits: ru.map((u) => ({ star: u.star || 0, bench: !!u.bench, x: Math.round(u.x), y: Math.round(u.y), top: top2(u) })),
      stars, sight: sight.map((u) => ({ name: u.name || null, star: u.star || 0, bench: !!u.bench })),
      board: S.boardNow ? { names: S.boardNow.names || [], sure: S.boardNow.sure || [], full: !!S.boardNow.full,
        bench: !!S.boardBench, dev: S.boardDev ?? null, size: S.boardSize ?? null, infer: !!S.boardNow } : null,
      copies: S.copies || {}, seenOnly: S.seenOnly ? Object.keys(S.seenOnly) : [],
      targets: markList(), autoTargets: T.auto.slice(), playerRows: T.playerRows || [], traits: T.traits || {}, lastInGameAt: T.lastInGameAt || 0, scene: T.scene || null,
      net: netLast ? { ms: netLast.ms, status: netLast.status, n: netCount } : null, scout: T.lastScout || null, dead: T.dead.slice(),
      scouts: (T.scouts || []).map((s) => ({ name: s.playerName || "", loose: !!s.loose, src: s.src || null, round: s.round || null, ts: s.ts || 0, counts: s.counts || {}, unknown: s.unknownCopies || 0 })),
    };
  }
  function recordDebug(res, p) {
    if (!T.debugOn && !(el.debug && !el.debug.hidden)) return;   // 调试面板没打开：不记录（省掉每帧 debugSnapshot + JSON.stringify）
    try {
      const snap = debugSnapshot(res, p);
      const sig = JSON.stringify([snap.stage, snap.level, snap.gold, snap.ocr, snap.rawUnits, snap.stars, snap.sight, snap.board, snap.copies, snap.targets, snap.playerRows, snap.scouts]);
      const now = Date.now();
      if (sig === debugSig && now - debugAt < 3000) return;
      T.debugLog.push(snap);
      while (T.debugLog.length > 240) T.debugLog.shift();
      if (now - debugSavedAt > 8000) { debugSavedAt = now; store.set("debugLog", T.debugLog); }   // localStorage 落盘节流到 8 秒（之前每次变化都整包写 240 条）
      debugSig = sig; debugAt = now;
    } catch { /* 调试日志不能影响主流程 */ }
  }
  function refreshDebugView() {
    if (!el.debugPre || el.debug.hidden) return;
    const now = debugSnapshot(null, S.lastOcr);
    el.debugPre.textContent = JSON.stringify({ now, count: T.debugLog.length, log: T.debugLog.slice(-80) }, null, 2);
    let kb = 0; try { kb = Math.round(JSON.stringify(T.debugLog).length / 1024); } catch {}
    el.debugInfo.textContent = `${T.debugLog.length} 条 · ${kb} KB`;
    dbgViewAt = Date.now();
  }

  let lastSig = "";
  let favBuilt = false;
  let favPickerOpen = false;                         // 点「添加阵容」→ 进入全部阵容预览挑选；点「完成」返回
  function render() {
    if (!el.root) return;
    try { updateHeader(); } catch (e) { console.warn("[tracker] header", e); }
    if (el.debug && !el.debug.hidden && Date.now() - dbgViewAt > 800) refreshDebugView();
    if (!T.ready) { if (!lastSig) { lastSig = "loading"; drawTargets(); } return; }
    if (!favBuilt) { favBuilt = true; drawFavList(); }
    drawFavRec();
    let sig = "";
    try {
      sig = JSON.stringify([markList(), S.copies, T.scouts.map((s) => [s.playerName, s.round, s.ts, s.counts, s.unknownCopies]),
        S.shopNow, safeReadState().stage, safeReadState().level, T.summary?.seen]);
    } catch { sig = String(Date.now()); }
    if (sig === lastSig) return;
    lastSig = sig;
    drawPlayers(); drawScouts();        // 关注牌/账本面板已关掉，不再重画（省 DOM）
  }

  // ---------- 我的棋子自动进关注 ----------
  const AUTO_HOLD_MS = 1500, AUTO_GAP_MS = 1000;
  let autoWait = {}, autoGone = {};
  const AUTO_DROP_MS = 8000;                              // 自动关注的棋子不在棋盘上了：连续 8 秒、至少 5 帧才移出
  // 这一帧「确定」的上场棋子（和「我的棋子」卡片上的“确定”同一口径）
  function sureFieldNames() {
    const m = mineBoard();
    if (m.mixed) return [];                              // 上场和备战席还没拆开，先不加
    return [...m.sure].filter((n) => S.rosterByName[n]);
  }
  function syncAutoMarks() {
    if (!T.ready || !T.autoOn) { autoWait = {}; autoGone = {}; return; }
    const hold = S.live ? AUTO_HOLD_MS : 0;              // 实时画面要稳定一会儿；单张截图直接加
    const r = TrackerCore.autoMarkStep(autoWait, sureFieldNames(), [...T.targets, ...T.auto, ...T.autoOff], Date.now(), hold, AUTO_GAP_MS);
    autoWait = r.state;
    let changed = false;
    for (const n of r.add) if (!T.auto.includes(n)) { T.auto.push(n); changed = true; }
    // 攒着的自动关注要跟着棋盘走：认出的上场棋子和反推名单里都没它了（卖了、换下了），才移出
    const b = S.boardNow, mb = mineBoard();
    if (T.auto.length && b && !mb.mixed && mb.names.length && !(S.boardDev > 0)) {
      const d = TrackerCore.autoMarkDrop(autoGone, [...mb.names, ...(b.names || [])], T.auto, Date.now(), AUTO_DROP_MS, 5);
      autoGone = d.state;
      if (d.drop.length) { T.auto = T.auto.filter((n) => !d.drop.includes(n)); changed = true; }
    } else if (!b || mb.mixed || !mb.names.length) autoGone = {};   // 这一帧没读到棋盘：不算缺席
    if (!changed) return;
    saveTargets(); lastSig = "";
  }

  // 打完一把：清空整张「我的棋子·关注牌」（自动 + 手动）、对手快照、羁绊、阵亡 + 账本/已有（app.newGame()）
  function endGameClear() {
    const hadScouts = T.scouts.length, hadTraits = Object.keys(T.traits).length;
    T.targets = []; T.auto = []; T.autoOff = []; saveTargets();
    if (hadScouts) { T.scouts = []; saveScouts(); }
    if (hadTraits) { T.traits = {}; saveTraits(true); }
    if (T.dead.length) { T.dead = []; saveDead(); }
    T.avatarNames = [];
    autoWait = {}; autoGone = {}; deadSeen = {};
    T.playerRows = [];
    T.mineTraits = [];
    T.shopSeen = {};
    T.lastScout = null; T.lastInGameAt = 0;
    if (T.stageCode) { T.stageCode = 0; T.stageState = null; store.set("stageCode", 0); }
    try { if (typeof newGame === "function") newGame(); } catch (e) { console.warn("[tracker] newGame", e); }
    lastSig = "";
  }

  // ---------- 看对手时自动记 ----------
  function noteStage(stage) {
    const m = /^(\d+)\s*[-—]\s*(\d+)$/.exec(String(stage || "").trim()); if (!m) return;
    const code = +m[1] * 10 + +m[2];
    // 读错一位（3-2 读成 7-2）不能当成“推进后又回退 = 换局”：变大要连续 3 帧才认，变小要连续 5 帧且满 1.5 秒
    const r = TrackerCore.stageTick(T.stageState || (T.stageCode ? { code: T.stageCode } : null), code, Date.now());
    T.stageState = r.state;
    if (r.code !== T.stageCode) { T.stageCode = r.code; store.set("stageCode", r.code); }
    if (!r.reset) return;
    // 新的一局：对手快照和自动加的关注牌清掉，手动选的留着
    if (T.scouts.length) { T.scouts = []; saveScouts(); }
    if (Object.keys(T.traits).length) { T.traits = {}; saveTraits(); }
    T.avatarNames = [];
    autoWait = {}; autoGone = {}; deadSeen = {};
    T.playerRows = [];
    if (T.dead.length) { T.dead = []; saveDead(); }
    if (T.targets.length || T.auto.length || T.autoOff.length) { T.targets = []; T.auto = []; T.autoOff = []; saveTargets(); lastSig = ""; }
    try { if (typeof newGame === "function") newGame(); } catch (e) { }
  }

  function guessPlayerName(p) {
    let best = null;
    for (const b of (p.boxes || [])) {
      if (b.used) continue;
      const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
      if (cx < 0.18 || cx > 0.36 || cy < 0.40 || cy > 0.53) continue;
      const t = cleanName(b.t);
      if (t.length < 2 || t.length > 10) continue;
      if (!best || (b.c || 0) > best.c) best = { t, c: b.c || 0 };
    }
    return best ? best.t : "";
  }

  // 这一帧在看谁：① 服务端认出的“正在看第几行”（眼睛图标）→ 那一行的名字；② 棋盘上的名字牌，且能在右侧列表里对上。
  // 都读不出就是“不知道在看谁”。只认右侧列表里有的名字，免得把 OCR 乱码当成一个新玩家。
  function scoutPlayerName(res, p) {
    const rows = Array.isArray(res.players) ? res.players : [];
    if (Number.isInteger(res.viewing)) {
      const row = rows.find((r) => r.i === res.viewing);
      if (row && row.dead) return { name: "", src: "dead" };
      if (row && row.name) return { name: row.name, src: "eye" };
    }
    const banner = guessPlayerName(p);
    if (banner) {
      const hit = rows.map((r) => r.name).filter(Boolean).find((n) => nameScore(n, banner) >= 0.55);
      if (hit) return { name: hit, src: "banner" };
    }
    return { name: "", src: "none" };
  }

  // ---------- 羁绊：看对手时从羁绊栏读到的，按玩家名存 ----------
  let traitsSaveAt = 0;
  function saveTraits(force) { const now = Date.now(); if (!force && now - traitsSaveAt < 4000) return; traitsSaveAt = now; store.set("traits", T.traits); }   // 看对手时每帧都会记羁绊：localStorage 写入节流到 4 秒一次（内存里即时生效）
  function compactTraits(rows) {                    // BoardReader 的 {trait,count,min} → {t,n}，按人数从多到少
    const out = [];
    for (const r of rows || []) {
      if (!r || !r.trait) continue;
      const n = r.count != null ? +r.count : (r.min != null ? +r.min : 0);
      if (n > 0) out.push({ t: String(r.trait), n });
    }
    return out.sort((a, b) => b.n - a.n).slice(0, 16);
  }
  // ---------- 预选常用阵容 → 来牌推荐 ----------
  function favComps() { const all = allComps(); return (T.favComps || []).map((id) => all.find((c) => c.id === id)).filter(Boolean); }
  function favRec() {
    const comps = favComps(); if (!comps.length) return null;
    const list = TrackerCore.recommendComps(T.mineTraits || [], S.shopNow || [], T.shopSeen || {}, comps);
    return list.length ? { list, top: list[0] } : null;
  }
  // 头像/装备图标（本地 /data/hero_icons、/data/icons；找不到就退回 roster 的远程 icon / 文字占位）
  function heroIconOf(name) {
    const b = (T.heroIcons || {})[name];
    if (b) return encodeURI("/data/hero_icons/" + b);
    const h = S.rosterByName && S.rosterByName[name];
    return (h && h.icon) || "";
  }
  function itemIconOf(name) {
    const it = ((S.game && S.game.items) || []).find((x) => x && x.name === name);
    return it && it.id ? "/data/icons/" + it.id + ".png" : "";
  }
  // 一行一套阵容（dataj 风格）：标题+统计 + 棋子头像（下面 3 件装备）+ 右侧按钮（已选→删除；选择器→添加/移除）
  function compRowHtml(c, mode) {
    const hs = (c.heroes || []).map((h) => (typeof h === "string" ? { name: h } : h)).filter((h) => h && h.name);
    const items = c.items || {};
    const heroHtml = hs.map((h) => {
      const ic = heroIconOf(h.name);
      const its = (items[h.name] || []).slice(0, 3).map((it) => { const u = itemIconOf(it); return u ? `<img class="tk-hi-item" src="${u}" alt="" title="${H(it)}">` : ""; }).join("");
      const face = ic ? `<img class="tk-hi-img" src="${ic}" alt="${H(h.name)}" loading="lazy" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.style.display='flex'">` : "";
      const ph = `<span class="tk-hi-ph"${ic ? ' style="display:none"' : ""}>${H([...String(h.name)][0] || "?")}</span>`;
      return `<div class="tk-hi" title="${H(h.name)}"><div class="tk-hi-face">${face}${ph}</div><div class="tk-hi-name">${H(h.name)}</div>${its ? `<div class="tk-hi-items">${its}</div>` : ""}</div>`;
    }).join("");
    const stats = [];
    if (c.avg != null) stats.push("平均名次 " + (+c.avg).toFixed(2));
    if (c.top4 != null) stats.push("前四 " + (+c.top4).toFixed(1) + "%");
    if (c.win != null) stats.push("吃鸡 " + (+c.win).toFixed(1) + "%");
    if (c.sample != null) stats.push(c.sample + " 场");
    if (!stats.length && c.source) stats.push("来源 " + c.source);
    const on = (T.favComps || []).includes(c.id);
    const btn = mode === "picker"
      ? `<button class="tk-comp-pick${on ? " on" : ""}" data-id="${H(c.id)}">${on ? "✓ 已选（点击移除）" : "＋ 添加"}</button>`
      : `<button class="tk-comp-del" data-id="${H(c.id)}" title="从常用阵容里删除这套">✕ 删除</button>`;
    return `<div class="tk-comp-row${on ? " on" : ""}" data-id="${H(c.id)}">
      <div class="tk-comp-head"><b class="tk-comp-name">${H(c.name)}</b>${c.tier ? `<span class="tk-comp-tier">${H(c.tier)}</span>` : ""}<span class="tk-comp-stat">${H(stats.join(" · "))}</span><span class="tk-comp-sp"></span>${btn}</div>
      <div class="tk-comp-heroes">${heroHtml || `<span class="tk-fav-hint">（这套没有棋子名单）</span>`}</div>
    </div>`;
  }
  // ---------- 选择器（添加阵容）：工具条（搜索/羁绊/英雄/强度）+ 已选置顶 + 保持滚动位置 ----------
  const favFilter = { q: "", trait: "", hero: "", tier: "" };
  const compTs = (c) => (c.traits || []).map((t) => (typeof t === "string" ? t : (t && (t.t || t.name)) || "")).filter(Boolean);
  const compHs = (c) => (c.heroes || []).map((h) => (typeof h === "string" ? h : h && h.name)).filter(Boolean);
  function pickerShellHtml() {
    const all = allComps();
    const traits = [...new Set(all.flatMap(compTs))].sort((a, b) => a.localeCompare(b, "zh"));
    const heroes = [...new Set(all.flatMap(compHs))].sort((a, b) => a.localeCompare(b, "zh"));
    const tiers = [...new Set(all.map((c) => String(c.tier || "")))].filter(Boolean).sort();
    return `<div class="tk-fav-tools">
      <input id="tk-fav-q" class="tk-fav-q" placeholder="搜索阵容名 / 棋子名 / 羁绊…" value="${H(favFilter.q)}" autocomplete="off">
      <select id="tk-fav-ftrait" class="tk-fav-sel" title="按羁绊筛选"><option value="">羁绊：全部</option>${traits.map((t) => `<option value="${H(t)}"${favFilter.trait === t ? " selected" : ""}>${H(t)}</option>`).join("")}</select>
      <select id="tk-fav-fhero" class="tk-fav-sel" title="按英雄筛选"><option value="">英雄：全部</option>${heroes.map((t) => `<option value="${H(t)}"${favFilter.hero === t ? " selected" : ""}>${H(t)}</option>`).join("")}</select>
      <select id="tk-fav-ftier" class="tk-fav-sel" title="按强度（评级）筛选"><option value="">强度：全部</option>${tiers.map((t) => `<option value="${H(t)}"${favFilter.tier === t ? " selected" : ""}>${H(t)} 级</option>`).join("")}<option value="__none"${favFilter.tier === "__none" ? " selected" : ""}>无评级</option></select>
      <span class="tk-fav-count" id="tk-fav-count"></span>
      <button class="tk-btn tk-btn-sm tk-fav-topbtn" id="tk-fav-top" hidden>↑ 回到置顶</button>
    </div>
    <div class="tk-comp-list" id="tk-comp-list"></div>`;
  }
  function ensurePicker() {
    if (el.favPicker._built) return;
    el.favPicker._built = true;
    el.favPicker.innerHTML = pickerShellHtml();
    const q = byId("tk-fav-q"), ft = byId("tk-fav-ftrait"), fh = byId("tk-fav-fhero"), fr = byId("tk-fav-ftier"), top = byId("tk-fav-top"), list = byId("tk-comp-list");
    const re = () => { fillPickerList(); };     // 筛选变了：列表重画、回到顶部
    q.addEventListener("input", () => { favFilter.q = q.value.trim(); re(); });
    ft.addEventListener("change", () => { favFilter.trait = ft.value; re(); });
    fh.addEventListener("change", () => { favFilter.hero = fh.value; re(); });
    fr.addEventListener("change", () => { favFilter.tier = fr.value; re(); });
    top.addEventListener("click", () => list.scrollTo({ top: 0, behavior: "smooth" }));
    list.addEventListener("scroll", () => { top.hidden = list.scrollTop <= 4; });
  }
  function fillPickerList(anchor, justId) {
    const list = byId("tk-comp-list"); if (!list) return;
    const all = allComps(), fav = T.favComps || [], f = favFilter;
    const match = (c) => {
      if (f.trait && !compTs(c).includes(f.trait)) return false;
      if (f.hero && !compHs(c).includes(f.hero)) return false;
      if (f.tier === "__none") { if (c.tier) return false; } else if (f.tier && String(c.tier || "") !== f.tier) return false;
      if (f.q) { const q = f.q.toLowerCase(); const hay = (c.name + " " + compHs(c).join(" ") + " " + compTs(c).join(" ")).toLowerCase(); if (!hay.includes(q)) return false; }
      return true;
    };
    const shown = all.filter(match);
    const ordered = [...shown.filter((c) => fav.includes(c.id)), ...shown.filter((c) => !fav.includes(c.id))];   // 已选（置顶）排前面
    list.innerHTML = ordered.length ? ordered.map((c) => compRowHtml(c, "picker")).join("") : `<div class="tk-fav-hint" style="padding:14px 4px">没有符合条件的阵容，换个筛选试试</div>`;
    const cnt = byId("tk-fav-count"); if (cnt) cnt.textContent = `显示 ${shown.length} / ${all.length} 套 · 已选 ${fav.length} 套`;
    el.favSummary.textContent = "已选 " + fav.length + " 套";
    // 滚动位置保持：以操作前视口顶部那张（不是被点的）为锚点，重排后放回同一位置
    if (anchor) {
      let row = null; try { row = list.querySelector(`.tk-comp-row[data-id="${CSS.escape(anchor.id)}"]`); } catch (e) { row = null; }
      list.scrollTop = row ? Math.max(0, row.offsetTop - anchor.off) : anchor.st;
    }
    if (justId) { let row = null; try { row = list.querySelector(`.tk-comp-row[data-id="${CSS.escape(justId)}"]`); } catch (e) {} if (row) row.classList.add("tk-pin"); }
    const top = byId("tk-fav-top"); if (top) top.hidden = list.scrollTop <= 4;
  }
  function drawFavList() {
    if (!el.favList) return;
    const chosen = favComps(), fav = T.favComps || [], pick = !!favPickerOpen;
    el.favList.hidden = pick;
    el.favPicker.hidden = !pick;
    el.favAdd.hidden = pick;
    el.favDone.hidden = !pick;
    el.favClear.hidden = pick || !fav.length;
    el.favRec.hidden = pick || !fav.length;
    if (pick) { ensurePicker(); fillPickerList(); }
    else {
      el.favList.innerHTML = chosen.map((c) => compRowHtml(c, "fav")).join("");
      el.favSummary.textContent = fav.length ? ("常用 " + fav.length + " 套") : "";
    }
  }
  function drawFavRec() {
    if (!el.favRec) return;
    const chosen = favComps();
    let html = "";
    if (chosen.length) {
      const rec = favRec();
      if (rec && rec.top.score > 0.02) {
        const t = rec.top;
        html = `<div class="tk-fav-top"><b>推荐走：${H(t.name)}</b><span class="tk-fav-score">契合 ${Math.round(t.score * 100)}%</span></div>`
          + `<div class="tk-fav-why">羁绊契合 ${Math.round(t.fitTrait * 100)}%${t.shopHits.length ? " · 当前来牌：" + H(t.shopHits.join("、")) : ""}${t.seenHits ? " · 本局刷到过 " + t.seenHits + " 个" : ""}${rec.list.length > 1 ? " · 其他：" + rec.list.slice(1, 4).map((x) => H(x.name) + " " + Math.round(x.score * 100) + "%").join(" / ") : ""}</div>`;
        if (isEarlyStage()) {
          const cc = confirmedCompCounts(); const n = cc[t.name] || 0;
          if (n >= 2) {
            const alt = (rec.list || []).find((x) => x.name !== t.name && (cc[x.name] || 0) < n && x.score > 0.02);
            html += `<div class="tk-fav-warn">⚠ 外面有 ${n} 家也在走「${H(t.name)}」，前期建议转：${alt ? "「" + H(alt.name) + "」" : "考虑换一套预选阵容"}</div>`;
          }
        }
      } else html = `<div class="tk-fav-hint">还没有足够信号：看到你的羁绊 / 商店来牌后会推荐走哪套</div>`;
    }
    if (el.favRec._h !== html) { el.favRec._h = html; el.favRec.innerHTML = html; }
  }
  function traitEntry(name) {                        // 玩家 → 最近一次看到的羁绊（名字差一两个字也认）
    let best = null, bestFresh = -1, bestTs = -1, bestSc = 0;
    const cr = currentRound();
    for (const [n, v] of Object.entries(T.traits || {})) {
      if (!v || !Array.isArray(v.rows)) continue;
      let sc = n === name ? 1 : nameScore(n, name);
      if (sc < 0.55) {   // 容错：去数字后相似 / 一方包含另一方（特琳.47 ↔ 几特琳呐呐呐、美鱼 ↔ 羡鱼不行但包含可以）
        const a1 = String(n || "").replace(/\d+/g, ""), b1 = String(name || "").replace(/\d+/g, "");
        sc = Math.max(sc, nameScore(a1, b1));
        if (Math.min(a1.length, b1.length) >= 2 && (a1.includes(b1) || b1.includes(a1))) sc = Math.max(sc, 0.56);
        if (a1.includes(b1) || b1.includes(a1)) { /* keep */ }
      }
      if (sc < 0.55) continue;
      // 同一个人的多条名字变体：优先当前回合看到的，其次最近看到的，最后才比名字相似度（旧逻辑只比相似度，会拿 2-4 的旧记录盖掉 3-2 的新记录）
      const fresh = cr && normRound(v.round) === cr ? 1 : 0, ts = v.ts || 0;
      if (fresh > bestFresh || (fresh === bestFresh && (ts > bestTs || (ts === bestTs && sc > bestSc)))) {
        best = v; bestFresh = fresh; bestTs = ts; bestSc = sc;
      }
    }
    return best;
  }
  function memoryTraits(name, rows, round) {
    if (!name || !rows || rows.length < 2) return;
    const rs = compactTraits(rows);
    if (!rs.length) return;
    let key = canonicalPlayerName(name);   // 先用右侧玩家列表归一化：OCR 名字变体（五费卡四月/贵卡四月/费卡四月…）统一成同一个人
    if (key === name) {                    // 列表里没有可对上的（或第一帧）：再退回按已有 key 合并
      for (const k of Object.keys(T.traits || {})) {
        if (k === name) continue;
        if (nameScore(k, name) >= 0.72 || (Math.min(k.length, name.length) >= 3 && (k.includes(name) || name.includes(k)))) { key = k; break; }
      }
    }
    T.traits[key] = { ts: Date.now(), round: round || "", rows: rs };
    saveTraits();
  }
  function allComps() {                              // 33 套数据站阵容 + 攻略站补充（comps_extra.json）
    return (S.comps || []).concat(Array.isArray(S.compsExtra) ? S.compsExtra : []);
  }
  function allCompsForEst() {                        // 预估用：清洗合并后的阵容库（近似阵容只留代表）；没有就用全量
    return Array.isArray(S.compsMerged) && S.compsMerged.length ? S.compsMerged : allComps();
  }
  function currentRound() {                          // 当前回合（如 3-2）：服务端 state / 表单 / 最新 OCR 里取
    let st = (T.remote && T.remote.stage) || "";
    if (!st) { try { st = safeReadState().stage || (S.lastOcr && S.lastOcr.stage) || ""; } catch (e) {} }
    const m = /^(\d+)\s*[-—]\s*(\d+)/.exec(String(st || "").trim());
    return m ? (m[1] + "-" + m[2]) : "";
  }
  function normRound(r) {
    const m = /^(\d+)\s*[-—]\s*(\d+)/.exec(String(r || "").trim());
    return m ? (m[1] + "-" + m[2]) : String(r || "").trim();
  }
  function traitLead(name) {                          // { rows, top:{t,n}, est:{...}|null }
    const e = traitEntry(name);
    if (!e || !e.rows || !e.rows.length) return null;
    // 过了一个新回合：上一轮观测的羁绊继续保留显示，但标记 stale（状态显示「未更新」、颜色变灰）；这一轮再看过一次才恢复「已识别」
    const cr = currentRound();
    const stale = !!(cr && normRound(e.round) !== cr);
    return { rows: e.rows, top: TrackerCore.highestTrait(e.rows), est: TrackerCore.estimateComp(e.rows, allCompsForEst()), confirm: TrackerCore.confirmComp(e.rows, allCompsForEst()), stale };
  }
  // 我方战力（场上棋子；星级按 S.copies 张数推；装备取 S.equipped；羁绊按场上棋子的 traits 人数）
  function myPowerInfo() {
    const mb = mineBoard();
    if (mb.mixed || !mb.names || !mb.names.length) return null;
    const units = mb.names.map((n) => { const h = S.rosterByName[n]; const c = (S.copies || {})[n] || 0; return h ? { cost: rosterCost(h), star: c >= 9 ? 3 : c >= 3 ? 2 : 1, items: ((S.equipped || {})[n] || []).length } : null; }).filter(Boolean);
    const tc = {};
    for (const n of mb.names) for (const t of ((S.rosterByName[n] || {}).traits || [])) tc[t] = (tc[t] || 0) + 1;
    return { power: TrackerCore.powerScore(units, Object.entries(tc).map(([t, n]) => ({ t, n }))) };
  }
  // 对某个玩家的粗估胜率：用他最近一次侦察快照的棋子张数（推星级）+ 羁绊；没侦察过 → null
  function winRateFor(name) {
    const me = myPowerInfo();
    if (!me) return null;
    const sc = (T.scouts || []).filter((x) => !x.loose && x.playerName && nameScore(x.playerName, name) >= 0.55).sort((a, b) => (b.ts || 0) - (a.ts || 0))[0];
    const us = sc && sc.counts ? Object.entries(sc.counts).map(([n, c]) => { const h = S.rosterByName[n]; return h ? { cost: rosterCost(h), star: c >= 9 ? 3 : c >= 3 ? 2 : 1, items: 0 } : null; }).filter(Boolean) : [];
    if (!sc || !us.length) return null;
    const trs = (Array.isArray(sc.traits) && sc.traits.length) ? sc.traits : ((traitEntry(name) || {}).rows || []);
    const oppPower = TrackerCore.powerScore(us, trs);
    const p = TrackerCore.winProb(me.power, oppPower);
    return p == null ? null : { p, oppPower, myPower: me.power };
  }

  const snapQuality = (x) => { let n = x.unknownCopies || 0; for (const c of Object.values(x.counts || {})) n += c; return n; };

  // 右侧玩家列表读到后，核对手里的对手快照：名字对不上的（OCR 乱码、读不出名字、列表里已经没这个人）先不计入剩余；
  // 同一个人的多条只留最完整的一条。列表读全了才动（至少 5 个名字），免得列表被挡住时误伤。
  function reconcileScouts() {
    const names = (T.playerRows || []).map((r) => r.name).filter(Boolean);
    if (names.length < 5 || !T.scouts.length) return;
    const inList = (n) => !!n && names.some((x) => nameScore(x, n) >= 0.55);
    let changed = false;
    const keep = [];
    for (const s of T.scouts) {
      const loose = !inList(s.playerName);
      if (loose !== !!s.loose) { s.loose = loose; changed = true; }
      if (loose) { keep.push(s); continue; }
      const dup = keep.findIndex((k) => !k.loose && k.playerName && nameScore(k.playerName, s.playerName) >= 0.55);
      if (dup < 0) { keep.push(s); continue; }
      // 同一个人有两条：留更完整的；一样完整留新的
      const a = snapQuality(s), b = snapQuality(keep[dup]);
      if (a > b || (a === b && (s.ts || 0) > (keep[dup].ts || 0))) keep[dup] = s;
      changed = true;
    }
    if (!changed) return;
    T.scouts = keep; saveScouts();
  }

  let scoutWaitAt = 0, scoutSeenAt = 0;                   // 切到这家多久了：成功时算出“等了多久才认出来”
  let deadSeen = {};
  // 右侧列表里阵亡的玩家（血量数字和头像都变灰）：连续 6 帧都这样才认，然后把他的快照清掉，牌归零
  function noteDead(rows) {
    let changed = false;
    for (const r of rows) {
      const key = cleanName(r.name).toLowerCase();
      if (!key) continue;
      if (!r.dead) { deadSeen[key] = 0; continue; }
      deadSeen[key] = (deadSeen[key] || 0) + 1;
      if (deadSeen[key] < 6 || T.dead.includes(key)) continue;
      T.dead.push(key);
      const before = T.scouts.length;
      T.scouts = T.scouts.filter((s) => !(s.playerName && nameScore(s.playerName, r.name) >= 0.55));
      if (T.scouts.length !== before) saveScouts();
      changed = true;
    }
    if (changed) { saveDead(); lastSig = ""; drawTargets(); drawMine(); drawScouts(); drawPlayers(); }
  }
  function processScout(res, p) {
    const t0 = performance.now();
    const done = (ok, why, extra) => {
      T.lastScout = Object.assign({ t: Date.now(), ok, why, ms: Math.round(performance.now() - t0), units: (res.units || []).length, rows: (p.rows || []).length }, extra || {});
    };
    if (!res.scout) return done(false, "服务端没做整屏识别");
    if (!T.ready || !S.roster || !S.traitBreaks) return done(false, "数据没就绪");
    const units = res.units || [];
    const rows = p.rows || [];
    const who = scoutPlayerName(res, p);
    if (who.name && who.src !== "dead") who.name = canonicalPlayerName(who.name);   // 统一成右侧列表里的名字（别让 OCR 变体各记一条、各算一家）
    const round = p.stage || (S.lastOcr && S.lastOcr.stage) || (T.stageCode ? `${Math.floor(T.stageCode / 10)}-${T.stageCode % 10}` : "");
    // 羁绊比认名字稳：即使这一帧没认出棋子，也先把这家的羁绊存下来（给网页和 HUD 用）
    if (who.name && who.src !== "dead" && !isDead(who.name) && rows.length >= 2) memoryTraits(who.name, rows, round);   // 你手动看对手时，自动记下他的羁绊
    if (!units.length) return done(false, "没读到棋子");
    if (rows.length < 2) return done(false, "羁绊栏行数不够");
    const onCount = units.filter((u) => !u.bench).length;
    if (onCount < 1) return done(false, "没有上场棋子", { onCount });
    if (!T.unitState || T.unitVer !== (res.looks || "")) {
      T.unitState = UnitNames.create({}, res.known || []);
      T.unitVer = res.looks || "";
    }
    let pics = {};
    try { if (res.looks) pics = UnitNames.glance(unitState(res), units); } catch { /* 外观模型不可用就只靠羁绊 */ }
    const quality = (S.strat && S.strat.quality) || {};
    const ctx = {
      roster: S.roster, breaks: S.traitBreaks,
      maxCost: quality.maxCostByLevel || (typeof Advisor !== "undefined" && Advisor.DEFAULTS && Advisor.DEFAULTS.maxCostByLevel) || {},
      popular: Object.fromEntries(Object.entries((S.heroData && S.heroData.heroes) || {}).map(([n, h]) => [n, (h && h.sample) || 0])),
    };
    const ratio = p.width && p.height ? Math.abs(p.width / p.height - 16 / 9) : 1;
    const opts = { rows, owned: {}, emblems: {}, pics, maxRows: ratio < 0.04 ? 10 : 7 };
    let guess = null, tried = 0, cut = false, used = 0;
    const sizes = [...new Set([T.scoutSize || 0, onCount, onCount + 1, onCount - 1, onCount + 2, onCount + 3, onCount + 4, onCount + 5, onCount + 6, onCount + 7, onCount + 8, onCount + 9])];
    const deadline = Date.now() + 2000;                // 整帧反推最多 2 秒兜底；上一帧成功的个数先试，所以只有刚切过去那几帧慢
    for (const size of sizes) {
      if (size < 1) continue;
      if (tried && Date.now() > deadline) { cut = true; break; }
      tried++;
      try { guess = BoardReader.infer({ ...opts, size, deadline }, ctx); } catch (e) { console.warn("[tracker] infer", e); guess = null; }
      if (guess && guess.names && guess.names.length) { used = size; break; }
    }
    if (!guess || !guess.names || !guess.names.length) return done(false, cut ? "反推超时" : "反推不出阵容", { onCount, tried, cut });
    let obs;
    try { obs = UnitNames.observe(T.unitState, { units, board: guess.names, sure: guess.sure || [], own: [], stars: {} }); }
    catch (e) { console.warn("[tracker] observe", e); return done(false, "对名字出错", { onCount, tried }); }
    if (!obs) return done(false, "对不上名字", { onCount, tried });

    const { counts, unknownField, unknownBench, unknownCopies } = TrackerCore.tally(units, obs);
    if (!Object.keys(counts).length) return done(false, "没有能确认的棋子", { onCount, tried, names: guess.names.length, sure: (guess.sure || []).length });
    const playerName = who.name;
    if (who.src === "dead" || (playerName && isDead(playerName))) return done(false, "对手已阵亡", { onCount, tried });      // 阵亡的人不再记牌
    const sig = Object.keys(counts).sort().map((n) => n + ":" + counts[n]).join("|");
    const snap = {
      playerName, round, ts: Date.now(), counts, sig, src: who.src,
      unknownField, unknownBench, unknownCopies,
      units: units.length, fieldUnits: onCount, traits: compactTraits(rows),
    };
    let idx = playerName ? T.scouts.findIndex((s) => !s.loose && s.playerName && nameScore(s.playerName, playerName) >= 0.55) : -1;
    let byOverlap = false;
    if (idx < 0 && !playerName) {
      // 不知道在看谁：不新开一家。和已记下的某家阵容高度重合就当成同一家；否则只留个底，不计入剩余。
      idx = T.scouts.findIndex((s) => !s.loose && Object.keys(s.counts || {}).length >= 2 && Object.keys(counts).length >= 2 && TrackerCore.rosterOverlap(s.counts, counts) >= 0.6);
      byOverlap = idx >= 0;
    }
    if (idx >= 0) {
      if (byOverlap) { snap.playerName = T.scouts[idx].playerName; snap.src = "overlap"; }
      // 同一家又看到：重编码/识别可能偶尔漏一个血条（确认数变少）。保留更完整的那份。
      if (snapQuality(snap) >= snapQuality(T.scouts[idx])) T.scouts[idx] = snap; else { T.scouts[idx].seenCount = (T.scouts[idx].seenCount || 1) + 1; }
    } else {
      snap.loose = !playerName;
      T.scouts.push(snap);
      if (T.scouts.length > 14) { const old = T.scouts.findIndex((x) => x.loose); T.scouts.splice(old >= 0 ? old : 0, 1); }   // 满了先丢最老的“未归属”
    }
    saveScouts();
    T.scoutSize = used;
    done(true, playerName ? "ok" : "不知道在看谁", { onCount, tried, size: used, names: guess.names.length, sure: (guess.sure || []).length, confirmed: Object.keys(counts).length, unknownField, unknownBench, player: playerName, src: who.src, viewing: res.viewing ?? null, viewScore: res.viewScore ?? null, wait: scoutWaitAt ? Date.now() - scoutWaitAt : null });
  }

  // ---------- 局内左上角 HUD：只显示记牌器，别的都不发 ----------
  const hudTextW = (s) => { let n = 0; for (const ch of String(s || "")) n += ch.charCodeAt(0) > 0x2e7f ? 15 : 7; return n; };
  const hudName = (n) => String(n || "").replace(/[（(].*?[)）]/g, "").trim() || String(n || "");
  let hudSig = "", hudAt = 0, hudSeen = 0, hudShown = false;

  // 每家对手「确认的阵容」（覆盖率≥80%）统计；前期判定（1-x / 2-x 才提醒转阵容）
  function confirmedCompCounts() {
    const c = {};
    for (const r of (T.playerRows || [])) {
      if (isDead(r.name)) continue;
      const ld = traitLead(r.name);
      if (ld && ld.confirm) c[ld.confirm.name] = (c[ld.confirm.name] || 0) + 1;
    }
    return c;
  }
  function isEarlyStage() {
    let st = (T.remote && T.remote.stage) || "";
    if (!st) { try { st = safeReadState().stage || (S.lastOcr && S.lastOcr.stage) || ""; } catch (e) {} }
    const m = /^(\d+)\s*[-—]\s*(\d+)/.exec(String(st));
    return !!m && (+m[1]) <= 2;
  }
  function buildTrackerHud() {
    T.summary = scoutSummary();                      // 旧记牌器的 costKinds/ownByCost/shopCost 每帧白算，已去掉
    const st = safeReadState();
    // ---------- 左上角：我的羁绊 + 预估阵容（记牌器砍掉：不再显示牌池/剩几张，棋子识别不可靠） ----------
    const ocr = S.lastOcr;
    if (ocr && ocr.fast && !ocr.pcOther && Array.isArray(ocr.rows) && ocr.rows.length && ocr.rows.every((r) => r.count != null)) {
      const mt0 = compactTraits(ocr.rows);
      if (mt0.length) T.mineTraits = mt0;            // 只在看自己棋盘画面时更新
    }
    const mt = (T.mineTraits || []).slice().sort((a, b) => b.n - a.n || a.t.length - b.t.length);
    // 来牌：本局商店出现过的牌（只在看自己商店时记）
    if (ocr && ocr.fast && !ocr.pcOther && Array.isArray(S.shopNow)) for (const n of S.shopNow) if (n) T.shopSeen[n] = 1;
    const fav = favRec();
    const rows = [];
    if (!mt.length) rows.push([["还没识别到你的羁绊", "dim"]]);
    else {
      const segs = []; let w = 0;
      const list = mt.filter((x) => x.n >= 2).concat(mt.filter((x) => x.n < 2));
      for (const x of list) {
        const nm = hudName(x.t) + " " + x.n;
        const ww = [...nm].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 1 : 0.6), 0);
        if (segs.length && w + ww > 23) break;
        if (segs.length) segs.push(["  ", "dim"]);
        segs.push([nm, x.n >= 2 ? "b" : "dim"]);
        w += ww + (segs.length > 1 ? 1 : 0);
      }
      rows.push(segs);
    }
    // 同羁绊有多少家：统计记到过羁绊的对手里，几人的羁绊里有我当前羁绊（≥2 家橙色提示“抢羁绊”）
    if (mt.length) {
      // 按「当前右侧玩家列表」逐行统计（每人只算 1 次；用容错的 traitLead 匹配名字，排除已阵亡/已不在列表里的）
      // 以前按 T.traits 的键名数：OCR 名字变体会把同一人记成多个 key（冷棋王/铁岭棋王…）→ 一个人被算成好几家，看着像累计
      const tc = {};
      const rowsNow = (T.playerRows || []);
      if (rowsNow.length) {
        for (const r of rowsNow) {
          if (isDead(r.name)) continue;
          const ld = traitLead(r.name);
          if (!ld || !ld.rows) continue;
          for (const t of new Set(ld.rows.map((x) => x.t))) tc[t] = (tc[t] || 0) + 1;
        }
      } else {
        // 还没读到右侧玩家列表时的兜底：把相似名字的 key 归并成一个人
        const seen = [];
        for (const [pn, pe] of Object.entries(T.traits || {})) {
          if (!pe || !Array.isArray(pe.rows) || isDead(pn)) continue;
          if (seen.some((x) => nameScore(x, pn) >= 0.55)) continue;
          seen.push(pn);
          for (const t of new Set(pe.rows.map((x) => x.t))) tc[t] = (tc[t] || 0) + 1;
        }
      }
      const list2 = mt.filter((x) => x.n >= 2).concat(mt.filter((x) => x.n < 2));
      const segs2 = [["同羁绊 ", "dim"]]; let w2 = 4, any2 = false;
      for (const x of list2) {
        const k = tc[x.t] || 0; if (!k) continue;
        const nm = hudName(x.t) + " " + k + "家";
        const ww = [...nm].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 1 : 0.6), 0);
        if (w2 + ww + 1 > 25) break;
        segs2.push([" ", "dim"]); segs2.push([nm, k >= 2 ? "warn" : "item"]); w2 += ww + 1; any2 = true;
      }
      if (!any2) segs2.push(["暂无对手数据", "dim"]);
      rows.push(segs2);
    }
    const favOn = !!(fav && fav.top && fav.top.score > 0.02);
    if (favOn) {
      // 有预选阵容：按 羁绊契合 + 来牌 推荐（HUD 左上显示推荐 + 来牌；商店里对应的牌贴「买」）
      const t = fav.top;
      rows.push([["→ 推荐 ", "dim"], [t.name + " " + Math.round(t.score * 100) + "%", "buy"]]);
      if (t.shopHits.length) rows.push([["来牌 ", "dim"], [t.shopHits.slice(0, 4).join(" "), "hold"]]);   // 详细棋子名单只在网页里看，HUD 保持紧凑
    } else if (mt.length) {
      const est = TrackerCore.estimateComp(mt, allCompsForEst());
      if (est) {
        const lv = est.level || (est.confident ? "high" : "low");
        const txt = (lv === "high" ? "预估 " : lv === "mid" ? "预估~ " : "预估? ") + est.name + (lv === "high" ? "" : " " + Math.round(est.share * 100) + "%");
        rows.push([["→ ", "dim"], [txt, lv === "high" ? "buy" : lv === "mid" ? "hold" : "warn"]]);
      } else rows.push([["→ 预估：暂无匹配阵容", "dim"]]);
    }
    // 前期防撞：外面已有 ≥2 家确认在走我最推荐的那套 → 提醒转阵容（只在 1-x / 2-x 提醒）
    if (favOn && isEarlyStage()) {
      const cc = confirmedCompCounts();
      const n = cc[fav.top.name] || 0;
      if (n >= 2) {
        const alt = (fav.list || []).find((x) => x.name !== fav.top.name && (cc[x.name] || 0) < n && x.score > 0.02) || null;
        rows.length = Math.min(rows.length, 3);   // 给提醒行留位置（面板最多 5 行）
        rows.push([["⚠ " + n + " 家在抢 ", "warn"], [fav.top.name + (alt ? " → 转 " + alt.name : " → 考虑转阵容"), alt ? "buy" : "warn"]]);
      }
    }
    const head = favOn ? "羁绊 · 来牌推荐" : "羁绊 · 预估阵容";
    const tags = [];                                  // 商店卡顶不贴字
    // ---------- 右侧玩家：最高羁绊 + 预估阵容（记到他的羁绊就算已识别，不再依赖棋子 counts / 胜率） ----------
    const playerMarks = (T.playerRows || []).map((r) => {
      const dead = isDead(r.name);
      const ld = dead ? null : traitLead(r.name);
      const hit = !dead && !!ld;
      const stale = !!(hit && ld.stale);      // 上一轮看过的：数据保留显示，但状态标成「未更新」并灰显
      const mark = { i: r.i, t: dead ? "已阵亡" : hit ? (stale ? "未更新" : "已识别") : "未识别", c: dead ? "dim" : hit ? (stale ? "warn" : "buy") : "dim" };
      if (ld && ld.rows.length && ld.top) {
        // 右侧玩家上面显示「前两个羁绊」（按人数从多到少，用 · 连接）；只有 1 条就显示 1 条
        const two = ld.rows.slice().sort((x, y) => (y.n || 0) - (x.n || 0)).slice(0, 2);
        mark.up = two.map((x) => x.t + " " + x.n).join(" · ");
        mark.uc = stale ? "dim" : "item";
      }
      // 右侧不显示「预估」：只有覆盖度 ≥80% 才算确认，只显示阵容名（不加“确认阵容”字样）
      if (ld && ld.confirm) { mark.wr = ld.confirm.name; mark.wc = stale ? "dim" : "buy"; }   // 确认阵容：严格口径（见 TrackerCore.confirmComp）；未更新时灰显
      return mark;
    });
    return { pos: "tl", inset: S.lastInset, head: [head, "hold"], rows, tags, picks: [], players: playerMarks };
  }

  function trackerSendOverlay(s) {
    try {
      const p = S.lastOcr;
      if (!S.live) return;
      const match = !!p && (!!p.fast || !!(p.hexes && p.hexes.length) || !!(p.pcOther && (p.stage || (p.rows && p.rows.length))));
      const now = Date.now();
      if (match) hudSeen = now;
      if (!hudSeen || now - hudSeen > 2000) {
        if (hudShown) { hudShown = false; hudSig = ""; fetch("/api/overlay", { method: "POST", body: JSON.stringify({ pos: "tl", rows: [] }) }).catch(() => {}); }
        return;
      }
      if (!T.ready) return;
      const msg = buildTrackerHud();
      const sig = JSON.stringify(msg);
      if (sig === hudSig && now - hudAt < 800) return;
      hudSig = sig; hudAt = now;
      fetch("/api/overlay", { method: "POST", body: sig }).then((r) => { if (r.ok) hudShown = true; }).catch(() => {});
    } catch (e) { console.warn("[tracker] overlay", e); }
  }
  window.sendOverlay = trackerSendOverlay;

  // ---------- 钩子 ----------
  window.JccTracker = {
    version: TK_VERSION,
    hudMessage: buildTrackerHud,
    sendOverlay: trackerSendOverlay,
    debugDump: () => ({ now: debugSnapshot(null, S.lastOcr), log: T.debugLog }),
    onFrame(res, p) {
      try {
        if (!p) return;
        T.scene = sceneOf(res, p);
        if (Array.isArray(res.players) && (T.scene === "own" || T.scene === "opp")) {
          // 玩家列表必须“和上一帧全部对得上”才采信：打开攻略/阵容面板时侧栏会被攻略文字盖住，
          // 读出来的“名字”是整句攻略（而且 dead 也乱判）。对不上就整帧弃用。
          // 第一次（F5 后 / 新局）上一帧为空 → 至少 5 个名字才收。新局 begin/清台会清空 playerRows。
          const prev = T.playerRows || [];
          // OCR 有时把血量数字粘在名字后面（总要说65）；比对时把数字去掉再比
          const stripNum = (x) => String(x || "").replace(/\d+/g, "");
          // 容忍 OCR 只读出名字的前几个字（“小”↔“小胖神经”、“红豆”↔“红豆酥皮包”）：一方包含另一方也算
          const bare = (x) => String(x || "").toLowerCase().replace(/[^0-9a-z一-鿿]/g, "");
          const same = (a, b) => nameScore(a, b) >= 0.55 || nameScore(stripNum(a), stripNum(b)) >= 0.55
            || (!!bare(a) && !!bare(b) && (bare(a).includes(bare(b)) || bare(b).includes(bare(a))));
          // 新名单是旧的子集（少读了名字/阵亡）或超集（补回上一帧漏读的名字）都认；
          // 再兜底：多数对得上（≥75% 旧 ∩ ≥55% 新）也认——避免一次截断名字把列表永久锁死。
          // 攻略/面板杂句整句匹配不上 → 仍然拒。
          // 垃圾名（OCR 把血量/数字读成名字：X100、x97、特琳.47、藎28…）不参与比对、也不收进名单——否则会把 playerRows 锁死在坏名单上
          const junkName = (n) => { const x = String(n || "").trim(); return x.length < 2 || /^[0-9xX×+\-_.·\s]+$/.test(x); };
          const noDigits = (x) => String(x || "").replace(/\d+/g, "");
          const fuzzy = (a, b) => same(a, b) || same(noDigits(a), noDigits(b));
          const traitKeys = Object.keys(T.traits || {});
          const cur0 = res.players.filter((r) => !junkName(r.name) || r.dead);
          // 带数字的名字：必须像上一帧的某人、或像已记过羁绊的某人，否则当垃圾丢掉（特琳.47 / 藎28 …）
          const cur = cur0.filter((r) => r.dead || !/[0-9]/.test(String(r.name || "")) || prev.some((q) => fuzzy(r.name, q.name)) || traitKeys.some((n) => fuzzy(r.name, n)));
          const goodPrev = prev.filter((q) => !junkName(q.name));
          const allNewInPrev = cur.length > 0 && cur.every((r) => goodPrev.some((q) => same(r.name, q.name)));
          const allPrevInNew = goodPrev.length > 0 && goodPrev.every((q) => cur.some((r) => same(r.name, q.name)));
          const matched = cur.filter((r) => goodPrev.some((q) => same(r.name, q.name))).length;
          const allCurInPrev = cur.length >= 4 && matched === cur.length;                    // 新名单是旧名单的子集
          const okList = prev.length
            ? (goodPrev.length === 0
                ? cur.length >= 3
                : (allPrevInNew                                                                    // 旧名字全在（少读了某几行也没事）
                    || (cur.length >= prev.length && allNewInPrev)                                  // 不短于旧名单且名字都认识
                    || (allCurInPrev && cur.length >= goodPrev.length - 1)                          // 只少了一行（如自己的行被跳过 / 某行消失）：剩下的全认识就更新，别让名单停在旧顺序、HUD 标签错行
                    || (cur.length >= goodPrev.length && matched >= Math.max(2, Math.ceil(goodPrev.length * 0.6)))   // 不短、多数对得上
                    || (cur.length > goodPrev.length && matched >= Math.max(2, Math.ceil(goodPrev.length * 0.5)))))  // 更完整（补回漏读的行）
            : cur.length >= 5;
          if (okList && cur.length) {
            // 超长玩家名在游戏里是滚动的：OCR 每帧只读到片段。同一行(i 相同)若上一帧名字更长且相似/包含 → 保留长名，不被滚动短片段覆盖
            const merged = cur.map((r) => {
              const q = prev.find((x) => x.i === r.i);
              const nm = q && q.name && q.name.length > String(r.name || "").length && same(r.name, q.name) ? q.name : r.name;
              return { i: r.i, name: nm, dead: !!r.dead, _av: r.av };
            });
            // 只有通过校验的正常帧才认人/登记：有名用 OCR 名字；头像命中别名且名字可读 → 把别名迁成真名
            for (const row of merged) {
              const hit = avatarMatch(row._av);
              if (hit) {
                if (/^玩家[A-Z]$/.test(hit.n) && !junkName(row.name)) {
                  const old = hit.n; hit.n = row.name;
                  if (T.traits[old]) { T.traits[row.name] = T.traits[old]; delete T.traits[old]; saveTraits(true); }
                } else if (junkName(row.name)) row.name = hit.n;
                else hit.n = row.name;                        // 同一头像以当前这帧通过校验的名字为准（名字变体不冻结成早期错名）
              } else if (row._av && !junkName(row.name)) T.avatarNames.push({ a: row._av, n: row.name });
            }
            // 这一帧里读不出名字（生僻字/被过滤）的行：头像认人给稳定别名，头像首次见则新建别名；只在校验通过的帧里补
            const extra = [];
            for (const r of (res.players || [])) {
              if (!r || !r.av) continue;
              if (merged.some((m) => m.i === r.i)) continue;
              const rn = String(r.name || ""), junk = junkName(rn);
              if (!junk && !r.dead) continue;               // 名字可读但带数字被过滤等：不补，避免把垃圾名收进来
              const hit = avatarMatch(r.av);
              let nm;
              if (hit) nm = hit.n;
              else { nm = newAlias(); T.avatarNames.push({ a: r.av, n: nm }); }
              r.name = nm;                                  // processScout 靠 res.players 里的名字归属羁绊
              extra.push({ i: r.i, name: nm, dead: !!r.dead });
            }
            const all = merged.map(({ _av, ...x }) => x).concat(extra).sort((a, b) => a.i - b.i);
            T.playerRows = all; noteDead(all); reconcileScouts();
          }
        }
        // 打完一把：连续 20 秒读不到任何“还在对局”的画面（大厅/结算/别的界面）就自动清台
        // 对局信号的种类：自己棋盘 fast / 海克斯选择 pick·hexes / 阶段 / 看对手或转场(pcOther) / 羁绊栏（rows≥2）
        const nowF = Date.now();
        // 处理中断（页面卡过/休眠）后恢复：别拿很久以前的 lastInGameAt 当“已经离开对局很久”，重新给 20 秒
        if (nowF - (T.lastOnFrameAt || 0) > 6000) T.lastInGameAt = nowF;
        T.lastOnFrameAt = nowF;
        const inGame = !!(p.fast || p.pick || (p.hexes && p.hexes.length) || p.stage || p.pcOther || (p.rows && p.rows.length >= 2));
        if (inGame) T.lastInGameAt = nowF;
        else if (T.stageCode) {
          if (!T.lastInGameAt) T.lastInGameAt = nowF - 9000;      // 刚开页面就在大厅：上一局的 stageCode 还在
          if (nowF - T.lastInGameAt > 20000) endGameClear();
        }
        if (!p.pcOther && p.fast && p.stage) noteStage(p.stage);
        if (p.pcOther) { const now = Date.now(); if (!scoutWaitAt || now - scoutSeenAt > 6000) { scoutWaitAt = now; T.scoutSize = 0; } scoutSeenAt = now; processScout(res, p); }
        else if (p.fast) { scoutWaitAt = 0; T.scoutSize = 0; }
        // syncAutoMarks();   // 关注牌已关掉：不再每帧做自动关注计算（sureFieldNames/mineBoard 等）
        recordDebug(res, p);
        lastSig = "";
        render();
      } catch (e) { console.warn("[tracker] onFrame", e); }
    },
  };

  // ---------- 启动 ----------
  function boot() {
    try {
      buildDom();
      // 记牌器需要：自己的账本自动记账打开；不存截图/不采集训练图（纯记牌器不碰这些）。
      for (const [id, val] of [["autoLedger", true], ["collect", false], ["keepFrames", false]]) {
        const c = byId(id); if (c) c.checked = val;
      }
      const iv = byId("interval"); if (iv) iv.value = "0.1";
    } catch (e) { console.error("[tracker] boot", e); }
    fetch("/data/hero_icons.json").then((r) => (r.ok ? r.json() : null)).then((j) => { if (j && j.heroes) { T.heroIcons = j.heroes; drawFavList(); drawFavRec(); } }).catch(() => {});
    let waited = 0;
    const timer = setInterval(() => {
      waited++;
      try {
        if (S.roster && S.roster.length && S.traitBreaks && Object.keys(S.traitBreaks).length) {
          clearInterval(timer);
          T.targets = T.targets.filter((n) => S.rosterByName[n]);
          T.auto = T.auto.filter((n) => S.rosterByName[n]);
          T.scouts = T.scouts.filter((s) => s && s.counts && typeof s.counts === "object");
          if (T.dead.length) { T.dead = []; saveDead(); deadSeen = {}; }    // 启动时“阵亡”重判：旧值可能是侧栏被遮挡时读出来的杂名
          saveTargets();
          T.ready = true;
          lastSig = "";
          render();
        }
      } catch { /* 数据还没就绪 */ }
      if (waited > 100) clearInterval(timer);
    }, 300);
    setInterval(render, 500);
    render();
  }

  // ---------- 与服务端工作页同步：识别链路在服务端无头工作页里跑，本页只展示 ----------
  window.JCC_TRACKER.applyState = function (d) {
    if (!d) return;
    if (Array.isArray(d.mineTraits)) T.mineTraits = d.mineTraits;
    if (d.traits && typeof d.traits === "object") T.traits = d.traits;
    if (Array.isArray(d.players)) T.playerRows = d.players;
    if (Array.isArray(d.shopNow)) S.shopNow = d.shopNow;
    if (d.seen && typeof d.seen === "object") T.shopSeen = d.seen;
    if (Array.isArray(d.dead)) T.dead = d.dead;
    T.scene = d.scene || "own";
    T.remote = { stage: d.stage || "", level: d.level || "", gold: d.gold || "" };
    lastSig = "";
    try { render(); } catch (e) {}
  };
  window.JCC_TRACKER.snapshot = function () {
    const st = safeReadState();
    const lo = S.lastOcr || {};
    return { at: Date.now(), stage: st.stage || lo.stage || "", level: st.level || (lo.level != null ? String(lo.level) : ""), gold: st.gold != null ? String(st.gold) : (lo.gold != null ? String(lo.gold) : ""), scene: T.scene || "", mineTraits: T.mineTraits || [], traits: T.traits || {}, players: T.playerRows || [], dead: T.dead || [], shopNow: S.shopNow || [], seen: T.shopSeen || {} };
  };
  window.JCC_TRACKER.setFavs = function (arr) {
    if (!Array.isArray(arr)) return;
    if (JSON.stringify(arr) !== JSON.stringify(T.favComps || [])) { T.favComps = arr; drawFavList(); drawFavRec(); lastSig = ""; }
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
