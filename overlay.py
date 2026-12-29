#!/usr/bin/env python3
"""游戏上的透明小窗（只有 Windows）。

- 左上角（羁绊栏上面）一块半透明面板：第一行大字是现在做什么，下面是原因、装备、散件；那里没有按钮、棋子和文字
- 商店里“买 / 可留”的牌，在卡面顶上贴一小条
- 选海克斯时，每张牌的刷新按钮下面贴一条：选哪张、平均名次、还能不能换
- 鼠标点得穿、不抢焦点，只在游戏窗口在最前面时才显示；只画字，不碰游戏

server.py 启动它，从标准输入一行一行给 JSON；服务关掉（输入断开）它就退出。
内容格式：{"pos": "tl", "head": ["大字", "颜色"], "rows": [[["文字", "颜色"], …], …], "tags": [{"i": 第几张牌, "t": "文字", "c": "颜色"}], "picks": [同 tags，i 是第几张海克斯]}
每行第一段的颜色写 "key" 表示它是小标题（装备、散件…），后面的字对齐到同一列。

单独看效果：python overlay.py --demo 一张1600x900的图.jpg 输出.png
"""
import json
import os
import queue
import sys
import threading
import time

from PIL import Image, ImageDraw, ImageFont

H = 900                                           # 下面的坐标都按 1600×900 的画面写，实际按游戏窗口缩放
PANEL = {"tl": (8, 8, 428, 154), "bl": (8, 676, 320, 862)}        # 左上角；左下角（聊天提示上面），从下往上长
CARD_X, CARD_STEP, CARD_W, TAG_Y, TAG_H = 493, 171, 159, 768, 24   # 五张牌卡面顶上的一条：识别不读这里
PICK_X, PICK_Y, PICK_H = (451, 800, 1148), 691, 27                 # 三张海克斯：中间位置；贴在刷新按钮下面，那里什么都没有
FONT, LINE, PAD, HEAD, KEY = 15, 20.5, 8, 18, 38                  # HEAD：第一行的字号；KEY：小标题那一列的宽度
PLAYER_TOP, PLAYER_STEP = 173, 53.3                                # 右侧玩家框第 0 行名字的上沿 / 行距（1600x900）
BACK = (12, 14, 24, 150)                          # 底色和透明度
INK = {"": (236, 238, 245), "b": (255, 255, 255), "buy": (126, 240, 150), "hold": (255, 214, 102), "bad": (255, 128, 120),
       "warn": (255, 190, 92), "item": (140, 205, 255), "dim": (176, 182, 198)}
INK["key"] = (150, 158, 180)
BOLD = {"b", "buy", "hold", "bad", "warn"}
STALE = 5.0                                       # 这么久没有新内容就收起来
_fonts = {}


