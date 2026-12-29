"""一键打包数据：把“存整屏画面”存下来的对局挑出来、遮掉名字和聊天，压成一个 zip，自己发给要的人。**不会自动上传**。

    python train/pack.py              打包还没打过的（网页上的“打包数据”按钮就是运行它）
    python train/pack.py in 某某.zip   收进别人发来的数据（也可以把 zip 拖到“导入数据.bat”上）
    python train/pack.py app          做一份给朋友用的采集版

打包好的放在 train/.runtime/packs/，别人的数据放在 train/.runtime/friends/<编号>/，都只在本机。
"""
import concurrent.futures
import glob
import json
import os
import re
import secrets
import sys
import threading
import time
import zipfile

import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)
RUN = os.path.join(HERE, ".runtime")
PACKS, FRIENDS = os.path.join(RUN, "packs"), os.path.join(RUN, "friends")
DONE = os.path.join(PACKS, "done.json")
QUALITY = 85                                    # webp：约 200 KB 一张，比原图小四成
NAME_X, NAME_DY = (1428, 1534), (2, 19)         # 右边玩家栏：名字在血量下面（按 1600×900 量的）
FRIEND_FILES = ["server.py", "ocr_engine.py", "zoom_read.py", "icon_match.py", "overlay.py", "pc_layout.py", "pc_units.py", "update_data.py",
                "requirements.txt", "_python.bat", "启动.bat", "models/board.onnx", "train/samples.py", "train/pack.py", "train/plate.png"]
FRIEND_DIRS = ["web", "jccdata", "worn_icons"]
# zip 里只认这几种文件，别的一律不收
KINDS = (re.compile(r"frames/[0-9A-Za-z-]{1,40}/\d{6}\.(webp|json|state)"), re.compile(r"board/[一-鿿A-Za-z·&]{1,20}/u\d{1,16}\.jpg"),
         re.compile(r"raw/[0-9A-Za-z-]{1,40}/(\d{1,9}\.jpg|log\.jsonl)"))


