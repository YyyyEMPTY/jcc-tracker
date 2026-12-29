"""截图里的散件图标识别（OpenCV 多尺度模板匹配）。

只认 10 个基础散件（暴风之剑、反曲之弓……金锅锅），图标来自 jccdata/icons/（update_data.py 会下载）。
装备栏里的散件图标大小大约是画面高度的 3%~9%；装备在棋子身上的小图标太小，不在识别范围内。

为了少出错：
- 只用图标中间 70% 做模板，避开游戏里额外加的边框；
- 一个位置上最像的图标要明显比第二像的更像，否则不算；
- 同一张图里的散件图标大小应该一致，尺度离群的结果丢掉。
"""
import json
import os
import threading
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(ROOT, "jccdata")
ICON_DIR = os.path.join(DATA, "icons")

WORK_H = 540                 # 先把画面缩到这个高度再匹配，速度快
SIZE_RANGE = (0.03, 0.09)    # 图标边长 / 画面高度
SCALE_STEPS = 10
THRESHOLD = 0.78             # 初筛相似度下限（TM_CCOEFF_NORMED），真正把关靠原图核验
MARGIN = 0.08                # 核验时：最像与第二像的差距下限
COARSE_MARGIN = 0.04         # 初筛时的差距下限
INNER = 0.70                 # 模板只取中间这一部分
MIN_STD = 22                 # 候选区域灰度标准差下限（图标是高对比原画，平坦区域直接排除）
VERIFY_COLOR = 0.75          # 原图分辨率二次核验：彩色相似度下限
VERIFY_GRAY = 0.70           # 原图分辨率二次核验：灰度结构相似度下限
FULL_SEARCH_EVERY = 5        # 记住尺度后，每隔几次做一次全尺度搜索

_lock = threading.Lock()
_workers = ThreadPoolExecutor(4)   # 10 个模板分给几个线程同时比，结果不变
_templates = None
_state = {"scale": None, "calls": 0}


