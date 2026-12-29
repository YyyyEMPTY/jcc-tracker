"""电脑版（16:9）：读自己场上和备战席每个棋子的 位置、星级、身上的装备、长相特征。

都从头顶的绿色血条出发（敌人是别的颜色，不会读进来）：
  血条左边的小标记 = 星级；血条下面三个 21×21 的小图标 = 装备；再下面 = 棋子本身。
是谁由网页端 web/units.js 决定：它知道场上有哪几个棋子（羁绊栏反推），一对一配上就行。

装备小图标的样子：worn_icons/<装备 id>.png 是从真实对局画面里剪的；没剪到的用 jccdata/icons/ 里的原图缩小（update_data.py 下载）。
两边都没有的装备读成 "?"。光明版和普通版图案一样，只多一圈金边，所以先认图案、再看边。
长相模型 models/board.onnx 只在本机（train/board.py 训练），没有它也能读星级和装备，只是不知道是谁。
像素都是 1600×900 时的，2026-12-13 在两局（738 张）上量的。
"""
import base64
import glob
import json
import os
import re
import threading
import time

import cv2
import numpy as np

ROOT = os.path.dirname(os.path.abspath(__file__))
MODEL = os.path.join(ROOT, "models", "board.onnx")
W, H = 1600, 900
Y0, Y1, BAR = 90, 720, 50          # 在这个高度范围里找血条；血条宽度
BENCH_Y = 560                      # 血条在这以下 = 备战席
CROP = 115                         # 棋子小图：血条左端往左 30、往下 12 开始，115×115（上沿正好是装备那一行）

_lock = threading.Lock()
_icons = _net = _stars = None
EDGE = np.ones((21, 21), bool)
EDGE[0], EDGE[20], EDGE[:, 0], EDGE[:, 20], EDGE[3:18, 3:18] = False, False, False, False, False      # 图标最外面两圈


