#!/usr/bin/env python3
"""金铲铲记阵容 — 本地服务。

- 提供网页（web/）和数据（jccdata/，网址 /data/）
- POST /api/ocr      截图 → 文字识别结果
- POST /api/update   立即从数据站更新到最新补丁
- POST /api/sample   采集训练图（见 train/samples.py）；GET /api/samples 看采了多少
- POST /api/overlay  游戏上透明小窗要显示的字（见 overlay.py，只有 Windows）
- GET  /api/status   数据版本、识别引擎、更新状态
- GET  /api/evidence 某个棋子几星带满 3 件的真实对局成绩（按需查询，按补丁缓存）
- GET  /api/lineup   几个核心棋子一起上场时，各自带每件装备的名次（按需查询，按补丁缓存）

只监听本机 127.0.0.1，不对局域网开放。启动时如果数据超过 6 小时就自动更新，
运行期间每小时检查一次线上版本：出了热补丁就自动拉新数据。

用法：python server.py [--port 8765] [--no-update] [--no-browser]
"""
import argparse
import datetime
import json
import mimetypes
import os
import re
import subprocess
import sys
import threading
import time
import traceback
import webbrowser
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse, unquote

import icon_match
import ocr_engine
import overlay
import pc_layout
import pc_units
import update_data
import zoom_read

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(ROOT, "jccdata")  # 网址仍是 /data/；文件夹不能叫 data（同步工具会跳过）
STATIC = {"/": os.path.join(ROOT, "web"), "/data/": DATA_DIR}
STALE_HOURS = 6
CHECK_EVERY = 3600
MAX_UPLOAD = 15 * 1024 * 1024

state = {"updating": False, "log": [], "lastError": None, "lastCheck": None, "onlineVersion": None}
_update_lock = threading.Lock()
_pool = ThreadPoolExecutor(2)
_overlay = overlay.Feeder()


def _log(msg):
    line = "[%s] %s" % (datetime.datetime.now().strftime("%H:%M:%S"), msg)
    print(line, flush=True)
    state["log"] = (state["log"] + [line])[-30:]


def _timed(fn, *a):
    t = time.time()
    return fn(*a), int((time.time() - t) * 1000)


def _packer():      # 打包数据，也是用到时才加载
    folder = os.path.join(ROOT, "train")
    if folder not in sys.path:
        sys.path.append(folder)
    import pack
    return pack


_pack = {"busy": False, "n": 0, "total": 0, "result": None, "error": None}


def _run_pack():
    """另开一个低优先级的进程来压，不拖慢识别和游戏。"""
    try:
        p = subprocess.Popen([sys.executable, os.path.join(ROOT, "train", "pack.py")], cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace",
                             creationflags=subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS if os.name == "nt" else 0)
        last = ""
        for line in p.stdout:
            last = line.strip() or last
            if re.fullmatch(r"\d+/\d+", last):
                _pack["n"], _pack["total"] = map(int, last.split("/"))
        if p.wait() or not last.startswith("{"):
            raise RuntimeError(last[-200:] or "打包程序没有结果")
        _pack["result"] = json.loads(last)
        if _pack["result"].get("file"):
            _show(_pack["result"]["file"])
    except Exception as ex:
        _pack["error"] = str(ex)
    finally:
        _pack["busy"] = False


def _show(path):
    """在文件夹里选中这个文件，直接拖出去就能发。"""
    if os.name == "nt":
        subprocess.Popen('explorer /select,"%s"' % path)
    elif sys.platform == "darwin":
        subprocess.Popen(["open", "-R", path])