def _load_templates():
    """返回 [(name, inner_bgr_96)]；图标缺失时返回空列表。"""
    try:
        with open(os.path.join(DATA, "gamedata.json"), encoding="utf-8") as f:
            items = json.load(f)["items"]
    except (OSError, ValueError, KeyError):
        return []
    out = []
    for it in items:
        if it.get("type") != "基础装备":
            continue
        path = os.path.join(ICON_DIR, "%s.png" % it["id"])
        if not os.path.exists(path):
            continue
        # 不用 cv2.imread：Windows 上路径带中文时它读不出来
        img = cv2.imdecode(np.fromfile(path, np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            continue
        img = cv2.resize(img, (96, 96), interpolation=cv2.INTER_AREA)
        m = int(96 * (1 - INNER) / 2)
        out.append((it["name"], img[m:96 - m, m:96 - m]))
    return out


def templates():
    global _templates
    with _lock:
        if _templates is None:
            _templates = _load_templates()
        return _templates


def reload():
    global _templates
    with _lock:
        _templates = None


def _verify(img_bgr, tps, x, y, size, name):
    """在原图分辨率上重新比对候选区域。返回 (是否通过, 彩色分, 灰度分)。"""
    H, W = img_bgr.shape[:2]
    pad = size * 0.12
    x0, y0 = int(max(0, x - pad)), int(max(0, y - pad))
    x1, y1 = int(min(W, x + size + pad)), int(min(H, y + size + pad))
    if x1 - x0 < 8 or y1 - y0 < 8:
        return False, 0, 0
    crop = img_bgr[y0:y1, x0:x1]
    k = 96 / size                      # 让图标缩放到 96 像素
    crop = cv2.resize(crop, (max(1, int(crop.shape[1] * k)), max(1, int(crop.shape[0] * k))), interpolation=cv2.INTER_AREA)
    gcrop = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    scores = []
    for n, tp in tps:
        if tp.shape[0] > crop.shape[0] or tp.shape[1] > crop.shape[1]:
            return False, 0, 0
        c = float(cv2.matchTemplate(crop, tp, cv2.TM_CCOEFF_NORMED).max())
        g = float(cv2.matchTemplate(gcrop, cv2.cvtColor(tp, cv2.COLOR_BGR2GRAY), cv2.TM_CCOEFF_NORMED).max())
        scores.append((c, g, n))
    scores.sort(reverse=True)
    c, g, n = scores[0]
    second = scores[1][0] if len(scores) > 1 else 0
    ok = n == name and c >= VERIFY_COLOR and g >= VERIFY_GRAY and c - second >= MARGIN
    return ok, c, g


def detect(img_bgr, debug=False):
    """返回 [{"name","x","y","w","h","score"}]，坐标为 0~1 相对值（整个图标的框）。"""
    tps = templates()
    if not tps or img_bgr is None:
        return []
    H, W = img_bgr.shape[:2]
    k = WORK_H / H
    work = cv2.resize(img_bgr, (max(1, int(W * k)), WORK_H), interpolation=cv2.INTER_AREA)
    wh, ww = work.shape[:2]
    gray = cv2.cvtColor(work, cv2.COLOR_BGR2GRAY).astype(np.float32)

    sizes = np.geomspace(SIZE_RANGE[0] * wh, SIZE_RANGE[1] * wh, SCALE_STEPS)
    _state["calls"] += 1
    if _state.get("shape") != (H, W):   # 分辨率变了，记住的尺度作废
        _state["shape"], _state["scale"] = (H, W), None
    hint = _state["scale"]
    if hint is not None and _state["calls"] % FULL_SEARCH_EVERY:
        scale_ids = [i for i in (hint - 1, hint, hint + 1) if 0 <= i < len(sizes)]
    else:
        scale_ids = range(len(sizes))
    cands = []  # (score, second, x, y, size, name, scale_idx)
    for si in scale_ids:
        full = sizes[si]
        inner = max(8, int(round(full * INNER)))
        if inner >= min(wh, ww):
            continue
        maps = list(_workers.map(lambda x: cv2.matchTemplate(work, cv2.resize(x[1], (inner, inner), interpolation=cv2.INTER_AREA), cv2.TM_CCOEFF_NORMED), tps))
        stack = np.stack(maps)               # [模板数, h, w]
        best_idx = stack.argmax(0)
        best = stack.max(0)
        if len(maps) > 1:
            second = np.partition(stack, -2, axis=0)[-2]
        else:
            second = np.zeros_like(best)
        # 局部对比度：模板大小窗口内的灰度标准差
        mean = cv2.boxFilter(gray, -1, (inner, inner), normalize=True)
        sq = cv2.boxFilter(gray * gray, -1, (inner, inner), normalize=True)
        std = np.sqrt(np.maximum(sq - mean * mean, 0))
        o = inner // 2
        std = std[o:o + best.shape[0], o:o + best.shape[1]]
        if std.shape != best.shape:
            std = cv2.resize(std, (best.shape[1], best.shape[0]))
        best = np.nan_to_num(best, nan=0, posinf=0, neginf=0)
        ys, xs = np.where((best >= THRESHOLD) & (best - second >= COARSE_MARGIN) & (std >= MIN_STD))
        for y, x in zip(ys, xs):
            pad = (full - inner) / 2
            cands.append((float(best[y, x]), float(second[y, x]), x - pad, y - pad, full,
                          tps[best_idx[y, x]][0], si))
    if not cands:
        return []

    # 非极大值抑制：同一块区域只留最高分
    cands.sort(key=lambda c: -c[0])
    kept = []
    for c in cands:
        cx, cy, s = c[2] + c[4] / 2, c[3] + c[4] / 2, c[4]
        if all(abs(cx - (d[2] + d[4] / 2)) > 0.6 * max(s, d[4]) or abs(cy - (d[3] + d[4] / 2)) > 0.6 * max(s, d[4])
               for d in kept):
            kept.append(c)
        if len(kept) >= 60:
            break

    # 原图分辨率二次核验
    verified = []
    for c in kept:
        ok, vc, vg = _verify(img_bgr, tps, c[2] / k, c[3] / k, c[4] / k, c[5])
        if debug:
            print("候选 %s 粗分%.2f 核验彩色%.2f 灰度%.2f %s" % (c[5], c[0], vc, vg, "通过" if ok else "淘汰"))
        if ok:
            verified.append(c + (vc,))
    if not verified:
        return []

    # 尺度一致性：以核验分最高的结果的尺度为准，离群的丢掉；并记住这个尺度
    top_scale = max(verified, key=lambda c: c[7])[6]
    verified = [c for c in verified if abs(c[6] - top_scale) <= 1]
    _state["scale"] = top_scale

    return [{"name": c[5], "x": c[2] / ww, "y": c[3] / wh, "w": c[4] / ww, "h": c[4] / wh,
             "score": round(c[7], 3)} for c in verified]