def bars(img):
    """自己的绿色血条，返回 [(x, y)]：x = 绿色左端，y = 绿色第一行。"""
    c = img[Y0:Y1]
    hsv = cv2.cvtColor(c, cv2.COLOR_BGR2HSV)
    green = cv2.inRange(hsv, (42, 51, 131), (74, 255, 255))
    under = cv2.inRange(c, (0, 0, 0), (94, 94, 94)) | cv2.inRange(hsv, (85, 91, 0), (118, 255, 189))      # 下面是黑底或蓝条
    n, w = c.shape[:2]

    def run(m, k):      # 从这里往右 k 个像素里有几个是
        return cv2.boxFilter(m // 255, cv2.CV_8U, (k, 1), anchor=(0, 0), normalize=False, borderType=cv2.BORDER_CONSTANT)

    g = run(green, BAR)
    top = cv2.min(cv2.min(g[:n - 8], g[1:n - 7]), g[2:n - 6])                          # 连续 3 行绿
    ys, xs = np.nonzero((top >= 0.72 * BAR) & (g[6:n - 2] <= 0.5 * BAR))               # 绝大多数地方到这里就排除了，剩下的才细看
    if not len(ys):
        return []
    k, end = run(under, BAR), run(green, 4)
    low = np.max([np.min([k[ys + d + j, xs] for j in range(3)], 0) for d in (3, 4, 5)], 0)
    edge = np.where(xs + BAR + 8 < w, end[ys, np.minimum(xs + BAR + 8, w - 1)], 0)     # 右端再往外不能还是绿的（草地）
    ok = (low >= 0.8 * BAR) & (edge <= 2)
    ys, xs, sc = ys[ok], xs[ok], (top[ys, xs].astype(int) + low)[ok]
    out = []
    while len(sc) and len(out) < 40:
        i = int(sc.argmax())                               # 同分取最上面、最左边的
        y, x = int(ys[i]), int(xs[i])
        out.append((x, y + Y0))
        far = (abs(ys - y) > 6) | (abs(xs - x) > 40)
        ys, xs, sc = ys[far], xs[far], sc[far]
    return sorted(out, key=lambda b: (b[1], b[0]))


def _marks():
    """三种星级标记的标准图（worn_icons/star1~3.png，透明的地方不比）。"""
    global _stars
    if _stars is None:
        _stars = []
        for k in (1, 2, 3):
            p = os.path.join(ROOT, "worn_icons", "star%d.png" % k)
            if os.path.exists(p):
                im = cv2.imdecode(np.fromfile(p, np.uint8), cv2.IMREAD_UNCHANGED).astype(np.float32)
                _stars.append((k, im[..., :3], np.dstack([im[..., 3] / 255] * 3)))
    return _stars


def star(pad, x, y):
    """血条左边的标记：铜色小箭头 1 星、银蓝菱形 2 星、金色双箭头 3 星；都不像返回 0（多半不是血条）。
    比的是形状，所以别人场地偏蓝、偏紫的画面也认得准。pad 是左边多留了 60 像素的画面。"""
    c = pad[max(0, y - 11):y + 17, x + 60 - 27:x + 60 + 14].astype(np.float32)
    got = []
    for k, t, m in _marks():
        if c.shape[0] >= t.shape[0] and c.shape[1] >= t.shape[1]:
            r = cv2.matchTemplate(c, t, cv2.TM_CCOEFF_NORMED, mask=m)
            got.append((float(r[np.isfinite(r) & (np.abs(r) <= 1.01)].max(initial=-1)), k))
    got.sort(reverse=True)
    # 三种标记形状差别大，但 3★ 的双箭头里就含一个 1★ 箭头，只看最高分会打平，
    # 3★ 会被当成"不是血条"丢掉。改成各自分数线：3★ 和 2★ 的线互不重叠（实测 1★ 的双箭头分最高 0.42）。
    d = {k: s for s, k in got}
    if d.get(3, 0) >= 0.5:
        return 3
    if d.get(2, 0) >= 0.5:
        return 2
    if d.get(1, 0) >= 0.6:
        return 1
    return 0


def _norm(a):
    """每个颜色通道各自减掉平均再归一；平的底色没有对比度，分数自然低。"""
    a = a.astype(np.float32)
    a = (a - a.mean((1, 2), keepdims=True)).reshape(len(a), -1)
    return a / np.maximum(np.linalg.norm(a, axis=1, keepdims=True), 14 * a.shape[1] ** 0.5)


def _load_icons():
    """→ 名字, 比对用的标准图, 平均颜色, {普通装备: ([普通版标准图], 光明版标准图)}"""
    global _icons
    with _lock:
        if _icons is None:
            try:
                with open(os.path.join(ROOT, "jccdata", "gamedata.json"), encoding="utf-8") as f:
                    names = {str(i["id"]): i["name"] for i in json.load(f)["items"]}
            except (OSError, ValueError, KeyError):
                names = {}
            known, ns, ims, gold = set(names.values()), [], [], {}
            for p in sorted(glob.glob(os.path.join(ROOT, "worn_icons", "*.png"))):
                n = names.get(os.path.basename(p)[:-4].split("_")[0])
                im = cv2.imdecode(np.fromfile(p, np.uint8), cv2.IMREAD_COLOR)
                if n and im is not None and im.shape == (21, 21, 3):
                    ns.append(n)
                    ims.append(im)
            cut = set(ns)
            for p in sorted(glob.glob(os.path.join(ROOT, "jccdata", "icons", "*.png"))):
                n = names.get(os.path.basename(p)[:-4])
                im = None if not n or n in cut else cv2.imdecode(np.fromfile(p, np.uint8), cv2.IMREAD_COLOR)
                if im is None:
                    continue
                im = cv2.copyMakeBorder(cv2.resize(im, (19, 19), interpolation=cv2.INTER_AREA), 1, 1, 1, 1, cv2.BORDER_REPLICATE)
                if n.startswith("光明版") and n[3:] in known:          # 图案和普通版一样，当作普通版的又一张标准图
                    n = n[3:]
                    gold[n] = im.astype(np.float32)
                ns.append(n)
                ims.append(im)
            edges = {n: ([i.astype(np.float32) for m, i in zip(ns, ims) if m == n and not np.array_equal(i, g)], g) for n, g in gold.items()}
            ims = np.stack(ims) if ims else np.zeros((0, 21, 21, 3), np.uint8)
            shift = [(a, b) for a in (-1, 0, 1) for b in (-1, 0, 1)]          # 图标会差一个像素，上下左右各挪一格来比
            tp = {r: [_norm(ims[:, 3 + a:3 + a + r, 3 + b:18 + b]) for a, b in shift] if ns else [] for r in (15, 8)}
            _icons = ns, tp, ims[:, 3:18, 3:18].astype(np.float32).mean((1, 2)) if ns else None, edges
        return _icons


def _gold_edge(x, plain, gold):
    """这件装备的边框更像光明版（一圈金边）还是普通版。真实普通装备 1968 个里误报 1 个；还没见过真的光明装备，是用原图模拟着调的。"""
    x = x.astype(np.float32)

    def far(t):
        return min(np.abs(np.roll(x, (a, b), (0, 1))[EDGE] - t[EDGE]).mean() for a in (-1, 0, 1) for b in (-1, 0, 1))
    return bool(plain) and min(map(far, plain)) - far(gold) > -5


def reload():
    """装备图标或装备名单更新后叫一次。"""
    global _icons
    with _lock:
        _icons = None


def worn(slots):
    """[21×21 小图] → [装备名 / None]。数字会盖住图标下半截，所以上半截也单独比一次。"""
    ns, tp, tone, edges = _load_icons()
    if not ns or not len(slots):
        return [None] * len(slots)
    X = np.stack(slots)
    full, top = (np.max([_norm(X[:, 3:3 + r, 3:18]) @ t.T for t in tp[r]], 0) for r in (15, 8))
    b, i = full.argmax(1), np.arange(len(X))
    off = np.abs(X[:, 3:18, 3:18].astype(np.float32).mean((1, 2)) - tone[b]).max(1)
    nm = np.array(ns)
    lead = full[i, b] - np.where(nm[None] == nm[b][:, None], -1, full).max(1)          # 比第二像的那件装备领先多少
    ok = ((full[i, b] >= 0.75)
          | ((full[i, b] >= 0.5) & (top[i, b] >= 0.5) & (off < np.minimum(30, 21 + 30 * lead)))          # 颜色差得多，就要领先得多（头发、地板会这样混进来）
          | ((full[i, b] >= 0.42) & (lead >= 0.1) & (off < 10)))
    out = [ns[k] if o else None for k, o in zip(b, ok)]
    return ["光明版" + n if n in edges and _gold_edge(x, *edges[n]) else n for n, x in zip(out, slots)]


def _session():
    global _net
    with _lock:
        if _net is None:
            _net = False
            if os.path.exists(MODEL):
                try:
                    import onnxruntime as ort
                    o = ort.SessionOptions()
                    o.intra_op_num_threads, o.log_severity_level = 4, 3
                    s = ort.InferenceSession(MODEL, o, providers=["CPUExecutionProvider"])
                    _net = s, json.loads(s.get_modelmeta().custom_metadata_map["names"]), s.get_modelmeta().custom_metadata_map.get("ver", "")
                except Exception as ex:      # 模型坏了就当没有
                    print("棋子长相模型打不开：", ex)
        return _net


def keep_picture(name, pic):
    """用户认过的棋子小图存进 train/.runtime/board/<名字>/，train/board.py 训练时用。"""
    name = re.sub(r'[\\/:*?"<>|.]', "", name)[:20]
    data = base64.b64decode(pic.split(",", 1)[1])
    if not name or cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR) is None:
        return False
    folder = os.path.join(ROOT, "train", ".runtime", "board", name)
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(folder, "u%d.jpg" % int(time.time() * 1000)), "wb") as f:
        f.write(data)
    return True