def _collect():
    """采集版（给朋友用的）才有 collect.json。"""
    try:
        with open(os.path.join(ROOT, "collect.json"), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def _link(u):
    u = str(u or "").strip()
    return u if re.fullmatch(r"https://[^\s\"'<>]{4,500}", u) else ""


def _samples():   # 采集模块只有用到时才加载
    folder = os.path.join(os.path.dirname(os.path.abspath(__file__)), "train")
    if folder not in sys.path:
        sys.path.append(folder)
    import samples
    return samples


def _meta():
    try:
        with open(os.path.join(DATA_DIR, "stats.json"), encoding="utf-8") as f:
            return json.load(f).get("meta", {})
    except (OSError, ValueError):
        return {}


def _age_hours(meta):
    try:
        t = datetime.datetime.fromisoformat(meta["fetchedAt"])
        return (datetime.datetime.now(datetime.timezone.utc) - t).total_seconds() / 3600
    except (KeyError, ValueError, TypeError):
        return None


def run_update(reason):
    if not _update_lock.acquire(blocking=False):
        return False
    state["updating"] = True
    try:
        _log("开始更新数据（%s）" % reason)
        update_data.update(log=_log)
        icon_match.reload()
        pc_units.reload()
        pc_layout.reload()
        state["lastError"] = None
    except Exception as ex:
        state["lastError"] = "更新失败：%s" % ex
        _log(state["lastError"])
    finally:
        state["updating"] = False
        _update_lock.release()
    return True


def watcher(auto_update):
    """启动时按需更新；之后每小时检查线上版本，出了新补丁就更新。"""
    try:  # 装备图标缺了就补下载（识别散件和棋子身上的装备要用）
        if update_data.ensure_icons(log=_log):
            icon_match.reload()
            pc_units.reload()
            pc_layout.reload()
    except Exception as ex:
        _log("装备图标下载失败：%s" % ex)
    if auto_update:
        age = _age_hours(_meta())
        if age is None or age > STALE_HOURS:
            run_update("启动时数据缺失或超过 %d 小时" % STALE_HOURS)
    while auto_update:
        time.sleep(CHECK_EVERY)
        try:
            online, _ = update_data.check_online_version()
            state["onlineVersion"], state["lastCheck"] = online, datetime.datetime.now().isoformat(timespec="seconds")
            local = _meta()
            if online and online != local.get("version"):
                run_update("发现新补丁 %s" % online)
            elif (_age_hours(local) or 0) > STALE_HOURS:
                run_update("同版本统计已超过 %d 小时，刷新样本" % STALE_HOURS)
        except Exception as ex:
            _log("版本检查失败：%s" % ex)


def _web_version():
    d = os.path.join(ROOT, "web")
    return str(int(max(os.path.getmtime(os.path.join(d, f)) for f in os.listdir(d))))


# ---------------- 原生采集：本机直接抓金铲铲窗口画面（不经过浏览器屏幕共享） ----------------
# 浏览器共享的是“窗口”，打完一把游戏窗口重建/共享流 ended → stopLive → HUD 就没了，得刷新重连。
# 这里由服务端直接 ImageGrab 抓前台游戏客户区，页面打开就自动轮询 /api/nativeframe，跨对局不断。
_native = {"seq": 0, "jpeg": None, "w": 0, "h": 0, "t": 0.0, "err": "", "ask": 0.0, "grab": 0.0}
_native_lock = threading.Lock()
_diag = {"grab": [], "ocr": []}      # 最近几十次抓帧/OCR 耗时（毫秒）：/api/worker 可查，调性能用


def _note_diag(key, value):
    _diag[key].append(value)
    if len(_diag[key]) > 40:
        del _diag[key][0]

# ---------------- 系统提交内存闸门（防 OOM：页面文件小，提交见顶时 dwm/游戏会被一起拖死） ----------------
LOW_COMMIT = int(1.5 * 1024 ** 3)      # 系统剩余可提交内存 < 1.5GB：暂停抓帧并停掉无头工作页
RESUME_COMMIT = int(2.5 * 1024 ** 3)   # 回升到 >= 2.5GB 才恢复（迟滞，避免来回抖动）
_gate = {"paused": False, "avail": None, "t": 0.0}
_worker_lock = threading.RLock()

def _avail_commit():
    """Windows 剩余可提交内存（字节）= GlobalMemoryStatusEx 的 ullAvailPageFile；非 Windows/失败返回 None。"""
    if os.name != "nt":
        return None
    try:
        import ctypes
        from ctypes import wintypes

        class _MEMORYSTATUSEX(ctypes.Structure):
            _fields_ = [
                ("dwLength", wintypes.DWORD),
                ("dwMemoryLoad", wintypes.DWORD),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]

        st = _MEMORYSTATUSEX()
        st.dwLength = ctypes.sizeof(_MEMORYSTATUSEX)
        if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st)):
            return None
        return int(st.ullAvailPageFile)
    except Exception:
        return None

def _gate_check(now):
    """约每 5 秒查一次系统剩余可提交内存：<1.5GB 暂停抓帧并停掉工作页；>=2.5GB 恢复。"""
    if os.name != "nt":
        return
    with _worker_lock:
        if now - _gate["t"] < 5.0:
            return
        _gate["t"] = now
        avail = _avail_commit()
        _gate["avail"] = avail
        if avail is None:
            return
        if not _gate["paused"] and avail < LOW_COMMIT:
            _gate["paused"] = True
            with _native_lock:
                _native["jpeg"] = None           # 清掉缓存帧：工作页/接口不会再拿着旧帧跑 OCR
                _native["err"] = ""
            killed = _stop_worker("gate")
            _log("系统可提交内存仅剩 %.0f MB（低于 %.0f MB）：暂停抓帧%s；回升到 %.0f MB 以上再恢复" % (
                avail / 1048576.0, LOW_COMMIT / 1048576.0, "并停掉工作页" if killed else "（工作页不在运行）", RESUME_COMMIT / 1048576.0))
        elif _gate["paused"] and avail >= RESUME_COMMIT:
            _gate["paused"] = False
            _log("系统可提交内存回升到 %.0f MB：恢复抓帧，立即拉起工作页" % (avail / 1048576.0))
            _worker_guard_tick()          # 闸门恢复后不等下一轮守护：立刻重拉工作页（暂停/退避约束仍生效）