def _load(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _save(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False)
    os.replace(path + ".tmp", path)


_ocr = threading.Lock()                         # pc_layout 会记住上一张读到的字，不能几张同时读


def who():
    """这台电脑的编号：随机 6 位，只用来分清是谁的数据，不含任何个人信息。"""
    p = os.path.join(RUN, "who.json")
    w = _load(p, {}).get("who")
    if not re.fullmatch(r"[0-9a-f]{6}", str(w)):
        w = secrets.token_hex(3)
        _save(p, {"who": w})
    return w


def game_kind(img, res):
    """这张是不是对局画面：pc = 电脑版 16:9；other = 别的比例（带鱼屏等）；None = 大厅、桌面、别的窗口，不打包。"""
    import pc_layout
    one, inset = pc_layout.flat(img, None if res.get("inset") is None else "center" if res["inset"] else "edge")
    pc = "pc" if inset is None else "other"
    if res.get("fast") or res.get("pick") or pc_layout.is_game(one):
        return pc
    with _ocr:
        if pc_layout.read_choice(one) or pc_layout.read_other(one):
            return pc
    if abs(img.shape[1] / img.shape[0] - 16 / 9) <= 0.03:
        return None
    boxes = res.get("boxes") or []
    stage = any(re.fullmatch(r"\d-\d", b["t"].strip()) and b["y"] < 0.12 for b in boxes)
    return "other" if stage and any("购买经验" in b["t"] or b["t"].strip() in ("刷新", "准备阶段") for b in boxes) else None


_plate = []


def names(img):
    """小小英雄头顶的名字：先找名字下面血条左边的等级方框（train/plate.png），右边紧挨着绿或橙的血条才算。返回名字的位置 [(x0, y0, x1, y1)]，按画面高 900 算。"""
    if not _plate:
        t = cv2.imdecode(np.fromfile(os.path.join(HERE, "plate.png"), np.uint8), cv2.IMREAD_UNCHANGED)
        for s in (0.82, 0.88, 0.94, 1.0, 1.06):
            a = cv2.resize(t[..., 0], None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
            _plate.append((a, cv2.resize((t[..., 3] > 0).astype(np.uint8), a.shape[::-1], interpolation=cv2.INTER_NEAREST)))
    x0, y0 = 225, 30                              # 左边羁绊栏、右边玩家栏里不找
    c = img[y0:720, x0:img.shape[1] - 170]
    g, out = cv2.cvtColor(c, cv2.COLOR_BGR2GRAY), []
    for a, m in _plate:
        r, (h, w) = cv2.matchTemplate(g, a, cv2.TM_CCOEFF_NORMED, mask=m), a.shape
        for y, x in zip(*np.nonzero(np.isfinite(r) & (r > 0.72) & (r < 1.01))):
            p = cv2.cvtColor(c[y + h // 2 - 2:y + h // 2 + 2, x + w - 1:x + w + 2], cv2.COLOR_BGR2HSV)
            bar = (p[..., 1] > 110) & (p[..., 2] > 90) & ((p[..., 0] < 20) | (p[..., 0] > 172) | ((p[..., 0] > 42) & (p[..., 0] < 80)))
            if p.shape[1] == 3 and bar.mean() >= 0.6 and np.median(g[y + 2:y + h - 1, x + 2:x + w - 2]) < 75:      # 方框本身是深蓝色的
                out.append((float(r[y, x]), int(x) + x0, int(y) + y0))
    keep = []
    for _, x, y in sorted(out, reverse=True):
        if all(abs(x - a) > 20 or abs(y - b) > 12 for a, b in keep):
            keep.append((x, y))
    return [(x - 12, y - 23, x + 116, y) for x, y in keep[:12]]


def hide(img, kind, inset=None):
    """涂掉右边和小小英雄头顶的玩家名字、左下角聊天、右下角（Windows 弹出的消息在那里）。自己那一行是居中的血量，要留着。"""
    import pc_layout
    h, w = img.shape[:2]
    k = h / 900                                  # 界面按高度缩放，左右两边贴着屏幕边
    own = None
    if kind == "pc":
        own = pc_layout._own_hp(img if (w, h) == (1600, 900) else cv2.resize(img, (1600, 900), interpolation=cv2.INTER_AREA))
    elif inset is not None:
        own = pc_layout._own_hp(pc_layout.flat(img, "center" if inset else "edge")[0])
    inset = inset or 0
    right = lambda x: max(0, int(w - (1600 - x + inset) * k))
    for i in range(8):
        cy = pc_layout.HP_Y + pc_layout.HP_STEP * i
        if own is None or abs(cy - own) > 5:
            img[int((cy + NAME_DY[0]) * k):int((cy + NAME_DY[1]) * k), right(NAME_X[0]):right(NAME_X[1])] = 0
    for x0, y0, x1, y1 in names(img if h == 900 else cv2.resize(img, (round(w / k), 900), interpolation=cv2.INTER_AREA)):
        img[int(max(0, y0) * k):int(y1 * k), int(max(0, x0) * k):int(x1 * k)] = 0
    img[int(672 * k):, :int((322 + inset) * k)] = 0
    img[int(618 * k):, right(1358):] = 0
    return img


def _one(path):
    """一张画面 → [(zip 里的名字, 内容)]；不是对局画面返回 []。"""
    img = cv2.imdecode(np.fromfile(path, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        return []
    base = path[:-4]
    res, state = _load(base + ".json", {}), _load(base + ".state", None)
    kind = game_kind(img, res)
    if not kind:
        return []
    name = "/".join(("frames", os.path.basename(os.path.dirname(path)), os.path.basename(base)))
    fast = "快速" in str(res.get("engine"))       # 整屏识别的结果里有名字和聊天，不带；固定位置读的只有阶段、金币这些
    out = [(name + ".webp", cv2.imencode(".webp", hide(img, kind, res.get("inset")), [cv2.IMWRITE_WEBP_QUALITY, QUALITY])[1].tobytes()),
           (name + ".json", json.dumps({**(res if fast else {}), "kind": kind}, ensure_ascii=False).encode("utf-8"))]
    if state is not None:
        out.append((name + ".state", json.dumps(state, ensure_ascii=False).encode("utf-8")))
    return out


def _new():
    """还没打包过的：整屏画面、点过名字的棋子小图、买牌时的备战席。"""
    done = set(_load(DONE, {"done": []})["done"])
    rel = lambda p: os.path.relpath(p, RUN).replace("\\", "/")
    pics = [p for p in sorted(glob.glob(os.path.join(RUN, "frames", "*", "*.jpg"))) if rel(p) not in done]
    small = [p for p in sorted(glob.glob(os.path.join(RUN, "board", "*", "u*.jpg")) + glob.glob(os.path.join(RUN, "raw", "*", "*.jpg"))) if rel(p) not in done]
    return pics, small, rel


def count():
    """给网页显示：还有几局、几张没打包。"""
    pics, small, _ = _new()
    return {"games": len({os.path.dirname(p) for p in pics}), "frames": len(pics), "small": len(small)}


def latest():
    z = sorted(glob.glob(os.path.join(PACKS, "金铲铲数据_*.zip")), key=os.path.getmtime)
    return z[-1] if z else None


def pack(say=lambda n, total: None):
    """打包，返回 {file, games, frames, skipped, mb, other}；没有新的返回 {frames: 0}。"""
    pics, small, rel = _new()
    if not pics and not small:
        return {"frames": 0, "games": 0}
    os.makedirs(PACKS, exist_ok=True)
    path = os.path.join(PACKS, "金铲铲数据_%s_%s.zip" % (time.strftime("%m%d_%H%M%S"), who()))
    games, n, other = set(), 0, 0
    try:
        with zipfile.ZipFile(path + ".tmp", "w", zipfile.ZIP_STORED) as z, concurrent.futures.ThreadPoolExecutor(4) as pool:
            for i in range(0, len(pics), 16):     # 一次 16 张，不把整局都放进内存
                for p, files in zip(pics[i:i + 16], pool.map(_one, pics[i:i + 16])):
                    for name, data in files:
                        z.writestr(name, data)
                    if files:
                        n += 1
                        games.add(os.path.dirname(p))
                        other += b'"kind": "other"' in files[1][1]
                say(min(i + 16, len(pics)), len(pics))
            raws = {os.path.dirname(p) for p in small if rel(p).startswith("raw/")}
            for p in small + [q for d in raws for q in [os.path.join(d, "log.jsonl")] if os.path.exists(q)]:
                z.write(p, rel(p))
            z.writestr("info.json", json.dumps({"who": who(), "time": time.strftime("%Y-%m-%d %H:%M"), "games": len(games), "frames": n, "other": other}, ensure_ascii=False))
        if not n and not small:
            os.remove(path + ".tmp")
        else:
            os.replace(path + ".tmp", path)
    except BaseException:
        if os.path.exists(path + ".tmp"):
            os.remove(path + ".tmp")
        raise
    _save(DONE, {"done": sorted(set(_load(DONE, {"done": []})["done"]) | {rel(p) for p in pics + small})})
    if not n and not small:
        return {"frames": 0, "games": 0, "skipped": len(pics)}
    return {"file": path, "games": len(games), "frames": n, "skipped": len(pics) - n, "small": len(small), "other": other, "mb": round(os.path.getsize(path) / 1e6)}


def take(path):
    """收进别人发来的 zip：只收认识的文件名，图片要真能打开；同一张不会收两次。"""
    n = old = bad = 0
    with zipfile.ZipFile(path) as z:
        info = json.loads(z.read("info.json")) if z.getinfo("info.json").file_size < 10000 else {}
        w = str(info.get("who"))
        if not re.fullmatch(r"[0-9a-f]{6}", w):
            raise ValueError("不是“打包数据”做出来的 zip")
        for i in z.infolist():
            if i.filename == "info.json" or i.is_dir():
                continue
            if i.file_size > 5_000_000 or not any(k.fullmatch(i.filename) for k in KINDS):
                bad += 1
                continue
            to = os.path.join(FRIENDS, w, *i.filename.split("/"))
            if os.path.exists(to) and not to.endswith("log.jsonl"):
                old += 1
                continue
            data = z.read(i)
            if to.endswith((".webp", ".jpg")):
                if cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR) is None:
                    bad += 1
                    continue
                n += 1
            os.makedirs(os.path.dirname(to), exist_ok=True)
            with open(to, "wb") as f:
                f.write(data)
    return {"who": w, "new": n, "old": old, "bad": bad, "folder": os.path.join(FRIENDS, w)}


def app(upload=""):
    """做一份给朋友的采集版：不带自己的画面、进度和说明文档。upload = 收集文件的网址，朋友打包完可以直接点开。"""
    os.makedirs(PACKS, exist_ok=True)
    path, top = os.path.join(PACKS, "金铲铲助手_采集版.zip"), "金铲铲助手_采集版/"
    files = list(FRIEND_FILES)
    for d in FRIEND_DIRS:
        files += [os.path.relpath(p, ROOT).replace("\\", "/") for p in glob.glob(os.path.join(ROOT, d, "**", "*"), recursive=True) if os.path.isfile(p) and not p.endswith((".tmp", ".pyc"))]
    with zipfile.ZipFile(path + ".tmp", "w", zipfile.ZIP_DEFLATED) as z:
        for f in files:
            z.write(os.path.join(ROOT, *f.split("/")), top + f)
        with open(os.path.join(HERE, "采集版说明.txt"), encoding="utf-8") as f:
            z.writestr(top + "先看这个.txt", "﻿" + f.read().replace("\r\n", "\n").replace("\n", "\r\n"))
        z.writestr(top + "collect.json", json.dumps({"upload": upload}))    # 有这个文件就是采集版：默认打开“存整屏画面”
    os.replace(path + ".tmp", path)
    return path


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "app":
        print("做好了：", app(sys.argv[2] if len(sys.argv) > 2 else ""))
    elif cmd == "in":
        for f in sys.argv[2:]:
            try:
                r = take(f)
                print("收好了 %s：新图 %d 张，以前收过 %d 个文件，不认识的 %d 个 → %s" % (os.path.basename(f), r["new"], r["old"], r["bad"], r["folder"]))
            except Exception as ex:
                print("收不了 %s：%s" % (os.path.basename(f), ex))
        if not sys.argv[2:]:
            print("把朋友发来的 zip 拖到“导入数据.bat”上就行。")
    else:
        print(json.dumps(pack(lambda a, b: print("%d/%d" % (a, b), flush=True)), ensure_ascii=False), flush=True)
