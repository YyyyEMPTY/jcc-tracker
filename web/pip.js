/* 悬浮小窗：Chrome / Edge 的“文档画中画”，一个置顶的普通窗口，盖在无边框全屏的游戏上面。只显示推荐，不碰游戏。 */
const pipApi = window.documentPictureInPicture;
$("#btnPip").onclick = async () => {
  if (S.pip) { S.pip.close(); return; }
  if (!pipApi) { $("#ocrStatus").textContent = "这个浏览器不支持悬浮小窗，请用新版 Chrome 或 Edge 打开本页。"; return; }
  try {
    const w = await pipApi.requestWindow({ width: 320, height: 420 });   // 位置和大小 Chrome 会记住上次的
    const css = w.document.createElement("link"); css.rel = "stylesheet"; css.href = new URL("style.css", location.href).href;
    w.document.head.append(css); w.document.title = "铲铲推荐"; w.document.body.className = "pip";
    S.pip = w; $("#btnPip").textContent = "收起小窗";
    w.addEventListener("pagehide", () => { S.pip = null; $("#btnPip").textContent = "悬浮到游戏上"; });
    renderPip(readState());
  } catch (e) { $("#ocrStatus").textContent = "小窗没打开：" + e.message; }
};

/* 共享“整个屏幕”时小窗自己也会被拍进去：涂黑，免得把推荐文字当成游戏里的字 */
function hidePip(cv, box) {
  const p = S.pip; if (!p || S.live?.stream?.getVideoTracks()[0]?.getSettings().displaySurface !== "monitor") return;
  const sc = p.screen, W = video.videoWidth, H = video.videoHeight, b = box || { x: 0, y: 0, w: W, h: H };
  const kx = W / sc.width, ky = H / sc.height, sx = cv.width / b.w, sy = cv.height / b.h, pad = 4;
  const x = (p.screenX - (sc.availLeft || 0) - pad) * kx - b.x, y = (p.screenY - (sc.availTop || 0) - pad) * ky - b.y;
  const g = cv.getContext("2d"); g.fillStyle = "#000";
  g.fillRect(x * sx, y * sy, (p.outerWidth + 2 * pad) * kx * sx, (p.outerHeight + 2 * pad) * ky * sy);
}

function renderPip(s) {
  if (!S.pip || !S.game) return;
  const R = S.advRes, has = Object.keys(S.copies).length > 0, out = [];
  const head = [s.stage, s.level != null && `${s.level} 级`, s.gold != null && `${s.gold} 金`, s.hp != null && `${s.hp} 血`].filter(Boolean);
  out.push(`<div class="pipHead">${head.map(esc).join(" · ") || "等待对局画面"}${S.live ? "" : ' <b class="lowpct">没连上画面</b>'}</div>`);
  if (S.newVer) out.push(`<div class="pipTip warn">工具有新版：这局打完请刷新网页，再重新连接</div>`);
  const todo = has && $("#nowOut .todo"); if (todo) out.push(`<div class="todo">${todo.innerHTML}</div>`);

  const hexes = S.lastOcr?.hexes || [];   // 只在选海克斯的画面显示，选完就收起来
  if (hexes.length) {
    const hx = rankHexes(hexes, s.stage, currentComp());
    out.push(`<h3>海克斯</h3>` + hx.map((h, i) => `<div class="pipRow${i ? "" : " buy"}"><b>${i ? i + 1 : "选"}</b> ${esc(h.n)}<span>${h.cur?.sample ? `平均 ${h.cur.avg.toFixed(2)} 名` : "没有统计"}</span></div>`).join(""));
  }
  if (has && R?.cards?.length) {
    const V = { buy: "买", hold: "可留", skip: "不用" };
    out.push(`<h3>商店</h3>` + R.cards.map((c) => `<div class="pipRow ${c.verdict}"><b>${V[c.verdict]}</b> ${esc(c.name)}<span>${c.up ? `升 ${c.star}★` : c.traits.length ? "开 " + c.traits.map((x) => esc(x.t) + x.n).join("、") : c.pct >= 0.005 ? `+${Math.round(c.pct * 100)}%` : ""}</span></div>`).join(""));
  }
  if (has && R?.plan.give.length) out.push(`<h3>装备</h3>` + R.plan.give.slice(0, 4).map((g) => `<div class="pipRow">${itemLabel(g.item)} → ${starTxt(g.hero)}</div>`).join(""));
  if (has && R?.plan.want.length) out.push(`<h3>散件优先拿</h3><div class="pipRow">${R.plan.want.slice(0, 3).map((w) => esc(w.part)).join(" > ")}</div>`);
  const T = S.tempoRes;
  if (head.length && T) out.push(`<h3>节奏</h3><div class="pipTip ${T.cls}"><b>${esc(T.short)}</b>${T.because ? `<br><small>因为 ${esc(T.because)}</small>` : ""}</div>`);
  const er = T && earlyRow(); if (er) out.push(`<div class="pipRow">${er.map(([t, c]) => `<span class="${c === "dim" || c === "key" ? "muted" : ""}">${esc(t)}</span>`).join("")}</div>`);
  const tips = [...document.querySelectorAll("#econ li")].sort((a, b) => b.matches(".bad,.warn") - a.matches(".bad,.warn")).slice(0, 3);
  if (head.length && tips.length) out.push(`<h3>运营</h3>` + tips.map((li) => { const c = li.cloneNode(true); c.querySelectorAll("small").forEach((x) => x.remove()); return `<div class="pipTip ${li.className}">${c.innerHTML}</div>`; }).join(""));
  const html = out.join(""); if (S.pipHtml === html && S.pip.document.body.innerHTML) return;
  S.pipHtml = html; S.pip.document.body.innerHTML = html;
}
