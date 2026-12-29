"""第二遍识别：整张图里的小数字（羁绊人数、金币、连胜）经常漏读，把那几块放大再读一次。

位置依据：2026-12-12 在 TapTap 看到的 S19 真实对局截图（平板 16:10，和 PC 端同一套界面）。
- 羁绊栏在左边一列：名字左侧的小方块是“人数”，名字下面一行是档位（已激活，如 3/5/7）或 人数/下一档（未激活，如 1/2）。
- 金币在商店上沿正中，右边的小火苗是连胜/连败数。
"""
import json
import os
import re

import cv2
import numpy as np

import ocr_engine

DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "jccdata")
PANEL_X = 0.25                      # 羁绊栏只在画面最左边找
GOLD_ZONE = (0.42, 0.72, 0.64, 0.88)  # 没校准时找金币的范围（左、上、右、下）
PC_GOLD = (0.550, 0.831)              # 电脑版 16:9 正式服的金币中心（2026-12 的对局录像上量的）
_traits = {"mtime": None, "keys": set(), "heroes": {}, "hexes": {}}


def _key(s):
    return re.sub(r"[\s·・]", "", str(s or ""))


def trait_keys():
    """赛季资料里的羁绊名；数据更新后自动重新读取。"""
    path = os.path.join(DATA, "gamedata.json")
    try:
        m = os.path.getmtime(path)
        if m != _traits["mtime"]:
            with open(path, encoding="utf-8") as f:
                g = json.load(f)
                _traits["keys"] = {_key(t["name"]) for t in g["traits"]}
                _traits["hexes"] = {hex_key(h["name"]): h["name"] for h in g["hexes"]}
                _traits["heroes"] = {_key(h["name"]): h["name"] for h in g["heroes"] if h.get("traits")}
            _traits["mtime"] = m
    except (OSError, ValueError, KeyError):
        pass
    return _traits["keys"]


def hex_key(s):
    return re.sub(r"[\s·・,，.。:：!！'\"“”‘’()（）【】\[\]]", "", str(s or ""))


def hex_names():
    """{去掉标点的海克斯名: 原名}"""
    trait_keys()
    return _traits["hexes"]


def hero_names():
    trait_keys()
    return _traits["heroes"]


def _read(img, zone, scale, prep=None):
    """裁出 zone（0~1），放大后识别，坐标换回整张图。"""
    H, W = img.shape[:2]
    x0, y0 = int(max(0, zone[0]) * W), int(max(0, zone[1]) * H)
    x1, y1 = int(min(1, zone[2]) * W), int(min(1, zone[3]) * H)
    if x1 - x0 < 10 or y1 - y0 < 10:
        return []
    crop = img[y0:y1, x0:x1]
    if prep:
        crop = prep(crop)
    crop = cv2.resize(crop, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
    ok, buf = cv2.imencode(".png", crop)
    res = ocr_engine.recognize(buf.tobytes())
    kx, ky = (x1 - x0) / W, (y1 - y0) / H
    return [{**b, "x": x0 / W + b["x"] * kx, "y": y0 / H + b["y"] * ky, "w": b["w"] * kx, "h": b["h"] * ky} for b in res["boxes"]]


def _white_text(crop):
    """只留白字（金币图标是黄色、火苗是橙色，会被当成 0），变成白底黑字。"""
    hsv = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)
    m = ((hsv[..., 1] < 60) & (hsv[..., 2] > 150)).astype(np.uint8) * 255
    return cv2.cvtColor(255 - m, cv2.COLOR_GRAY2BGR)


def read_panel(img, boxes):
    keys = trait_keys()
    rows = [b for b in boxes if b["x"] < PANEL_X and b["y"] < 0.85 and _key(b["t"]) in keys]
    if not rows:
        return []
    # 鼠标停在羁绊上会弹出说明，标题也是羁绊名：只留最靠左的那一列
    left = min(b["x"] for b in rows)
    rows = [b for b in rows if b["x"] - left < 0.04]
    h = float(np.median([b["h"] for b in rows]))
    asp = img.shape[0] / img.shape[1]
    zone = (left - 3.2 * h * asp, min(b["y"] for b in rows) - 2.5 * h,
            max(b["x"] + b["w"] for b in rows) + 0.5 * h * asp, max(b["y"] + b["h"] for b in rows) + 5 * h)
    return _read(img, zone, max(1.0, min(4.0, 50 / max(8.0, h * img.shape[0]))))


def _coin(img, b):
    """数字左边有没有黄色的金币图标。"""
    H, W = img.shape[:2]
    p = cv2.cvtColor(img[int(b["y"] * H):int((b["y"] + b["h"]) * H), max(0, int((b["x"] - 0.026) * W)):int((b["x"] - 0.003) * W)], cv2.COLOR_BGR2HSV)
    return p.size and ((p[..., 0] > 15) & (p[..., 0] < 35) & (p[..., 1] > 90) & (p[..., 2] > 170)).mean() > 0.04