def _native_loop():
    import ctypes, io
    from ctypes import wintypes
    from PIL import ImageGrab, Image
    u = ctypes.windll.user32
    last_hwnd, last_chk = None, 0.0
    while True:
        try:
            time.sleep(0.12)
            now = time.time()
            _gate_check(now)                              # 约每 5 秒查系统可提交内存；不足则暂停抓帧并停掉工作页
            if _gate["paused"]:
                continue
            if now - _native.get("ask", 0.0) > 1.0:      # 按需抓帧：最近 1 秒没人要帧（工作页没在轮询/游戏没开）就不抓，省 CPU
                continue
            if now - _native.get("grab", 0.0) < 0.32:    # 最快约 3 次/秒（0.32s 一次；按需时才会到）
                continue
            _native["grab"] = now
            if now - last_chk > 2.0:                      # 窗口枚举 2 秒一次
                last_chk = now
                last_hwnd = _game_hwnd()
            hwnd = last_hwnd
            if not hwnd:
                continue
            if u.GetForegroundWindow() != hwnd:       # 游戏被挡住/切走时不抓，免得抓到别的画面
                continue
            r = wintypes.RECT(); u.GetClientRect(hwnd, ctypes.byref(r))
            pt = wintypes.POINT(0, 0); u.ClientToScreen(hwnd, ctypes.byref(pt))
            w, h = r.right - r.left, r.bottom - r.top
            if w < 640 or h < 360:
                continue
            tg = time.time()
            im = ImageGrab.grab(bbox=(pt.x, pt.y, pt.x + w, pt.y + h))
            if im.width > 1600 or im.height > 900:
                sc = max(1600.0 / im.width, 900.0 / im.height)
                im = im.resize((max(1, int(round(im.width * sc))), max(1, int(round(im.height * sc)))), Image.BILINEAR)
            try:                                      # 把 HUD 盖住的区域涂黑：OCR 不能读到小窗自己的字
                from PIL import ImageDraw
                dr = ImageDraw.Draw(im)
                sx, sy = im.width / 1600.0, im.height / 900.0
                for (x0, y0, x1, y1) in overlay.hud_regions():
                    dr.rectangle([x0 * sx, y0 * sy, x1 * sx, y1 * sy], fill=(0, 0, 0))
            except Exception:
                pass
            buf = io.BytesIO(); im.convert("RGB").save(buf, "JPEG", quality=80)
            with _native_lock:
                _native["seq"] = int(time.time() * 1000)      # 用毫秒时间戳：服务重启后 seq 仍单调递增，页面记的 after 不会卡在旧序号上
                _native["jpeg"] = buf.getvalue(); _native["w"] = im.width; _native["h"] = im.height; _native["t"] = time.time(); _native["err"] = ""
            _note_diag("grab", int((time.time() - tg) * 1000))
        except Exception as ex:
            _native["err"] = str(ex)[:120]
            time.sleep(0.5)

# ---------------- 找游戏窗口（原生采集用） ----------------
_pid_exe = {}

def _game_hwnd():
    """找金铲铲的游戏窗口：按进程可执行文件名 jkchess_hd.exe（标题不一定叫“金铲铲之战”）；兜底按标题。"""
    try:
        import ctypes
        from ctypes import wintypes
        u = ctypes.windll.user32
        k = ctypes.windll.kernel32
        best = []          # (面积, hwnd) 按进程名；标题兜底
        found_title = []
        EnumProc = ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
        def exe_of(hwnd):
            pid = wintypes.DWORD(0)
            u.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            if not pid.value:
                return ""
            if pid.value in _pid_exe:                        # pid→exe 名缓存（之前每 0.6 秒对每个可见窗口都 OpenProcess 查一次）
                return _pid_exe[pid.value]
            hp = k.OpenProcess(0x1000, False, pid.value)      # PROCESS_QUERY_LIMITED_INFORMATION
            if not hp:
                return ""
            try:
                buf = ctypes.create_unicode_buffer(520); size = wintypes.DWORD(520)
                name = buf.value.replace("\\", "/").rsplit("/", 1)[-1].lower() if k.QueryFullProcessImageNameW(hp, 0, buf, ctypes.byref(size)) else ""
            finally:
                k.CloseHandle(hp)
            if len(_pid_exe) > 400: _pid_exe.clear()
            _pid_exe[pid.value] = name
            return name
        def cb(hwnd, lp):
            if not u.IsWindowVisible(hwnd):
                return True
            r = wintypes.RECT(); u.GetClientRect(hwnd, ctypes.byref(r))
            area = max(0, r.right - r.left) * max(0, r.bottom - r.top)
            if area >= 640 * 360 and exe_of(hwnd) == "jkchess_hd.exe":
                best.append((area, hwnd))
            n = u.GetWindowTextLengthW(hwnd)
            if n:
                b = ctypes.create_unicode_buffer(n + 1); u.GetWindowTextW(hwnd, b, n + 1)
                if "金铲铲之战" in b.value:
                    found_title.append((area, hwnd))
            return True
        u.EnumWindows(EnumProc(cb), 0)
        if best:
            return max(best)[1]
        if found_title:
            return max(found_title)[1]
        return None
    except Exception as ex:
        _log("找游戏窗口出错 %s" % ex)
        return None