def read(img):
    """返回 {"units": [...], "looks": 模型版本或 None}；画面不是 16:9 返回 None。"""
    h, w = img.shape[:2]
    if abs(w / h - 16 / 9) > 0.03:
        return None
    if (w, h) != (W, H):
        img = cv2.resize(img, (W, H), interpolation=cv2.INTER_AREA)
    pad = cv2.copyMakeBorder(img, 0, 60, 60, 80, cv2.BORDER_REPLICATE)
    found = [(x, y, star(pad, x, y)) for x, y in bars(img)]
    found = [f for f in found if f[2]]                     # 没有星级标记的多半不是血条
    if not found:
        return {"units": [], "looks": None}
    slots = [pad[y + 12:y + 33, x + 50 + 22 * k:x + 71 + 22 * k] for x, y, _ in found for k in range(3)]
    it, units = worn(slots), []
    for i, (x, y, s) in enumerate(found):
        three = it[3 * i:3 * i + 3]
        n = max((k + 1 for k in range(3) if three[k]), default=0)      # 装备从左往右排，中间认不出的是没收录的
        units.append({"x": x, "y": y, "star": s, "bench": y >= BENCH_Y, "items": [a or "?" for a in three[:n]]})
    net = _session()
    if net:
        crops = [cv2.resize(pad[y + 12:y + 12 + CROP, x + 30:x + 30 + CROP], (128, 128), interpolation=cv2.INTER_LINEAR) for x, y, _ in found]
        e, s = net[0].run(None, {"x": np.stack(crops)})
        for u, a, b in zip(units, e, s):
            u["e"] = [int(round(float(v) * 127)) for v in a]
            u["s"] = {net[1][k]: round(float(b[k]), 3) for k in np.argsort(-b) if b[k] > 0.2}
    return {"units": units, "looks": net[2] if net else None, "known": net[1] if net else []}
