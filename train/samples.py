"""采集训练图（第一步：只存原始画面，不急着下结论）。

网页端确认“这两帧之间正好买了一张 X”时，存下买入前几帧、买入后几帧的**备战席那一条**。
哪一格是新买的棋子，由 train/label.py 再判断——棋子会跟着音乐跳舞，只比两帧很容易认错。

图片只存本机 train/.runtime/（同步工具会跳过这个文件夹，不会上传）。
备战席位置按电脑版 16:9 画面量的（2026-12 正式服，两张不同棋盘上核对过）。
"""
import collections
import json
import os
import re
import threading
import time

import cv2

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, ".runtime", "raw")
DATA = os.path.join(HERE, ".runtime", "data")
FRAMES = os.path.join(HERE, ".runtime", "frames")   # 校准用的整屏画面
X0, DX, W, Y0, Y1 = 0.2475, 0.0619, 0.071, 0.60, 0.785   # 第一格中心、格距、裁剪宽、上沿、下沿（相对 16:9 画面）
BEFORE, AFTER = 3, 3   # 买入前留几帧、买入后再跟几帧
KEEP_MAX = 1000        # 整屏画面一次最多存几张（约 300~500MB）

_lock = threading.Lock()
_frames = collections.OrderedDict()   # 帧号 → (备战席那一条, 第几秒, 哪一局)
_seq = 0
_follow = {"n": 0}
_kept = {"session": None, "t": 0.0, "n": 0}


def strip(img):
    """裁出备战席那一条；画面不是 16:9 返回 None。"""
    h, w = img.shape[:2]
    if abs(w / h - 16 / 9) > 0.04:
        return None
    return img[int(Y0 * h):int(Y1 * h), int((X0 - W / 2) * w):int((X0 + 8 * DX + W / 2) * w)].copy()


def cells(s):
    """一条备战席 → 9 个格子。"""
    k = s.shape[1] / (8 * DX + W)
    return [s[:, int(i * DX * k):int((i * DX + W) * k)] for i in range(9)]


def _clean(session):
    return re.sub(r"[^0-9A-Za-z-]", "", str(session or ""))[:40] or "s"


def _write(session, rec, *ids):
    """把用到的帧存盘，再在记录里添一行。"""
    folder = os.path.join(RAW, session)
    os.makedirs(folder, exist_ok=True)
    for i in ids:
        p = os.path.join(folder, "%d.jpg" % i)
        if not os.path.exists(p):
            cv2.imencode(".jpg", _frames[i][0], [cv2.IMWRITE_JPEG_QUALITY, 95])[1].tofile(p)
    with open(os.path.join(folder, "log.jsonl"), "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")


def add_frame(img, t, session):
    """记下一帧，返回帧号（画面比例不对返回 None）。"""
    global _seq, _follow
    s = strip(img)
    if s is None:
        return None
    with _lock:
        if _seq == 0:          # 重开程序后接着编号，不覆盖以前的图
            _seq = max([int(f[:-4]) for _, _, fs in os.walk(RAW) for f in fs if f.endswith(".jpg")] or [0])
        _seq += 1
        _frames[_seq] = (s, float(t), _clean(session))
        while len(_frames) > 8:
            _frames.popitem(last=False)
        if _follow["n"] > 0 and _follow["session"] == _clean(session):
            _follow["n"] -= 1
            _write(_follow["session"], {"kind": "after", "f": _seq, "t": t}, _seq)
        return _seq


def add_event(kind, session, cur, prev=None, label=None):
    """kind = buy（prev→cur 之间正好买了一张 label）/ change（画面换成别的界面了，别再跟着存）"""
    global _follow
    session = _clean(session)
    with _lock:
        _follow = {"n": 0}
        if kind != "buy" or cur not in _frames or prev not in _frames:
            return {"saved": 0}
        t = _frames[cur][1]
        before = [i for i, f in _frames.items() if i <= prev and f[2] == session and t - f[1] < 20][-BEFORE:]
        _write(session, {"kind": "buy", "before": before, "f": cur, "t": t, "label": label}, *before, cur)
        _follow = {"n": AFTER, "session": session}
        return {"saved": 1}


def keep_frame(jpg, res, session):
    """临时功能，只在校准时用，正式版要去掉（用户决定：太占空间）。
    最多每 3 秒存一张整屏画面和当时的识别结果，一次连接最多 KEEP_MAX 张；返回（已存几张，这次存的文件名或 None）。"""
    session, name = _clean(session), None
    with _lock:
        if _kept["session"] != session:
            _kept.update(session=session, t=0.0, n=0)
        if time.time() - _kept["t"] >= 3 and _kept["n"] < KEEP_MAX:
            folder = os.path.join(FRAMES, session)
            os.makedirs(folder, exist_ok=True)
            name = time.strftime("%H%M%S")
            p = os.path.join(folder, name)
            with open(p + ".jpg", "wb") as f:
                f.write(jpg)
            with open(p + ".json", "w", encoding="utf-8") as f:
                json.dump(res, f, ensure_ascii=False)
            _kept.update(t=time.time(), n=_kept["n"] + 1)
        return _kept["n"], name


def keep_state(session, name, state):
    """把网页当时的判断（推荐、棋子、买牌记录）存在同名画面旁边，校准时对照。和 keep_frame 一起去掉。"""
    folder = os.path.join(FRAMES, _clean(session))
    if re.fullmatch(r"\d{6}", str(name)) and os.path.exists(os.path.join(folder, name + ".jpg")):
        with open(os.path.join(folder, name + ".state"), "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False)


def summary():
    """每个棋子采到几次买入。"""
    n = collections.Counter()
    for d, _, fs in os.walk(RAW):
        if "log.jsonl" in fs:
            with open(os.path.join(d, "log.jsonl"), encoding="utf-8") as f:
                n.update(r["label"] for r in map(json.loads, f) if r["kind"] == "buy")
    return {"events": dict(n)}