# ---------------- 记阵容工作页：服务端起无头 Edge 专跑「抓帧→识别→HUD」，用户网页只展示 ----------------
_jcc_worker = {"p": None, "born": 0.0, "ready": False, "exits": [], "next_try": 0.0}
_GUARD_EVERY = 5.0        # 工作页守护/回收轮询间隔（秒）：每轮只做 poll + 时间比较，很轻
_EXIT_WINDOW = 180.0      # 这段时间内异常退出/被闸门停掉 >= 3 次就退避
_EXIT_LIMIT = 3
_BACKOFF = 300.0          # 退避时长（秒）
WORKER_TTL = 360.0        # 工作页最长存活（秒）：无头 Edge 的共享/驱动类内存约 13 分钟能涨到 2.5~3GB、把系统提交顶到闸门线；到期主动回收换新（不计异常退出）
_WORKER_PROFILE = ".worker_profile"   # 工作页独立 profile 目录名（相对仓库根）；兜底清理只认命令行里带它的 msedge

def _note_worker_exit(now):
    _jcc_worker["exits"] = [t for t in _jcc_worker.get("exits", []) if now - t < _EXIT_WINDOW] + [now]

_jcc_favs = []
def _load_favs():
    try:
        with open(os.path.join(ROOT, "var", "favcomps.json"), encoding="utf-8") as f:
            a = json.load(f)
        if isinstance(a, list): _jcc_favs[:] = [str(x)[:40] for x in a[:40]]
    except Exception:
        pass
def _save_favs():
    try:
        os.makedirs(os.path.join(ROOT, "var"), exist_ok=True)
        with open(os.path.join(ROOT, "var", "favcomps.json"), "w", encoding="utf-8") as f:
            json.dump(_jcc_favs, f, ensure_ascii=False)
    except Exception:
        pass
_load_favs()
_jcc_state = {"t": 0.0, "data": None}

def _edge_exe():
    for p in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe", r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"):
        if os.path.exists(p):
            return p
    return ""

