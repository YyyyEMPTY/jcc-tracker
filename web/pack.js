"use strict";
/* 一键打包数据：服务端另开进程压 zip，这里只管按钮和进度。不会自动上传 */
let packTimer = null;
async function packState(poll) {
  clearTimeout(packTimer);
  let p; try { p = await getJSON("/api/pack"); } catch { $("#packOut").textContent = poll ? "助手没有回应，看看黑色窗口是不是关了" : ""; $("#btnPack").disabled = false; return; }
  const el = $("#packOut"), r = p.result;
  $("#btnPack").disabled = p.busy; $("#friendBox").classList.toggle("hidden", p.collect);
  if (p.collect) firstCollect();
  if (p.busy) { el.textContent = `正在打包${p.total ? ` ${p.n} / ${p.total} 张` : ""}…`; packTimer = setTimeout(() => packState(true), 500); return; }
  const left = p.left, more = left?.frames || left?.small, say = [];
  if (p.error) say.push(`<span class="lowpct">打包失败：${esc(p.error)}</span>`);
  else if (r?.file) say.push(`<span class="pct">打包好了：</span>${esc(p.last)}（${r.games} 局 · ${r.frames} 张 · ${r.mb} MB${r.skipped ? `，不是对局的 ${r.skipped} 张没放进去` : ""}）。${p.upload ? "点“去上传”，把文件夹里选中的文件拖进去。" : "文件夹已经打开，把选中的文件发出去就行。"}${r.other ? `<br><span class="lowpct">有 ${r.other} 张不是 16:9 的画面，名字可能没遮全，发之前看一眼。</span>` : ""}`);
  else if (r) say.push(r.skipped ? `看了 ${r.skipped} 张，都不是对局画面，没有打包。` : "没有新的对局画面。先勾“存整屏画面”，打完一局再来。");
  else if (more) say.push(`有 ${left.games} 局、${left.frames} 张画面还没打包`);
  else if (p.last) say.push(`没有新的画面。上次打包的：${esc(p.last)}`);
  if (p.last && (r || !more)) say.push(` <button id="packShow" class="ghost">打开文件夹</button>`);
  if (p.last && p.upload) say.push(` <a href="${esc(p.upload)}" target="_blank" rel="noopener noreferrer">去上传</a>`);
  el.innerHTML = say.join("");
  if ($("#packShow")) $("#packShow").onclick = () => fetch("/api/packshow", { method: "POST" });
}
$("#btnPack").onclick = async () => { $("#btnPack").disabled = true; $("#packOut").textContent = "正在打包…"; try { await fetch("/api/pack", { method: "POST" }); } catch { /* 下面会说 */ } packState(true); };

/* 采集版第一次打开：说清楚会存什么，默认打开 */
function firstCollect() {
  if ($("#collectNote")) return;
  if (!LS.get("collectSeen", false)) { LS.set("collectSeen", true); for (const id of ["#keepFrames", "#collect"]) { $(id).checked = true; $(id).dispatchEvent(new Event("change")); } }
  $("#packOut").insertAdjacentHTML("beforebegin", `<p id="collectNote" class="found">这是<b>采集版</b>：连接游戏后每 3 秒存一张画面，只存在你的电脑里。打完点“打包数据”，自己发出去之后别人才看得到。不想存，就把“存整屏画面”的勾去掉。</p>`);
}
$("#friendLink").value = LS.get("friendLink", "");
$("#btnFriend").onclick = async () => {
  const b = $("#btnFriend"), out = $("#friendOut"), upload = $("#friendLink").value.trim(); b.disabled = true; out.textContent = "正在做…";
  try {
    const r = await (await fetch("/api/friendapp", { method: "POST", body: JSON.stringify({ upload }) })).json();
    if (r.error) throw new Error(r.error);
    LS.set("friendLink", upload); out.textContent = `做好了：${r.file}（${r.mb} MB），文件夹已经打开，发给朋友就行。${upload ? "" : "没填上传链接，朋友要自己把 zip 发给你。"}`;
  } catch (e) { out.textContent = "没做成：" + e.message; }
  b.disabled = false;
};
packState();