def font(size, bold):
    key = (size, bold)
    if key not in _fonts:
        for name in (("msyhbd.ttc", "simhei.ttf") if bold else ("msyh.ttc", "simsun.ttc")):
            try:
                _fonts[key] = ImageFont.truetype(os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts", name), size)
                break
            except OSError:
                continue
        else:
            _fonts[key] = ImageFont.load_default(size)
    return _fonts[key]


def hud_regions():
    """HUD 会盖住画面的区域（1600x900 坐标）。原生采集抓屏时先把这些块涂黑，免得 OCR 把小窗自己的字当成游戏内容（羁绊/推荐/已识别…）"""
    return [
        (0, 0, 446, 155),            # 左上：羁绊 · 来牌推荐 面板（面板最高到 y=154；游戏第一行羁绊从 y≈157 开始，别切到它）
        (1160, 142, 1412, 585),      # 右侧：玩家标签带（最高羁绊 / 已识别 / 确认阵容名）；右边缘 1412 不碰游戏玩家名（从 ~1415 起）
    ]


def clean(msg):
    """只留认识的内容，免得一条坏数据让小窗退出"""
    rows = [[(str(t)[:80], c if c in INK else "") for t, c in row][:12] for row in (msg.get("rows") or [])[:10]]
    def small(key, n):
        return [(int(t["i"]), str(t["t"])[:30], t.get("c") if t.get("c") in INK else "") for t in (msg.get(key) or [])[:n] if 0 <= int(t["i"]) < n]
    def players(arr):
        """右侧玩家框：i,t,c + 名字上方那行 up（最高羁绊 / 预估阵容）和颜色 uc"""
        out = []
        for t in (arr or [])[:8]:
            try:
                i = int(t["i"])
            except (KeyError, TypeError, ValueError):
                continue
            if not (0 <= i < 8):
                continue
            up = str(t.get("up") or "")[:24]
            uc = t.get("uc") if t.get("uc") in INK else ("item" if up else "")
            wr = str(t.get("wr") or "")[:16]
            wc = t.get("wc") if t.get("wc") in INK else ""
            out.append((i, str(t.get("t", ""))[:30], t.get("c") if t.get("c") in INK else "", up, uc, wr, wc))
        return out
    h = msg.get("head")
    head = (str(h[0])[:80], h[1] if h[1] in INK else "") if h and h[0] else None
    inset = msg.get("inset")
    return {"inset": float(inset) if isinstance(inset, (int, float)) and 0 <= inset < 3000 else None, "pos": msg.get("pos") if msg.get("pos") in PANEL else "tl", "head": head, "rows": [r for r in rows if r], "tags": small("tags", 5), "picks": small("picks", 3), "players": players(msg.get("players"))}


def wrap(row, size, width, lines):
    """一行内容按宽度折成几行，放不下的用 … 收尾。返回 [[(x, 文字, 颜色)]]"""
    out, x = [[]], 0.0
    for text, c in row:
        f, run, x0 = font(size, c in BOLD), "", x
        for ch in text:
            w = f.getlength(ch)
            if x + w > width:
                if len(out) == lines:
                    keep, dots = run, f.getlength("…")
                    while keep and x0 + f.getlength(keep) + dots > width:
                        keep = keep[:-1]
                    out[-1].append((x0, keep + "…", c))
                    return out
                out[-1].append((x0, run, c))
                out.append([])
                run, x, x0 = "", 0.0, 0.0
            run += ch
            x += w
        if run:
            out[-1].append((x0, run, c))
    return out


def panel(msg, k):
    """主面板的图。k = 游戏画面高 / 900。没有内容返回 None"""
    if not msg["rows"] and not msg["head"]:
        return None
    x0, y0, x1, y1 = PANEL[msg["pos"]]
    size, big, pad, width, room = round(FONT * k), round(HEAD * k), PAD * k, (x1 - x0 - 2 * PAD - 4) * k, (y1 - y0 - 2 * PAD) * k
    lines, y = [], 0.0                              # [(中线高度, [(x, 文字, 字体, 颜色)])]
    if msg["head"]:
        for ln in wrap([(msg["head"][0], "b")], big, width, 2):
            lines.append((y + 0.64 * big, [(x, t, font(big, True), msg["head"][1] or "b") for x, t, _ in ln]))
            y += 1.32 * big
        y += 2 * k
    for row in msg["rows"]:
        if y + LINE * k > room + 1:
            break
        col = KEY * k if row[0][1] == "key" else 0
        ln = wrap(row[1:] if col else row, size, width - col, 1)[0]
        lines.append((y + LINE * k / 2, [(0, row[0][0], font(size, False), "key")] * bool(col) + [(x + col, t, font(size, c in BOLD), c) for x, t, c in ln]))
        y += LINE * k
    left = pad + 4 * k                              # 左边一条竖线：颜色 = 急不急
    wide = max(x + f.getlength(t) for _, ln in lines for x, t, f, _ in ln)
    im = Image.new("RGBA", (round(wide + left + pad), round(y + 2 * pad)))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((0, 0, im.width - 1, im.height - 1), 6 * k, BACK)
    if msg["head"]:
        d.rounded_rectangle((3 * k, pad, 6 * k, im.height - pad), 1.5 * k, INK[msg["head"][1] or "item"] + (255,))
    for mid, ln in lines:
        for x, t, f, c in ln:
            d.text((left + x, pad + mid), t, INK[c] + (255,), f, anchor="lm", stroke_width=max(1, round(k)), stroke_fill=(0, 0, 0, 210))
    return im


def tag(text, c, k, size=13, high=TAG_H, width=CARD_W - 10):
    """一张牌上的小条"""
    size, pad = round(size * k), 5 * k
    (ln,) = wrap([(text, c if c in BOLD else "b")], size, width * k, 1)
    x, t, cc = ln[0]
    f = font(size, cc in BOLD)
    im = Image.new("RGBA", (round(f.getlength(t) + 2 * pad), round(high * k)))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((0, 0, im.width - 1, im.height - 1), 5 * k, (12, 14, 24, 185), INK[cc] + (230,), max(1, round(k)))
    d.text((pad, im.height / 2), t, INK[cc] + (255,), f, anchor="lm", stroke_width=max(1, round(k * 0.6)), stroke_fill=(0, 0, 0, 220))
    return im


def layout(msg, w, h):
    """画好的每一块和它在游戏画面里的位置：[(图, x, y)]。游戏不是 16:9 时按居中的 16:9 算；带鱼屏上左上角的面板跟着羁绊栏走（inset = 界面离屏幕左边多远）"""
    k = min(w / 1600, h / H)
    ox, oy = (w - 1600 * k) / 2, (h - H * k) / 2
    out, im = [], panel(msg, k)
    if im:
        x0, y0, _, y1 = PANEL[msg["pos"]]
        left = ox if msg["inset"] is None else min(ox, msg["inset"] * k)
        out.append((im, round(left + x0 * k), round(oy + (y0 * k if msg["pos"] == "tl" else y1 * k - im.height))))
    for i, t, c in msg["tags"]:
        out.append((tag(t, c, k), round(ox + (CARD_X + i * CARD_STEP + 4) * k), round(oy + TAG_Y * k)))
    for i, t, c in msg["picks"]:
        im = tag(t, c, k, 16, PICK_H, 320)
        out.append((im, round(ox + PICK_X[i] * k - im.width / 2), round(oy + PICK_Y * k)))
    # 右边玩家框：每行名字左边贴「已识别 / 未识别」（i = 从上到下第几位，0..7）；
    # 有 top（最高羁绊 / 预估阵容）就贴在它上方一行，右对齐到同一个右边界（不挡名字、不挡血量数字）
    for pl in msg.get("players", []):
        i, t, c, up, uc = pl[:5]
        wr = pl[5] if len(pl) > 5 else ""
        wc = pl[6] if len(pl) > 6 else ""
        im = tag(t, c, k, 13, 24, 80)
        top = PLAYER_TOP + PLAYER_STEP * i
        out.append((im, round(ox + 1406 * k - im.width), round(oy + top * k)))
        if up:
            im2 = tag(up, uc or "item", k, 12, 22, 210)   # 右侧玩家上方：前两个羁绊（最长约 20 字），放宽到 210 不被截断；右对齐 1406，左伸最远 ~1196 仍在涂黑区 1160 内
            out.append((im2, round(ox + 1406 * k - im2.width), round(oy + (top - 24) * k)))
        if wr:
            wcol = wc if wc in INK else ("hold" if wr.startswith("预估") else ("dim" if wr.startswith("未") or wr == "未侦察" else "buy"))
            im3 = tag(wr, wcol, k, 12, 22, 230)
            out.append((im3, round(ox + 1406 * k - im.width - im3.width - 4 * k), round(oy + top * k)))   # 贴在最左边：HUD 右边玩家栏内
    return out


def mask(img):
    """整屏读文字之前，把小窗会出现的地方涂黑：共享整个屏幕时它也会被拍进去，别把推荐当成游戏里的字"""
    h, w = img.shape[:2]
    for x0, y0, x1, y1 in (*PANEL.values(), (CARD_X, TAG_Y, CARD_X + 5 * CARD_STEP, TAG_Y + TAG_H), (PICK_X[0] - 165, PICK_Y, PICK_X[2] + 165, PICK_Y + PICK_H)):
        img[int(y0 * h / H):int(y1 * h / H) + 1, int(x0 * w / 1600):int(x1 * w / 1600) + 1] = 0
    return img


# ---------------- 窗口（下面只在 Windows 上跑） ----------------

BROWSERS = ("Chrome_WidgetWin", "MozillaWindowClass", "Progman", "WorkerW", "CabinetWClass", "ConsoleWindowClass", "CASCADIA_HOSTING_WINDOW_CLASS")


def is_game(title, cls, whole):
    """最前面的窗口是不是游戏：看标题；标题认不出时，占满整个屏幕、又不是浏览器或桌面的也算"""
    if cls.startswith(BROWSERS) or "启动器" in title:
        return False
    return "金铲铲之战" in title or whole


def run():
    import ctypes
    from ctypes import wintypes as wt

    u, g = ctypes.WinDLL("user32", use_last_error=True), ctypes.WinDLL("gdi32", use_last_error=True)
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    LRESULT = ctypes.c_ssize_t
    PROC = ctypes.WINFUNCTYPE(LRESULT, wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)

    class WNDCLASS(ctypes.Structure):
        _fields_ = [("style", wt.UINT), ("proc", PROC), ("a", ctypes.c_int), ("b", ctypes.c_int), ("inst", wt.HINSTANCE), ("icon", wt.HANDLE),
                    ("cursor", wt.HANDLE), ("brush", wt.HANDLE), ("menu", wt.LPCWSTR), ("name", wt.LPCWSTR)]

    class BLEND(ctypes.Structure):
        _fields_ = [("op", ctypes.c_byte), ("flags", ctypes.c_byte), ("alpha", ctypes.c_ubyte), ("fmt", ctypes.c_byte)]

    class BITMAP(ctypes.Structure):
        _fields_ = [("size", wt.DWORD), ("w", wt.LONG), ("h", wt.LONG), ("planes", wt.WORD), ("bits", wt.WORD), ("comp", wt.DWORD), ("img", wt.DWORD),
                    ("xp", wt.LONG), ("yp", wt.LONG), ("used", wt.DWORD), ("imp", wt.DWORD)]

    class MONITOR(ctypes.Structure):
        _fields_ = [("size", wt.DWORD), ("all", wt.RECT), ("work", wt.RECT), ("flags", wt.DWORD)]

    def sig(f, res, *args):
        f.restype, f.argtypes = res, args
        return f

    sig(k32.GetModuleHandleW, wt.HINSTANCE, wt.LPCWSTR)
    sig(u.DefWindowProcW, LRESULT, wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)
    sig(u.RegisterClassW, wt.ATOM, ctypes.POINTER(WNDCLASS))
    sig(u.CreateWindowExW, wt.HWND, wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.HWND, wt.HMENU, wt.HINSTANCE, wt.LPVOID)
    sig(u.SetWindowPos, wt.BOOL, wt.HWND, wt.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.UINT)
    sig(u.UpdateLayeredWindow, wt.BOOL, wt.HWND, wt.HDC, ctypes.POINTER(wt.POINT), ctypes.POINTER(wt.SIZE), wt.HDC, ctypes.POINTER(wt.POINT), wt.COLORREF, ctypes.POINTER(BLEND), wt.DWORD)
    sig(u.ShowWindow, wt.BOOL, wt.HWND, ctypes.c_int)
    sig(u.GetDC, wt.HDC, wt.HWND)
    sig(u.ReleaseDC, ctypes.c_int, wt.HWND, wt.HDC)
    sig(u.GetForegroundWindow, wt.HWND)
    sig(u.GetWindowTextW, ctypes.c_int, wt.HWND, wt.LPWSTR, ctypes.c_int)
    sig(u.GetClassNameW, ctypes.c_int, wt.HWND, wt.LPWSTR, ctypes.c_int)
    sig(u.GetClientRect, wt.BOOL, wt.HWND, ctypes.POINTER(wt.RECT))
    sig(u.ClientToScreen, wt.BOOL, wt.HWND, ctypes.POINTER(wt.POINT))
    sig(u.MonitorFromWindow, wt.HANDLE, wt.HWND, wt.DWORD)
    sig(u.GetMonitorInfoW, wt.BOOL, wt.HANDLE, ctypes.POINTER(MONITOR))
    sig(u.PeekMessageW, wt.BOOL, ctypes.POINTER(wt.MSG), wt.HWND, wt.UINT, wt.UINT, wt.UINT)
    sig(u.DispatchMessageW, LRESULT, ctypes.POINTER(wt.MSG))
    sig(g.CreateCompatibleDC, wt.HDC, wt.HDC)
    sig(g.CreateDIBSection, wt.HBITMAP, wt.HDC, ctypes.POINTER(BITMAP), wt.UINT, ctypes.POINTER(ctypes.c_void_p), wt.HANDLE, wt.DWORD)
    sig(g.SelectObject, wt.HGDIOBJ, wt.HDC, wt.HGDIOBJ)
    sig(g.DeleteObject, wt.BOOL, wt.HGDIOBJ)
    sig(g.DeleteDC, wt.BOOL, wt.HDC)
    try:
        sig(u.SetProcessDpiAwarenessContext, wt.BOOL, wt.HANDLE)(wt.HANDLE(-4))      # 坐标都用真实像素
    except AttributeError:
        u.SetProcessDPIAware()

    inst, proc = k32.GetModuleHandleW(None), PROC(lambda h, m, w, l: u.DefWindowProcW(h, m, w, l))
    cls = WNDCLASS(proc=proc, inst=inst, name="JccHelperOverlay")
    u.RegisterClassW(ctypes.byref(cls))
    TOP = wt.HWND(-1)

    class Layer:
        def __init__(self):
            # 分层 | 鼠标穿透 | 置顶 | 不进任务栏 | 不抢焦点
            self.h = u.CreateWindowExW(0x80000 | 0x20 | 0x8 | 0x80 | 0x8000000, "JccHelperOverlay", "铲铲推荐小窗", 0x80000000, 0, 0, 1, 1, None, None, inst, None)
            if not self.h:
                raise ctypes.WinError(ctypes.get_last_error())
            self.on = False

        def draw(self, im, x, y):
            import numpy as np
            a = np.asarray(im).astype(np.uint16)
            al = a[..., 3:]
            px = np.concatenate([(a[..., 2::-1] * al + 127) // 255, al], 2).astype(np.uint8).tobytes()     # 预乘透明度的 BGRA
            scr = u.GetDC(None)
            mem, bits = g.CreateCompatibleDC(scr), ctypes.c_void_p()
            bmi = BITMAP(size=ctypes.sizeof(BITMAP), w=im.width, h=-im.height, planes=1, bits=32)
            bmp = g.CreateDIBSection(mem, ctypes.byref(bmi), 0, ctypes.byref(bits), None, 0)
            ctypes.memmove(bits, px, len(px))
            old = g.SelectObject(mem, bmp)
            u.UpdateLayeredWindow(self.h, scr, ctypes.byref(wt.POINT(x, y)), ctypes.byref(wt.SIZE(im.width, im.height)), mem, ctypes.byref(wt.POINT(0, 0)), 0, ctypes.byref(BLEND(0, 0, 255, 1)), 2)
            g.SelectObject(mem, old)
            g.DeleteObject(bmp)
            g.DeleteDC(mem)
            u.ReleaseDC(None, scr)
            if not self.on:
                u.ShowWindow(self.h, 4)      # 显示但不激活
                self.on = True

        def hide(self):
            if self.on:
                u.ShowWindow(self.h, 0)
                self.on = False

        def raise_(self):
            if self.on:
                u.SetWindowPos(self.h, TOP, 0, 0, 0, 0, 0x1 | 0x2 | 0x10)     # 不移动、不改大小、不激活，只保持在最上面

    def game_rect():
        """游戏画面在屏幕上的位置 (x, y, 宽, 高)；最前面的不是游戏就返回 None"""
        h = u.GetForegroundWindow()
        if not h:
            return None
        t, c, r, p = ctypes.create_unicode_buffer(200), ctypes.create_unicode_buffer(200), wt.RECT(), wt.POINT(0, 0)
        u.GetWindowTextW(h, t, 200)
        u.GetClassNameW(h, c, 200)
        u.GetClientRect(h, ctypes.byref(r))
        u.ClientToScreen(h, ctypes.byref(p))
        m = MONITOR(size=ctypes.sizeof(MONITOR))
        u.GetMonitorInfoW(u.MonitorFromWindow(h, 2), ctypes.byref(m))
        rect = (p.x, p.y, r.right, r.bottom)
        whole = rect == (m.all.left, m.all.top, m.all.right - m.all.left, m.all.bottom - m.all.top)
        return rect if is_game(t.value, c.value, whole) and r.right >= 640 and r.bottom >= 360 else None

    box, dead = queue.Queue(), threading.Event()

    def reader():
        for line in sys.stdin.buffer:
            try:
                box.put(clean(json.loads(line)))
            except (ValueError, TypeError, KeyError, AttributeError) as ex:
                print("小窗收到看不懂的内容：%s" % ex, file=sys.stderr, flush=True)
        dead.set()

    threading.Thread(target=reader, daemon=True).start()
    layers = [Layer() for _ in range(40)]           # 1 面板 + 5 牌标签 + 3 选牌 + 8 玩家 × (已识别 + 最高羁绊 + 胜率) = 最多 33 个图层
    msg, at, drawn, top = None, 0.0, None, 0.0
    m = wt.MSG()
    while not dead.is_set():
        while u.PeekMessageW(ctypes.byref(m), None, 0, 0, 1):
            u.DispatchMessageW(ctypes.byref(m))
        try:
            msg, at = box.get(timeout=0.1), time.time()
            while not box.empty():
                msg = box.get_nowait()
        except queue.Empty:
            pass
        now = time.time()
        rect = game_rect() if msg and now - at < STALE and (msg["rows"] or msg["head"] or msg["tags"] or msg["picks"]) else None
        want = (rect, json.dumps(msg, ensure_ascii=False)) if rect else None
        if want != drawn:
            items = layout(msg, rect[2], rect[3]) if rect else []
            for i, ly in enumerate(layers):
                if i < len(items):
                    im, x, y = items[i]
                    ly.draw(im, rect[0] + x, rect[1] + y)
                else:
                    ly.hide()
            drawn = want
        if rect and now - top > 2:
            top = now
            for ly in layers:
                ly.raise_()


class Feeder:
    """服务端用：需要时启动小窗，把内容喂给它。小窗退了会再开，但最多 10 秒开一次"""

    def __init__(self):
        self.lock, self.p, self.born = threading.Lock(), None, 0.0
        self.last = 0.0            # 上一次有内容的时间

    def active(self):
        return time.time() - self.last < STALE + 1

    def send(self, msg):
        if os.name != "nt":
            return False
        if msg.get("rows") or msg.get("head"):
            self.last = time.time()
        with self.lock:
            if self.p is None or self.p.poll() is not None:
                if time.time() - self.born < 10 or not (msg.get("rows") or msg.get("head")):
                    return False
                import subprocess
                self.born = time.time()
                self.p = subprocess.Popen([sys.executable, os.path.abspath(__file__)], stdin=subprocess.PIPE, creationflags=0x08000000)     # 不弹黑框
            try:
                self.p.stdin.write(json.dumps(msg, ensure_ascii=False).encode("utf-8") + b"\n")
                self.p.stdin.flush()
                return True
            except OSError:
                self.p = None
                return False


def demo(src, dst):
    im = Image.open(src).convert("RGBA")
    msg = clean(json.load(sys.stdin))
    for piece, x, y in layout(msg, *im.size):
        im.alpha_composite(piece, (x, y))
    im.convert("RGB").save(dst)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--demo"]:
        demo(*sys.argv[2:4])
    else:
        run()