def _launch_worker():
    """拉起无头 Edge 工作页并记下启动时间 born（供 TTL 回收用）。闸门暂停中/已有存活工作页时不拉。"""
    if os.name != "nt":
        return
    with _worker_lock:
        if _gate["paused"]:
            _log("工作页暂不启动：系统提交内存闸门暂停中"); return
        old = _jcc_worker.get("p")
        if old is not None:
            if old.poll() is None:
                return                      # 已有活着的工作页：不重复拉起
            _jcc_worker["p"] = None
            _jcc_worker["born"] = 0.0
        exe = _edge_exe()
        if not exe:
            _jcc_worker["next_try"] = time.time() + 60.0
            _log("工作页：找不到 Edge，跳过（网页会自己抓帧）"); return
        prof = os.path.join(ROOT, _WORKER_PROFILE)
        # 已有 --disable-gpu：再关掉 GPU 合成 / 2D 画布加速，压低 GPU/共享内存增长（工作页只跑 fetch+OCR，不靠 GPU 画图）。
        # 保守没加 --disable-software-rasterizer：那会连软件光栅一起关掉，无头页可能没法绘制/加载，风险大于收益。
        args = [exe, "--headless=new", "--disable-gpu", "--disable-gpu-compositing", "--disable-accelerated-2d-canvas",
                "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--mute-audio",
                "--js-flags=--max-old-space-size=256", "--renderer-process-limit=1",
                "--user-data-dir=" + prof, "--window-size=1600,900", "http://127.0.0.1:8765/?worker=1"]
        try:
            p = subprocess.Popen(args, creationflags=0x08000000, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            _jcc_worker["p"] = p
            _jcc_worker["born"] = time.time()
            _jcc_worker["ready"] = False
            _log("工作页已启动 pid=%s" % p.pid)
        except Exception as ex:
            _jcc_worker["next_try"] = time.time() + 15.0      # 启动失败：别每 5 秒重试刷日志
            _log("工作页启动失败：%s" % ex)

def _kill_worker_tree(pid):
    """只结束这个 PID 的进程树（taskkill /T /F：浏览器主进程 + 它名下的 renderer/gpu/utility 子进程）。"""
    if os.name != "nt":
        return
    try:
        subprocess.run(["taskkill", "/PID", str(int(pid)), "/T", "/F"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=0x08000000, timeout=5)
    except Exception:
        pass

def _sweep_worker_procs():
    """兜底清理：只结束命令行里带 .worker_profile 的 msedge（工作页专用 profile），绝不碰用户自己的 Edge。返回结束的进程数。"""
    if os.name != "nt":
        return 0
    ps = ("$ErrorActionPreference='SilentlyContinue';"
          "$ps = @(Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -like '*" + _WORKER_PROFILE + "*' });"
          "foreach ($p in $ps) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue };"
          "if ($ps.Count -gt 0) { $ps.Count } else { 0 }")
    try:
        r = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, encoding="utf-8", errors="replace", creationflags=0x08000000, timeout=15)
        lines = [x.strip() for x in (r.stdout or "").splitlines() if x.strip()]
        return int(lines[-1]) if lines and lines[-1].isdigit() else 0
    except Exception:
        return 0

def _stop_worker(reason="manual"):
    """主动结束无头工作页并清理它的进程树（系统提交内存不足/手动/TTL 到期换新）；返回是否真的停掉了一个活着的。
    reason="ttl"：寿命到期主动换新，不计入异常退出（不触发退避）；其余（闸门/手动）计入退出次数。
    先 taskkill /T 杀主进程树，再用命令行匹配 .worker_profile 的 msedge 兜底扫一遍，确保旧 renderer/gpu 不残留、新工作页能拿到 profile 锁。
    """
    with _worker_lock:
        p = _jcc_worker.get("p")
        if p is None:
            return False
        _jcc_worker["p"] = None
        _jcc_worker["born"] = 0.0
        _jcc_worker["ready"] = False
        alive = p.poll() is None
        if alive:
            try:
                _kill_worker_tree(p.pid)      # 先整树杀（主进程还活着时子进程都挂在树上）
            except Exception:
                pass
            try:
                p.terminate()
            except Exception:
                pass
            try:
                p.wait(timeout=3)
            except Exception:
                pass
            try:
                if _sweep_worker_procs():     # 兜底：只杀命令行带 .worker_profile 的 msedge
                    time.sleep(0.3)
                    _sweep_worker_procs()     # 再扫一遍确认刚结束的子进程都走了（新工作页要独占 .worker_profile）
            except Exception:
                pass
        if reason != "ttl":
            _note_worker_exit(time.time())
        return alive

def _worker_guard_tick():
    """守护/回收的一轮（每 ~5 秒，只做轻量判断）：
    1) 工作页死了（崩溃/被杀）→ 记一次异常退出；
    2) 活着但超过 WORKER_TTL → 主动回收旧进程树并立即换新（不计异常退出、不触发退避）；
    3) 没有存活的工作页（含闸门恢复后）→ 不在暂停中就立刻拉起；180 秒内异常退出/被闸门停掉 >=3 次则退避 300 秒。
    """
    with _worker_lock:
        now = time.time()
        p = _jcc_worker.get("p")
        if p is not None and p.poll() is not None:
            old_pid, code = p.pid, p.returncode
            _jcc_worker["p"] = None
            _jcc_worker["born"] = 0.0
            _jcc_worker["ready"] = False
            _note_worker_exit(now)
            _log("工作页已退出 pid=%s code=%s" % (old_pid, code))
            p = None
        if p is not None and _jcc_worker.get("born", 0.0) and now - _jcc_worker["born"] >= WORKER_TTL:
            old_pid, age, t0 = p.pid, now - _jcc_worker["born"], time.time()
            _stop_worker("ttl")               # 到期主动回收：不计入异常退出
            _log("工作页已运行 %.0f 秒（TTL=%.0f 秒），主动回收旧 pid=%s（清理 %.1fs）并立即换新" % (age, WORKER_TTL, old_pid, time.time() - t0))
            p = None
            now = time.time()
        if _gate["paused"]:                   # 内存闸门暂停期间不拉起，等回升时 _gate_check 立即调用这里
            return
        if _jcc_worker.get("p") is not None:
            return
        recent = [t for t in _jcc_worker.get("exits", []) if now - t < _EXIT_WINDOW]
        _jcc_worker["exits"] = recent
        if now < _jcc_worker.get("next_try", 0.0):
            return
        if len(recent) >= _EXIT_LIMIT:        # 短时间反复死/被闸门停掉→重启→死：先退避，别打成风暴
            _jcc_worker["next_try"] = now + _BACKOFF
            _log("工作页 %d 秒内已异常退出/被停 %d 次，暂停拉起，%d 秒后再试" % (int(_EXIT_WINDOW), len(recent), int(_BACKOFF)))
            return
        _launch_worker()

def _worker_guard():
    while True:
        time.sleep(_GUARD_EVERY)
        try:
            _worker_guard_tick()
        except Exception:
            pass

class Handler(BaseHTTPRequestHandler):
    server_version = "jcc-helper/0.1"
    pc_seen = 0.0      # 上一次认出电脑版对局画面的时间
    pc_known = 0.0     # 上一次知道自己在看什么画面（包括选秀、看别人）的时间
    scout_full = 0.0   # 上一次看对手时整屏识别（兜底）的时间，5 秒内不重复
    last_frame = None  # 最近一帧原图（调试用，只在内存里）

    def log_message(self, fmt, *args):  # 安静一点，只打印出错
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = unquote(urlparse(self.path).path)
        if path == "/api/status":
            eng = None
            try:
                eng = ocr_engine.get_engine().name
            except Exception as ex:
                eng = "不可用：%s" % str(ex).splitlines()[0]
            meta = _meta()
            hist_dir = os.path.join(DATA_DIR, "history")
            history = sorted(os.listdir(hist_dir)) if os.path.isdir(hist_dir) else []
            return self._json({"meta": meta, "ageHours": _age_hours(meta), "engine": eng, "history": history, "overlay": os.name == "nt", **state})
        if path == "/api/nativeframe":
            _native["ask"] = time.time()
            try: after = int(parse_qs(urlparse(self.path).query).get("after", ["0"])[0])
            except Exception: after = 0
            with _native_lock:
                seq, jpg, t, wv, hv = _native["seq"], _native["jpeg"], _native["t"], _native["w"], _native["h"]
            if not jpg or seq <= after or time.time() - t > 3.0:
                self.send_response(204); self.send_header("Cache-Control", "no-store"); self.end_headers(); return
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(jpg)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Frame-Seq", str(seq)); self.send_header("X-Frame-W", str(wv)); self.send_header("X-Frame-H", str(hv))
            self.end_headers()
            try: self.wfile.write(jpg)
            except Exception: pass
            return
        if path == "/api/worker":
            wp = _jcc_worker.get("p")
            alive = bool(wp and wp.poll() is None)
            age = (time.time() - _jcc_worker.get("born", 0.0)) if alive else 0.0
            return self._json({"alive": alive, "pid": wp.pid if alive else None, "age": round(age, 1), "ttl": WORKER_TTL,
                               "ready": bool(_jcc_worker.get("ready")), "paused": bool(_gate["paused"]),
                               "grabMs": list(_diag["grab"][-20:]), "ocrMs": list(_diag["ocr"][-20:])})
        if path == "/api/favcomps":
            return self._json({"favComps": list(_jcc_favs)})
        if path == "/api/state":
            return self._json({"t": _jcc_state["t"], "data": _jcc_state["data"]})
        if path == "/api/version":    # 网页文件的版本：变了就提醒刷新
            return self._json({"web": _web_version()})
        if path == "/api/evidence":   # 某棋子 x 星带满装备的真实对局成绩（按需查、按补丁缓存）
            q = parse_qs(urlparse(self.path).query)
            try:
                return self._json(update_data.evidence(q["hero"][0], int(q["star"][0])))
            except Exception as ex:
                return self._json({"error": str(ex)}, 502)
        if path == "/api/lineup":   # 这几个核心一起上场时，各自带什么装备名次更好（按需查、按补丁缓存）
            try:
                return self._json(update_data.lineup(parse_qs(urlparse(self.path).query)["heroes"][0].split(",")))
            except Exception as ex:
                return self._json({"error": str(ex)}, 502)
        if path == "/api/pack":      # 还有多少没打包、打包到哪了
            c, last = _collect(), _packer().latest()
            return self._json({**_pack, "left": None if _pack["busy"] else _packer().count(), "collect": c is not None, "upload": _link((c or {}).get("upload")), "last": last and os.path.basename(last)})
        if path == "/api/samples":   # 训练图采了多少
            return self._json(_samples().summary())
        if path == "/api/lastframe":  # 调试用：最近收到的那一帧原图（只在本机可取，不落盘）
            data = Handler.last_frame
            if not data:
                return self._json({"error": "还没有收到画面"}, 404)
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if path.startswith("/data/"):
            base, rel = STATIC["/data/"], path[len("/data/"):]
        else:
            base, rel = STATIC["/"], path.lstrip("/") or "index.html"
        full = os.path.realpath(os.path.join(base, rel))
        if not full.startswith(os.path.realpath(base) + os.sep) or not os.path.isfile(full):
            return self._json({"error": "not found"}, 404)
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        with open(full, "rb") as f:
            body = f.read()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        url = urlparse(self.path)
        path = url.path
        if self.headers.get("Origin") and urlparse(self.headers["Origin"]).hostname not in ("127.0.0.1", "localhost"):
            return self._json({"error": "只接受本机网页的请求"}, 403)      # 别的网站不能让它打包、存图
        if path == "/api/pack":
            if not _pack["busy"]:
                _pack.update(busy=True, n=0, total=0, result=None, error=None)
                threading.Thread(target=_run_pack, daemon=True).start()
            return self._json({"started": True})
        if path == "/api/packshow":
            last = _packer().latest()
            if last:
                _show(last)
            return self._json({"ok": bool(last)})
        if path == "/api/friendapp":      # 做一份给朋友的采集版
            try:
                r = json.loads(self.rfile.read(min(int(self.headers.get("Content-Length") or 0), 4096)) or b"{}")
                if r.get("upload") and not _link(r["upload"]):
                    return self._json({"error": "上传链接要以 https:// 开头"}, 400)
                f = _packer().app(_link(r.get("upload")))
                _show(f)
                return self._json({"file": os.path.basename(f), "mb": round(os.path.getsize(f) / 1e6, 1)})
            except Exception as ex:
                return self._json({"error": str(ex)}, 500)
        if path == "/api/ocr":
            q = parse_qs(url.query)
            native_mode = q.get("native") == ["1"]      # 工作页直通：不传图，服务端直接用刚抓的帧（已涂黑、已 1600x900）跑 OCR
            if native_mode: _native["ask"] = time.time()
            nseq = 0
            if native_mode:
                try: after = int(q.get("after", ["0"])[0])
                except Exception: after = 0
                with _native_lock:
                    nseq, data, nt = _native["seq"], _native["jpeg"], _native["t"]
                if not data or nseq <= after or time.time() - nt > 3.0:
                    return self._json({"nativeIdle": True, "nativeSeq": nseq})
            else:
                n = int(self.headers.get("Content-Length") or 0)
                if not 0 < n <= MAX_UPLOAD:
                    return self._json({"error": "图片为空或太大"}, 400)
                data = self.rfile.read(n)
            Handler.last_frame = data          # 调试用：留最近一帧原图在内存里（/api/lastframe）
            try:
                t0 = time.time()
                if q.get("icons") != ["1"]:
                    res = ocr_engine.recognize(data)
                    res["ms"] = int((time.time() - t0) * 1000)
                    return self._json(res)
                import cv2
                import numpy as np
                raw = data                                             # 存下来的是原来的画面，带鱼屏也不裁
                img, inset = pc_layout.flat(cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR))
                if inset is not None:                                  # 带鱼屏：整屏识别也用拼好的画面，位置才对得上
                    data = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 92])[1].tobytes()
                frame = _samples().add_frame(img, float(q.get("t", ["0"])[0]), q["collect"][0]) if q.get("collect") else None   # 采集训练图时才留帧
                scout = q.get("scout") == ["1"]        # tracker: 看别人棋盘时也要棋子识别 + 整屏 OCR（羁绊栏）
                units = _pool.submit(pc_units.read, img) if q.get("units") and (pc_layout.is_game(img) or scout) else None   # 场上每个棋子的星级、装备、长相，和文字同时读
                try:
                    res = pc_layout.read_choice(img) or pc_layout.read(img)      # 电脑版：选海克斯只读三张牌的名字；普通对局画面只读固定的几格
                    if not res and time.time() - Handler.pc_seen < 600:          # 选秀、看别人、打开了面板：只看阶段
                        res = pc_layout.read_other(img)
                        if not res and time.time() - Handler.pc_known < 8:       # 转场动画：不值得为它整屏识别几秒，等下一帧
                            res = {"engine": "RapidOCR（电脑版快速识别）", "width": img.shape[1], "height": img.shape[0], "boxes": [], "items": [], "pcOther": True}
                        elif res:
                            Handler.pc_known = time.time()
                except Exception:
                    traceback.print_exc()
                    res = None
                if res and res.get("pcOther"):
                    if res.get("pick"):
                        Handler.pc_seen = Handler.pc_known = time.time()
                    elif scout:
                        # 纯记牌器：看对手时要羁绊栏 + 棋子外观特征（不是自己的棋盘，别写进自己的账本）
                        try:
                            info = pc_layout.read_scout(img)      # 羁绊栏按格子读、名字牌只识别一小块：比整屏快一个量级
                            if info["rows"] >= 2:
                                res["panel"] = info["panel"]
                                res["boxes"] = res.get("boxes", []) + info["banner"]
                            # 记阵容模式只看羁绊行：关掉整屏 OCR 兜底（那步 1~3 秒很慢；读不出两行就等下一帧）
                            # 右侧玩家列表 + 正在看第几行（眼睛图标）：前端靠它把这次侦察记到正确的人头上
                            res["players"] = info["players"]
                            res["viewing"] = info["viewing"]
                            res["viewScore"] = info["viewScore"]
                            res["scout"] = True
                            if units:
                                res.update(units.result() or {})
                        except Exception:
                            traceback.print_exc()
                elif res:
                    Handler.pc_seen = Handler.pc_known = time.time()
                    if q.get("noitems"):
                        res["items"] = []
                    try:
                        res.update(units and units.result() or {})
                    except Exception:
                        traceback.print_exc()
                elif time.time() - Handler.pc_seen < 600:    # 正在打电脑版，但好几秒都认不出是什么画面（大厅、结算）：整屏读一遍文字就够了
                    if _overlay.active():      # 共享整个屏幕时小窗也在画面里，先涂掉
                        data = cv2.imencode(".jpg", overlay.mask(img.copy()), [cv2.IMWRITE_JPEG_QUALITY, 92])[1].tobytes()
                    res = ocr_engine.recognize(data)
                    res.update(items=[], pcOther=True)
                else:
                    icons = _pool.submit(_timed, icon_match.detect if not q.get("noitems") else lambda _: [], img)     # 散件图标和文字识别同时跑
                    res = ocr_engine.recognize(data)
                    try:
                        anchor = tuple(float(v) for v in q["gold"][0].split(",")[:2])
                    except (KeyError, ValueError):
                        anchor = None
                    try:    # 羁绊人数、金币这类小数字放大再读一次
                        zoom_read.refine(img, res, anchor if anchor and len(anchor) == 2 else None)
                    except Exception:
                        traceback.print_exc()
                    res["items"], res["iconMs"] = icons.result()
                res["frame"], res["inset"] = frame, inset
                res["web"] = _web_version()
                res["ms"] = int((time.time() - t0) * 1000)
                if native_mode:
                    _note_diag("ocr", [res["ms"], 1 if res.get("pcOther") else 0, dict(getattr(pc_layout, "_prof", {}))])
                if q.get("keep"):   # 校准用：存整屏画面（网页上勾了才存，只存本机）；存不了也不影响识别
                    try:
                        res["kept"], res["keptName"] = _samples().keep_frame(raw, res, q["keep"][0])
                    except OSError:
                        traceback.print_exc()
                if native_mode:
                    res["nativeSeq"] = nseq
                return self._json(res)
            except Exception as ex:
                traceback.print_exc()
                return self._json({"error": str(ex)}, 500)
        if path == "/api/sample":   # 采集训练图：买了哪张、或者一帧普通画面（只存本机）
            try:
                r = json.loads(self.rfile.read(min(int(self.headers.get("Content-Length") or 0), 4096)))
                return self._json(_samples().add_event(str(r["kind"]), r.get("session"), int(r["cur"]), r.get("prev"), str(r.get("label", ""))[:30]))
            except Exception as ex:
                return self._json({"error": str(ex)}, 400)
        if path == "/api/keepstate":   # 校准用：网页当时的推荐和买牌记录，存在整屏画面旁边
            try:
                r = json.loads(self.rfile.read(min(int(self.headers.get("Content-Length") or 0), 65536)))
                _samples().keep_state(r.get("session"), r.get("name"), r.get("state"))
                return self._json({"ok": True})
            except Exception as ex:
                return self._json({"error": str(ex)}, 400)
        if path == "/api/unitpic":   # 用户说了这张小图是谁：留着以后训练长相模型（只存本机）
            try:
                r = json.loads(self.rfile.read(min(int(self.headers.get("Content-Length") or 0), 65536)))
                return self._json({"ok": pc_units.keep_picture(str(r["name"]), str(r["pic"]))})
            except Exception as ex:
                return self._json({"error": str(ex)}, 400)
        if path == "/api/overlay":
            try:
                r = json.loads(self.rfile.read(min(int(self.headers.get("Content-Length") or 0), 16384)))
                return self._json({"ok": _overlay.send({k: r.get(k) for k in ("pos", "head", "rows", "tags", "picks", "inset", "players")})})
            except Exception as ex:
                return self._json({"error": str(ex)}, 400)
        if path == "/api/favcomps":
            try:
                r = json.loads(self.rfile.read(min(int(self.headers.get("Content-Length") or 0), 8192)) or b"{}")
                arr = r.get("favComps")
                if isinstance(arr, list):
                    _jcc_favs[:] = [str(x)[:40] for x in arr[:40]]
                    _save_favs()
                return self._json({"ok": True})
            except Exception as ex:
                return self._json({"ok": False, "error": str(ex)}, 400)
        if path == "/api/state":
            try:
                n = int(self.headers.get("Content-Length") or 0)
                r = json.loads(self.rfile.read(min(n, 400000)) or b"{}")
                if isinstance(r, dict):
                    _jcc_state["t"] = time.time(); _jcc_state["data"] = r
                    wp, born = _jcc_worker.get("p"), _jcc_worker.get("born", 0.0)
                    if wp is not None and born and not _jcc_worker.get("ready") and wp.poll() is None:
                        _jcc_worker["ready"] = True
                        _log("工作页已就绪 pid=%s：首个状态已上报（启动 %.1fs）" % (wp.pid, _jcc_state["t"] - born))
                return self._json({"ok": True})
            except Exception as ex:
                return self._json({"ok": False, "error": str(ex)}, 400)
        if path == "/api/update":
            started = False
            if not state["updating"]:
                threading.Thread(target=run_update, args=("手动更新",), daemon=True).start()
                started = True
            return self._json({"started": started, "updating": True})
        return self._json({"error": "not found"}, 404)