def read_gold(img, anchor=None):
    """返回 (金币框, 连胜) —— 连胜为正、连败为负，看不出来是 None。"""
    H, W = img.shape[:2]
    if not anchor and abs(W / H - 16 / 9) < 0.04:      # 电脑版：先按它的固定位置找，找不到再用通用范围
        got = read_gold(img, PC_GOLD)
        if got[0]:
            return got
    zone = (anchor[0] - 0.06, anchor[1] - 0.03, anchor[0] + 0.12, anchor[1] + 0.03) if anchor else GOLD_ZONE
    if anchor == PC_GOLD:                              # 位置固定，只裁金币这一小块，旁边的东西不会干扰
        zone = (anchor[0] - 0.035, anchor[1] - 0.025, anchor[0] + 0.035, anchor[1] + 0.025)
    ints = []
    for b in _read(img, zone, max(1.0, min(4.0, 3 * 1024 / H)), _white_text):
        m = re.fullmatch(r"(?:[^\d]{1,3})?(\d{1,3})", b["t"])   # 金币图标的白边有时会读成前面的一个杂字
        if m and b["c"] >= 0.6:
            ints.append({**b, "t": m[1]})
    cx, cy = anchor or (0.505, None)
    cand = [b for b in ints if abs(b["x"] + b["w"] / 2 - cx) < 0.04 and (cy is None or abs(b["y"] + b["h"] / 2 - cy) < 0.03)]
    if anchor == PC_GOLD:                              # 选秀画面里的花纹会被读成小小的 1，按字号排除
        cand = [b for b in cand if 0.012 < b["h"] < 0.024 and abs(b["x"] + b["w"] / 2 - cx) < 0.02]
        cand = [b for b in cand if _coin(img, b)]
    if not cand:
        return None, None
    gold = max(cand, key=lambda b: b["h"])
    # 连胜数更小：在金币右边单独裁一条再读
    y, gh, streak = gold["y"], gold["h"], None
    side = (0.588, 0.80, 0.63, 0.848) if anchor == PC_GOLD else (gold["x"] - 0.06, y - 1.1 * gh, gold["x"] + 0.115, y + 2.3 * gh)
    strip = _read(img, side, max(1.0, min(4.0, 3 * 1024 / H)), _white_text)
    for b in strip:
        dx = b["x"] - gold["x"]
        if not re.fullmatch(r"\d{1,2}", b["t"]) or b["c"] < 0.6 or not 0.03 < dx < 0.115 or not 0.4 * gh < b["h"] < 1.3 * gh or not 0 < int(b["t"]) <= 20:
            continue
        # 数字左边的火苗：橙色 = 连胜；蓝色 = 连败（2026-12 在电脑版录像上确认过）
        x1, y0 = int(b["x"] * W), int((b["y"] - b["h"] * 0.5) * H)
        patch = img[max(0, y0):y0 + int(b["h"] * 2 * H), max(0, x1 - int(b["h"] * 4 * H)):x1]
        if patch.size:
            hsv = cv2.cvtColor(patch, cv2.COLOR_BGR2HSV)
            vivid = (hsv[..., 1] > 130) & (hsv[..., 2] > 140)
            warm = int((vivid & (hsv[..., 0] < 22)).sum())
            cold = int(((hsv[..., 1] > 75) & (hsv[..., 2] > 120) & (hsv[..., 0] > 85) & (hsv[..., 0] < 125)).sum())
            if max(warm, cold) > 12:
                streak = int(b["t"]) * (1 if warm > cold else -1)
    return gold, streak


def read_hp(img, boxes):
    """电脑版右侧一列血量里哪个是自己：头像外圈是黄色（别人是橙色），而且只有自己那行没写名字。"""
    H, W = img.shape[:2]
    if abs(W / H - 16 / 9) > 0.04:
        return None
    col = [b for b in boxes if 0.85 < b["x"] and b["x"] + b["w"] < 0.965 and 0.1 < b["y"] < 0.78]
    rows = [b for b in col if re.fullmatch(r"\d{1,3}", b["t"]) and int(b["t"]) <= 100]
    if len(rows) < 3:
        return None
    x0 = int(0.95 * W)
    hsv = cv2.cvtColor(img[:, x0:int(0.995 * W)], cv2.COLOR_BGR2HSV)
    yellow = (hsv[..., 0] > 19) & (hsv[..., 0] < 33) & (hsv[..., 1] > 95) & (hsv[..., 2] > 150)
    yy, xx = np.mgrid[0:H, x0:x0 + hsv.shape[1]]
    score = []
    for b in rows:
        cy, best = (b["y"] + b["h"] / 2) * H, 0.0
        for dy in (0, 0.006, 0.012):                       # 别人的数字偏上，头像中心要往下找一点
            q = np.hypot(xx - 0.9705 * W, yy - cy - dy * H) / W
            ring = (q > 0.0095) & (q < 0.0150)
            best = max(best, float(yellow[ring].mean()))
        named = any(o is not b and not re.search(r"\d", o["t"]) and 0.01 < o["y"] - b["y"] < 0.035 for o in col)
        score.append(best + (0 if named else 0.04))
    i = int(np.argmax(score))
    return rows[i] if score[i] > 0.05 and score[i] > 1.4 * sorted(score)[-2] else None


def refine(img, res, gold_anchor=None):
    """在整张图的识别结果上补：panel（羁绊栏文字框）、goldBox、streak、hpBox（自己的血量）。"""
    res["panel"] = read_panel(img, res["boxes"])
    res["goldBox"], res["streak"] = read_gold(img, gold_anchor)
    res["hpBox"] = read_hp(img, res["boxes"])
    return res