class Server(ThreadingHTTPServer):
    request_queue_size = 64                 # 默认只排 5 个：画面一变网页同时发好几个请求，排不上的在 Windows 上要等半秒再连，偶尔直接失败
    allow_reuse_address = os.name != "nt"   # Windows 上打开它，两个程序能同时占用同一个端口


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--no-update", action="store_true", help="不自动更新数据")
    ap.add_argument("--no-browser", action="store_true", help="不自动打开浏览器")
    a = ap.parse_args()
    url = "http://127.0.0.1:%d/" % a.port
    page_url = url + "?passive=1"           # 打开的网页为只读展示（可配置常用阵容）；抓帧/识别由服务端工作页负责
    try:
        srv = Server(("127.0.0.1", a.port), Handler)
    except OSError as ex:
        print("没有重复启动：端口 %d 已被占用，多半是助手已经开着了，直接用 %s 就行。（%s）" % (a.port, url, ex), flush=True)
        if not a.no_browser:
            webbrowser.open(page_url)
        return
    print("金铲铲记阵容已启动：%s （关闭这个窗口即可退出）" % url, flush=True)
    threading.Thread(target=watcher, args=(not a.no_update,), daemon=True).start()
    threading.Thread(target=ocr_engine.get_engine, daemon=True).start()  # 预热识别引擎
    threading.Thread(target=_native_loop, daemon=True).start()           # 原生采集：直接抓游戏窗口画面
    _gate_check(time.time())                                             # 启动前先看系统可提交内存：不足就不拉工作页
    _launch_worker()                                                     # 识别工作页（无头 Edge）：抓帧→OCR→HUD，不依赖用户网页是否被最小化
    threading.Thread(target=_worker_guard, daemon=True).start()         # 每 5 秒守护：TTL 到期回收换新 / 异常退出退避 / 缺失立即拉起
    if not a.no_browser:
        threading.Timer(1.0, lambda: webbrowser.open(page_url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
