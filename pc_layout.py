"""电脑版（16:9）对局画面的快速识别：界面位置是固定的，只读需要的那几格，不用整张图找文字。

位置在 2026-12-13 用户打的一局（2560×1440 全屏，292 张）上量的，下面都是 1600×900 时的像素。
read() 返回和整屏识别一样的格式；不是普通对局画面（选海克斯、选秀、大厅、打开了别的面板）就返回 None。
read_choice() 读选海克斯的三张牌；read_other() 只看阶段，用在选秀、看别人棋盘这些画面。都认不出才由 server.py 整屏识别。
格子里的画面和上次一样就直接用上次读到的字（_lines），所以大多数时候只需要读变了的那几格。
"""
import base64
import difflib
import json
import os
import re
import time

import cv2
import numpy as np

import icon_match
import ocr_engine
import zoom_read

W, H = 1600, 900
ROOT = os.path.dirname(os.path.abspath(__file__))
STAGE = (638, 34, 676, 62)
STAGE_1, STAGE_P = (696, 34, 727, 62), (434, 0, 470, 20)     # 第 1 阶段上面那条短，数字靠右；打开“阵容推荐”之类的面板时，阶段缩在左上
LEVEL = (335, 728, 400, 749)
XP = (418, 729, 473, 749)
COIN = (846, 731, 872, 751)
GOLD = (0, 729, 904, 753)                # 左边从金币图标的右侧算起（图标会随位数左右移动）
FLAME = (944, 727, 962, 746)
STREAK = (960, 726, 984, 747)
SHOP_X = (497, 668, 839, 1010, 1181)     # 五张牌名字的左边
SHOP_Y, SHOP_W = (863, 886), 118
CARD_Y, CARD_X = (836, 860), (16, 80)     # 牌面上最后一行羁绊：看这一局谁有“合奏”
ROWS, ROW_Y, ROW_STEP = 10, 170.5, 49.15  # 羁绊栏：最多 10 行，名字中心的高度和行距
NAME_X, BADGE_X, BELOW_X = (148, 232), (126, 144), (128, 180)
HP_X, RING_X, HP_Y, HP_STEP = (1478, 1528), 1553, 177, 53.3   # 右边 8 个玩家
EYE_X, EYE_DY, EYE_R, EYE_SIZE, EYE_SHIFT, EYE_MIN = 1571, 5, 14, 36, 3, 0.62   # “正在看这一家”的眼睛图标：圆心 x、离行顶的 y、半径、模板边长、位移搜索、分数线
_eye = None
SLOT_X, SLOT_Y, SLOT_STEP, SLOTS = 43, 182, 45.4, 10   # 左边装备栏
PICK_X, PICK_Y, PICK_W = (451, 800, 1148), (391, 421), 106    # 选海克斯：三张牌名字的中心、上下、半宽
PICK_TITLE, ROLL_Y = (690, 138, 910, 170), (650, 682)         # “请选择一个强化符文”；每张牌下面还能刷新几次
SAME = 26                                                     # 缩小一半以后，最亮最暗都没差过这么多就算没变
LEFT_END, RIGHT_START = 300, 1400                             # 带鱼屏拼画面时，左边取到哪、右边从哪开始
_done = None
_seen = {}                                                    # 格子 → (上次的画面, 读到的结果)
_content = {}                                                 # 识别框画面 → (文字, 把握)：同一张图换了位置（玩家名重排、羁绊栏滚动）不再重读
_prof = {}                                                    # 最近一次 read_scout 各步耗时（毫秒）：调性能用
_banner_at, _banner_last = 0.0, []                            # 名字牌整块识别的上次时间和结果（这块画面里有会动的单位，按时间节流）


_wide = {"mode": "edge", "sure": 0}                           # 带鱼屏：界面贴着屏幕两边（edge）还是居中（center）


def flat(img, mode=None):
    """带鱼屏（比 16:9 宽）→ 拼成普通的 1600×900，后面就都按一套位置读：商店、棋盘、阶段取正中间，羁绊装备取左边，玩家血量取右边。
    界面大小按高度缩放；贴边还是居中，看哪种摆法找得到自己的血量。返回 (画面, 界面离屏幕边多远)；16:9 的原样返回，第二个是 None。
    **还没有真的带鱼屏画面核对过。**"""
    h, w = img.shape[:2]
    if w / h <= 16 / 9 + 0.03 or w / h > 4:
        return img, None
    if h != H:
        img = cv2.resize(img, (round(w * H / h), H), interpolation=cv2.INTER_AREA if h > H else cv2.INTER_LINEAR)
    side = img.shape[1] - W
    mid = img[:, side // 2:side // 2 + W]
    edge = np.hstack([img[:, :LEFT_END], mid[:, LEFT_END:RIGHT_START], img[:, side + RIGHT_START:]])
    if mode is None:
        if _wide["sure"] < 5 and is_match(mid):
            e, c = _own_hp(edge), _own_hp(mid)
            if (e is None) != (c is None):
                now = "center" if e is None else "edge"
                _wide.update(mode=now, sure=_wide["sure"] + 1 if now == _wide["mode"] else 1)
        mode = _wide["mode"]
    return (mid, side // 2) if mode == "center" else (edge, 0)


def _crop(img, box):
    x0, y0, x1, y1 = (int(round(v)) for v in box)
    return img[max(0, y0):y1, max(0, x0):x1]


def _same(key, img, box):
    """这一格和上次读的时候一样吗。一样返回 (True, 上次的结果)，不一样返回 (False, 现在的小图)"""
    c = cv2.cvtColor(_crop(img, box), cv2.COLOR_BGR2GRAY)
    c = cv2.resize(c, (max(1, c.shape[1] // 2), max(1, c.shape[0] // 2)), interpolation=cv2.INTER_AREA)
    old = _seen.get(key)
    if old and old[0].shape == c.shape and cv2.absdiff(old[0], c).max() <= (SAME if len(old) < 3 else old[2]):
        return True, old[1]
    return False, c


def _lines(img, want):
    """want: [(格子名, 位置)] → [(格子名, 收紧后的位置, 文字, 把握)]。没变的格子不重读；没读清的（把握低）有一点点变化就再读"""
    out, todo = [None] * len(want), []
    for i, (key, box) in enumerate(want):
        cell = key, int(box[0])                            # 五张牌的格子名一样，靠左边的位置区分
        same, got = _same(cell, img, box)
        if same:
            out[i] = got
            continue
        src = _white(img, box) if key in ("gold", "hp") else img        # 金币图标、血量旁边的勾叉都不是白色，先去掉
        b = _tight(src, box)
        if b and b[2] - b[0] >= 6:
            crop = _crop(src, b)
            hit = _content.get((crop.shape, crop.tobytes())) if crop.shape[1] <= 110 else None
            if hit is not None and hit[1] >= 0.8:          # 同一块字换了个位置：直接沿用上次读到的
                out[i] = (b, hit[0], hit[1])
                _seen[cell] = (got, out[i])
                continue
            todo.append((i, cell, got, b, crop))
        else:
            _seen[cell] = got, None
    for (i, cell, pic, b, crop), (t, c) in zip(todo, ocr_engine.read_lines([j[4] for j in todo]) if todo else []):
        out[i] = (b, t.strip(), c)
        _seen[cell] = (pic, out[i]) if c >= 0.8 else (pic, out[i], 6)
        if c >= 0.8:
            if len(_content) > 1500:
                _content.clear()
            _content.setdefault((crop.shape, crop.tobytes()), (out[i][1], c))
    return [(key, *r) for (key, _), r in zip(want, out) if r]


def _rel(box):
    x0, y0, x1, y1 = box
    return {"x": x0 / W, "y": y0 / H, "w": (x1 - x0) / W, "h": (y1 - y0) / H}


def _tight(img, box, pad=3):
    """把文字框收紧到有亮字的范围：留白太多会读漏。返回 None = 这里没有字。"""
    g = cv2.cvtColor(_crop(img, box), cv2.COLOR_BGR2GRAY)
    lo, hi = np.percentile(g, 20), float(g.max())
    if hi - lo < 45:
        return None
    xs = np.where((g > lo + 0.55 * (hi - lo)).any(0))[0]
    x0, y0, x1, y1 = box
    return max(0, x0 + xs[0] - pad), y0, min(x1, x0 + xs[-1] + 1 + pad), y1


def _white(img, box):
    """只留 box 里的白字，其余涂黑。"""
    out = np.zeros_like(img)
    x0, y0, x1, y1 = (int(round(v)) for v in box)
    c = img[y0:y1, x0:x1].astype(np.float32)
    lo, hi = c.min(2), c.max(2)
    k = np.clip((90 - (hi - lo)) / 30, 0, 1) * np.clip((lo - 70) / 60, 0, 1)
    out[y0:y1, x0:x1] = (c * k[..., None]).astype(np.uint8)
    return out


def _hsv(img, box):
    return cv2.cvtColor(_crop(img, box), cv2.COLOR_BGR2HSV)


def _coin(img):
    c = _hsv(img, COIN)
    return (c[..., 0] > 12) & (c[..., 0] < 35) & (c[..., 1] > 90) & (c[..., 2] > 150)


def _near(t, names):
    """读到的字 → 已知名字里最像的那个（最多差一个字）；都不像返回 None。"""
    k = zoom_read._key(t)
    if k in names:
        return k
    inside = [n for n in names if len(n) >= 2 and n in k and len(k) - len(n) <= 2]      # 后面多读了杂字：护卫人 → 护卫
    if inside:
        return max(inside, key=len)
    off = [n for n in names if len(n) == len(k) >= 3 and sum(a != b for a, b in zip(n, k)) == 1]
    return off[0] if len(off) == 1 else None


def is_match(img):
    """有没有普通对局的下方栏：金币图标是黄的、等级栏底色是深蓝黑。"""
    return 40 < _coin(img).sum() < 200 and np.median(_crop(img, (336, 729, 470, 748))) < 45


def is_game(img):
    """是不是电脑版普通对局画面（只看一眼，不读字）。"""
    h, w = img.shape[:2]
    return abs(w / h - 16 / 9) <= 0.03 and bool(is_match(img if (w, h) == (W, H) else cv2.resize(img, (W, H), interpolation=cv2.INTER_AREA)))


def _own_hp(img):
    """自己是右边第几行，返回那一行的中心高度。别人是“数字在上、名字在下”，中间有一条空隙；自己没有名字，数字居中、正好压在空隙上。
    头像外圈自己是黄色、别人是橙色，但着火的头像也会发黄，所以只当辅助。"""
    best = []
    for k in range(8):
        cy = HP_Y + HP_STEP * k
        g = _crop(img, (1500, cy - 14, 1526, cy + 15)).min(2)          # 三个通道都亮 = 白字
        rows = (g > 190).sum(1)
        mid, name = rows[12:17].mean(), rows[19:28].mean()
        hsv = _hsv(img, (RING_X - 26, cy - 26, RING_X + 26, cy + 26))
        yy, xx = np.mgrid[:hsv.shape[0], :hsv.shape[1]]
        r = np.hypot(yy - 26, xx - 26)
        yellow = (hsv[..., 0] > 20) & (hsv[..., 0] < 33) & (hsv[..., 1] > 95) & (hsv[..., 2] > 150)
        best.append((min(mid, 8) / 8 + 1.5 * float(yellow[(r > 15) & (r < 24)].mean()) - min(name, 8) / 8, cy, mid))
    best.sort(reverse=True)
    top, second = best[0], best[1]
    return top[1] if top[2] >= 3 and top[0] - second[0] > 0.15 else None


def _norm(a):
    a = a.astype(np.float32)
    a = (a - a.mean((1, 2), keepdims=True)).reshape(len(a), -1)
    return a / np.maximum(np.linalg.norm(a, axis=1, keepdims=True), 1)


def _done_icons():
    """成装（含光明版、神器、纹章）的标准图。普通版和光明版图案一样、只差边框，图标库里常常只有光明版的，所以两个算一个。"""
    global _done
    if _done is None:
        try:
            with open(os.path.join(icon_match.DATA, "gamedata.json"), encoding="utf-8") as f:
                items = json.load(f)["items"]
        except (OSError, ValueError, KeyError):
            items = []
        parts, known, ns, ims = {n for n, _ in icon_match.templates()}, {i["name"] for i in items}, [], []
        for i in items:
            p = os.path.join(icon_match.ICON_DIR, "%s.png" % i["id"])
            im = cv2.imdecode(np.fromfile(p, np.uint8), cv2.IMREAD_COLOR) if i["name"] not in parts and os.path.exists(p) else None
            if im is not None:
                ns.append(i["name"])
                ims.append(cv2.resize(im, (36, 36), interpolation=cv2.INTER_AREA))
        ims = np.stack(ims) if ims else np.zeros((0, 36, 36, 3), np.uint8)
        _done = ns, [n[3:] if n.startswith("光明版") and n[3:] in known else n for n in ns], ims, [_norm(ims[:, a:a + 26, b:b + 26]) for a in (4, 5, 6) for b in (4, 5, 6)] if ns else []
    return _done


def reload():
    """装备图标或装备名单更新后叫一次。"""
    global _done
    _done = None
    _seen.clear()


RIM = np.ones((36, 36), bool)
RIM[4:32, 4:32] = False


def _done_item(c):
    """装备栏的一格（44×44）→ 成装名字 / None。真成装最低 0.6 分、领先 0.3 以上；背景、锤子、号角最高 0.57、领先不到 0.2。"""
    ns, base, ims, tps = _done_icons()
    if not ns or c.shape[:2] != (44, 44):
        return None
    x = _norm(c[None, 9:35, 9:35])
    sc = np.max([(t @ x.T)[:, 0] for t in tps], 0)
    k = int(sc.argmax())
    rest = [s for s, b in zip(sc, base) if b != base[k]]
    if sc[k] < 0.58 or sc[k] - max(rest, default=0) < 0.3:
        return None
    if ns[k] == base[k]:
        return ns[k]
    rim = min(np.abs(c[a:a + 36, b:b + 36].astype(np.float32) - ims[k])[RIM].mean() for a in range(2, 7) for b in range(2, 7))
    return ns[k] if rim < 50 else base[k]                            # 光明版一圈金边：真光明版 28～47，普通版 55 以上


def read_items(img):
    """左边装备栏：每格先和 10 种散件比，不是散件再和成装比（成装带 done）。"""
    tps, out = icon_match.templates(), []
    for k in range(SLOTS):
        cy = SLOT_Y + SLOT_STEP * k
        box = (SLOT_X - 22, cy - 22, SLOT_X + 22, cy + 22)
        same, got = _same("slot%d" % k, img, box)
        if same:
            out += got
            continue
        pic, got = got, []
        c = cv2.resize(_crop(img, box), (110, 110), interpolation=cv2.INTER_CUBIC)      # 图标在格子里约 40 像素，放到模板的大小
        sc = []
        for n, tp in tps:
            t = cv2.resize(tp, (64, 64), interpolation=cv2.INTER_AREA)
            sc.append((float(cv2.matchTemplate(c, t, cv2.TM_CCOEFF_NORMED).max()), n))
        sc.sort(reverse=True)
        if sc and sc[0][0] >= 0.72 and sc[0][0] - sc[1][0] >= 0.12:
            got.append({"name": sc[0][1], "score": round(sc[0][0], 3), **_rel(box)})
        else:
            n = _done_item(_crop(img, box))
            if n:
                got.append({"name": n, "done": True, **_rel(box)})
        if tps:
            _seen["slot%d" % k] = pic, got
        out += got
    return out


def _alive(img, k):
    """右侧第 k 个玩家是不是还活着：活着的血量数字是亮的（白/红），阵亡后数字和头像都变灰。两个都暗才算阵亡。"""
    top = round(HP_Y + HP_STEP * k - 4)
    hp = img[max(0, top - 20):top - 2, 1480:1540].max(axis=2)          # 每个像素取最亮的通道：红字也算亮
    av = cv2.cvtColor(img[max(0, top - 6):top + 30, 1548:1598], cv2.COLOR_BGR2GRAY)
    return not (np.percentile(hp, 99) < 180 and np.percentile(av, 90) < 90)


def _eye_template():
    """眼睛图标模板（assets/eye_view.png，36×36，圆形掩膜）。圆形底是近黑、图标是白线，背景场景不参与比对。"""
    global _eye
    if _eye is None:
        im = cv2.imdecode(np.fromfile(os.path.join(ROOT, "assets", "eye_view.png"), np.uint8), cv2.IMREAD_COLOR)
        if im is None or im.shape[:2] != (EYE_SIZE, EYE_SIZE):
            raise RuntimeError("缺少 assets/eye_view.png（眼睛图标模板）")
        yy, xx = np.mgrid[0:EYE_SIZE, 0:EYE_SIZE]
        c = (EYE_SIZE - 1) / 2
        mask = (((xx - c) ** 2 + (yy - c) ** 2) <= (EYE_R - 1) ** 2).astype(np.uint8)
        _eye = (im.astype(np.float32), np.dstack([mask] * 3).astype(np.float32))
    return _eye


def viewing(img):
    """正在看右侧第几个玩家（0..7）。被看的那一行头像右边有个白眼睛图标；没有（或没认出来）返回 (None, 分数)。
    返回 (第几行, 最高分)，最高分 < EYE_MIN 时第一项是 None。"""
    try:
        tpl, mask = _eye_template()
    except RuntimeError:
        return None, 0.0
    h, w = img.shape[:2]
    best, who = 0.0, None
    for k in range(8):
        cy = round(HP_Y + HP_STEP * k - 4) + EYE_DY
        y0, x0 = cy - EYE_SIZE // 2 - EYE_SHIFT, EYE_X - EYE_SIZE // 2 - EYE_SHIFT
        if y0 < 0 or x0 < 0 or y0 + EYE_SIZE + 2 * EYE_SHIFT > h or x0 + EYE_SIZE + 2 * EYE_SHIFT > w:
            continue
        reg = img[y0:y0 + EYE_SIZE + 2 * EYE_SHIFT, x0:x0 + EYE_SIZE + 2 * EYE_SHIFT].astype(np.float32)
        r = cv2.matchTemplate(reg, tpl, cv2.TM_CCOEFF_NORMED, mask=mask)
        s = float(np.where(np.isfinite(r) & (np.abs(r) <= 1.01), r, -1).max(initial=-1))
        if s > best:
            best, who = s, k
    return (who if best >= EYE_MIN else None), round(best, 3)


def _avatar_vec(img, k):
    """右侧第 k 行玩家头像内圈的灰度特征（12×12，L2 归一化后存成 int8 的 base64）。
    玩家头像整局不变、各人不同；生僻字名字 OCR 读不出（如 龘炎刃鬻 只读成乱字或读不出）时，前端靠头像认人，
    保证同一个人跨帧/跨重排都能归到同一条羁绊记录。圆心用外圈橙/黄/红环的位置自己找：普通行 x≈1554，
    被观看的那行版式左移 18px（x≈1536），不能写死一个位置。"""
    cy = round(HP_Y + HP_STEP * k)
    x0, x1 = 1490, 1600
    y0, y1 = max(0, cy - 28), min(H, cy + 28)
    hsv = cv2.cvtColor(img[y0:y1, x0:x1], cv2.COLOR_BGR2HSV)
    m = (hsv[..., 0] >= 5) & (hsv[..., 0] <= 33) & (hsv[..., 1] > 110) & (hsv[..., 2] > 130)
    xs = np.where(m.any(0))[0]
    cx = int(round((xs[0] + xs[-1]) / 2)) + x0 if len(xs) >= 20 else 1554
    cx = max(1528, min(1578, cx))
    r = 11
    c = _crop(img, (cx - r, cy - r, cx + r, cy + r))
    if c.size == 0:
        return ""
    g = cv2.cvtColor(c, cv2.COLOR_BGR2GRAY)
    v = cv2.resize(g, (12, 12), interpolation=cv2.INTER_AREA).astype(np.float32).ravel()
    v -= v.mean()
    n = float(np.linalg.norm(v))
    if n < 1e-3:
        return ""
    q = np.clip(np.round(v / n * 127), -127, 127).astype(np.int8)
    return base64.b64encode(q.tobytes()).decode("ascii")


def _players(img):
    """右侧 8 个玩家：名字（自己那行只有血量数字，会被跳过；生僻字读不出时 name 为空）+ 是否阵亡 + 头像特征。
    固定小格 + _lines 缓存，名字不变时不耗 OCR。"""
    want = []
    for k in range(8):
        top = HP_Y + HP_STEP * k - 4
        want.append(("pname%d" % k, (1435, round(top), 1535, round(top + 27))))
    found = {}
    for key, b, t, c in _lines(img, want):
        if key.startswith("pname"):
            found[key[5:]] = (t.strip() if t else "", float(c or 0))
    cy = _own_hp(img)
    own_k = round((cy - HP_Y) / HP_STEP) if cy else None      # 自己那行是血量数字，不是名字：跳过
    out = []
    for k in range(8):
        if own_k == k:
            continue
        t, c = found.get(str(k), ("", 0.0))
        name = t if (c >= 0.5 and re.search(r"[一-鿿A-Za-z]", t)) else ""
        if not name and t and re.fullmatch(r"[0-9xX×+\-_.·\s]+", t):   # 纯数字（血量/乱码）不当名字
            continue
        out.append({"i": k, "name": name, "dead": not _alive(img, k), "av": _avatar_vec(img, k)})
    return out


def _panel(rows):
    """羁绊栏每一行：名字用已知羁绊名校正；激活的行左边有人数，没激活的行下面是“1/2”。"""
    out, ok, keys = [], set(), zoom_read.trait_keys()
    for i, r in rows.items():
        n = r.get("name")
        if not n:
            continue
        m = re.match(r"(\d{1,2})(\D.*)", n["t"])                       # 人数和名字挨得近，会连在一起读：6离子火花
        k, lead = _near(n["t"], keys), None
        if m and not (k and k[0].isdigit() and k == zoom_read._key(n["t"])):
            k2 = _near(m[2], keys) or _near(n["t"][1:], keys)
            if k2:
                k, lead = k2, m[1] if _near(m[2], keys) else n["t"][0]
        if not k:
            continue
        ok.add(i)
        badge = r.get("badge")
        count = badge["t"] if badge and re.fullmatch(r"\d{1,2}", badge["t"]) else lead
        below = r.get("below")
        ratio = below and re.fullmatch(r"(\d{1,2})/(\d{1,2})", below["t"])
        on = count is not None and not (ratio and int(ratio[1]) < int(ratio[2]) and lead is None and int(count) == int(ratio[1]) and int(count) < int(ratio[2]) and n["x"] < 0.088)
        x = (NAME_X[0] if on else 131) / W
        out.append({**n, "t": k, "x": x})
        if on:
            out.append({"t": count, "c": n["c"], "x": 128 / W, "y": n["y"], "w": 14 / W, "h": n["h"]})
        if below:
            out.append({**below, "x": x, "y": n["y"] + n["h"] * 0.9})
    return out, ok


def _fit(img):
    """缩放到 1600×900；不是 16:9 返回 None"""
    h, w = img.shape[:2]
    if abs(w / h - 16 / 9) > 0.03:
        return None
    return img if (w, h) == (W, H) else cv2.resize(img, (W, H), interpolation=cv2.INTER_AREA)


def _stage(t):
    """中间的横线经常读漏：42 = 4-2"""
    m = re.search(r"([1-7])\D*([1-7])$", t)
    return "%s-%s" % m.groups() if m else None


def _first(got):
    """第 1 阶段的位置读到的字 → 1-x；后面阶段这里是小图标，读出来的不算"""
    m = re.fullmatch(r"1\D?([1-4])", got[0]) if got and got[1] >= 0.8 else None
    return "1-" + m[1] if m else None


def _tail(c):
    """名字后面的 I / II / III 和 + 号，文字识别会漏掉，直接数笔画。返回 "II+" 这样的字，没有就是 "" """
    g = cv2.cvtColor(c, cv2.COLOR_BGR2GRAY)
    lo, hi = np.percentile(g, 20), float(g.max())
    n, lab, st, _ = cv2.connectedComponentsWithStats((g > lo + 0.5 * (hi - lo)).astype(np.uint8), connectivity=8)
    parts = sorted((tuple(int(v) for v in s[:5]) for s in st[1:] if s[4] >= 6), reverse=True)       # 从右往左
    bars = plus = 0
    left = None
    for x, y, w, h, a in parts:
        if left is not None and left - (x + w) > 7:
            break
        on = lab[y:y + h, x:x + w] > 0
        k = 2 if 16 <= w <= 21 else 1                     # 两个加号会连在一起
        if not bars and 7 <= w / k <= 12 and 7 <= h <= 12 and a < 0.5 * w * h and on.mean(1).max() > 0.8 and (on.mean(0) > 0.8).sum() >= k:
            plus += k
        elif w <= 5 and 10 <= h <= 14 and a >= 0.6 * w * h:
            bars += 1
        else:
            bars *= left is None or left - (x + w) >= 3      # I 前面有空格；贴着的是汉字自己的竖（剐）
            break
        left = x
    return "I" * bars + "+" * plus if bars <= 3 else "+" * plus


def _hex(t, tail):
    """读到的字 + 数出来的后缀 → 名单里的海克斯；拿不准返回 None"""
    names = zoom_read.hex_names()
    k = zoom_read.hex_key(t)
    base = re.sub(r"[IlⅠⅡⅢ1|丨]*\+*$", "", k) or k
    for x in (base + tail, k + tail, k, base):
        if x in names:
            return names[x]
    if len(base) < 3:
        return None
    full, sc = base + tail, []
    for n, v in names.items():                            # 生僻字读错（千刀万剐 → 刀万刷）：找明显最像的，后缀必须一样
        if re.search(r"I*\+*$", n)[0] == tail and abs(len(n) - len(full)) <= 2:
            sc.append((difflib.SequenceMatcher(None, n, full, False).ratio(), v))
    sc.sort(reverse=True)
    return sc[0][1] if sc and sc[0][0] >= 0.55 and (len(sc) < 2 or sc[0][0] - sc[1][0] >= 0.15) else None


def read_choice(img):
    """选海克斯的画面：只读标题、三张牌的名字、每张还能刷新几次，约 0.05 秒。不是这个画面返回 None"""
    w0, h0, img = img.shape[1], img.shape[0], _fit(img)
    if img is None:
        return None
    white = _crop(img, PICK_TITLE).min(2) > 200
    if not 400 < white.sum() < 3000:                       # 先看标题那里有没有一行白字
        return None
    want = [("title", PICK_TITLE), ("stage", STAGE)]
    want += [("pick%d" % i, (x - PICK_W, PICK_Y[0], x + PICK_W, PICK_Y[1])) for i, x in enumerate(PICK_X)]
    want += [("roll%d" % i, (x + 6, ROLL_Y[0], x + 26, ROLL_Y[1])) for i, x in enumerate(PICK_X)]
    got = {k: (b, t, c) for k, b, t, c in _lines(img, want)}
    if "选择" not in got.get("title", (0, "", 0))[1]:
        return None
    boxes, pick, rolls = [], [], []
    for i, x in enumerate(PICK_X):
        b, t, c = got.get("pick%d" % i, (None, "", 0))
        name = None
        if b and abs((b[0] + b[2]) / 2 - x) < 12:         # 名字都是居中的；牌还在翻的时候读到的不算
            name = _hex(t, _tail(_crop(img, b)))
        if name:
            boxes.append({"t": name, "c": round(float(c), 3), **_rel(b)})
        pick.append(name)
        r = got.get("roll%d" % i, (None, "", 0))[1]
        rolls.append(int(r) if re.fullmatch(r"\d", r) else None)
    st = _stage(got["stage"][1]) if "stage" in got else None
    if st:
        boxes.append({"t": st, "c": 1.0, **_rel(STAGE)})
    return {"engine": "RapidOCR（电脑版快速识别）", "width": w0, "height": h0, "boxes": boxes, "items": [], "pcOther": True, "pick": pick, "rolls": rolls}


def read_other(img):
    """选秀、看别人的棋盘、打开了面板：只看上面的阶段。看不到阶段返回 None（大厅、结算、转场）"""
    w0, h0, img = img.shape[1], img.shape[0], _fit(img)
    if img is None:
        return None
    got = {k: (t, c) for k, _, t, c in _lines(img, [("stage", STAGE), ("stage1", STAGE_1), ("stageP", STAGE_P)])}
    st = next((s for s in (_stage(got[k][0]) for k in ("stage", "stageP") if k in got and got[k][1] >= 0.6) if s), None) or _first(got.get("stage1"))
    return st and {"engine": "RapidOCR（电脑版快速识别）", "width": w0, "height": h0, "boxes": [{"t": st, "c": 1.0, **_rel(STAGE)}], "items": [], "pcOther": True}


def read_scout(img):
    """看别人的棋盘：羁绊栏和看自己时是同一套固定格子，按格子读（比整屏识别快一个量级）；
    棋盘左边那块小区域整块识别一下，找对手的名字牌。
    另外读右侧玩家列表、认出“正在看第几行”（眼睛图标）。
    返回 {"panel": 羁绊栏文字框, "rows": 认出的行数, "banner": 名字牌区域的文字框,
          "players": [{i,name,dead}], "viewing": 第几行或 None, "viewScore": 眼睛图标匹配分}"""
    img = _fit(img)
    if img is None:
        return {"panel": [], "rows": 0, "banner": [], "players": [], "viewing": None, "viewScore": 0.0}
    t0 = time.perf_counter()
    want = []
    for k in range(ROWS):
        y = ROW_Y + ROW_STEP * k
        want.append(("name%d" % k, (BADGE_X[0] - 2, y - 10, NAME_X[1], y + 10)))   # 名字格里已经带上了左边的人数数字（如“2心之钢”），不用再单独读人数格
        want.append(("below%d" % k, (BELOW_X[0], y + 8, BELOW_X[1], y + 26)))
    rows = {}
    for key, b, t, c in _lines(img, want):
        if not t or c < 0.5:
            continue
        m = re.match(r"(name|badge|below)(\d)", key)
        if m:
            rows.setdefault(int(m[2]), {})[m[1]] = {"t": t, "c": round(float(c), 3), **_rel(b)}
    panel, ok = _panel(rows)
    t1 = time.perf_counter()
    who, score = viewing(img)
    t2 = time.perf_counter()
    # 名字牌（banner）只是眼睛认不出时的兜底，且羁绊栏不到 2 行服务端也用不上：那一步是整块 OCR，别每帧都跑
    banner = _banner(img) if (who is None and len(ok) >= 2) else []
    t3 = time.perf_counter()
    players = _players(img)
    t4 = time.perf_counter()
    _prof.update(panel=int((t1 - t0) * 1000), view=int((t2 - t1) * 1000), banner=int((t3 - t2) * 1000),
                 players=int((t4 - t3) * 1000), bannerN=len(banner), view_=who)
    return {"panel": panel, "rows": len(ok), "banner": banner, "players": players, "viewing": who, "viewScore": score}


def _banner(img):
    """棋盘左边一小块（对手名字牌可能在这）整块识别，坐标换算回整幅画面。这块画面没变就用上次结果（切到同一家时不用重读）。"""
    x0, y0, x1, y1 = 240, 330, 640, 510
    global _banner_at, _banner_last
    same, got = _same("banner", img, (x0, y0, x1, y1))
    if same:
        return got or []
    if time.time() - _banner_at < 1.5:                 # 这块区域里棋盘单位一直在动：1.5 秒内沿用上次认出的名字牌
        return _banner_last
    try:
        res = ocr_engine.recognize(cv2.imencode(".jpg", img[y0:y1, x0:x1], [cv2.IMWRITE_JPEG_QUALITY, 95])[1].tobytes())
    except Exception:
        return []
    cw, ch = x1 - x0, y1 - y0
    out = [{**b, "x": (x0 + b["x"] * cw) / W, "y": (y0 + b["y"] * ch) / H, "w": b["w"] * cw / W, "h": b["h"] * ch / H} for b in res.get("boxes", [])]
    _banner_at, _banner_last = time.time(), out
    _seen["banner"] = (got, out)
    return out


def read(img):
    w, h, img = img.shape[1], img.shape[0], _fit(img)
    if img is None or not is_match(img):
        return None
    gx = COIN[0] + int(np.where(_coin(img).sum(0) >= 2)[0].max()) + 3
    want = [("stage1", STAGE_1), ("stage", STAGE), ("level", LEVEL), ("xp", XP), ("gold", (gx,) + GOLD[1:]), ("streak", STREAK)]
    want += [("shop", (x, SHOP_Y[0], x + SHOP_W, SHOP_Y[1])) for x in SHOP_X]
    want += [("duet", (x + CARD_X[0], CARD_Y[0], x + CARD_X[1], CARD_Y[1])) for x in SHOP_X]
    cy = _own_hp(img)
    if cy:
        want.append(("hp", (HP_X[0], cy - 14, HP_X[1], cy + 14)))
    for k in range(ROWS):
        y = ROW_Y + ROW_STEP * k
        want.append(("name%d" % k, (BADGE_X[0] - 2, y - 10, NAME_X[1], y + 10)))
        want.append(("below%d" % k, (BELOW_X[0], y + 8, BELOW_X[1], y + 26)))
    boxes, rows, duet, res = [], {}, [], {"goldBox": None, "streak": None, "hpBox": None}
    for key, box, t, c in _lines(img, want):
        if not t or c < 0.5:
            continue
        if key in ("stage", "stage1"):
            t = _stage(t) if key == "stage" else _first((t, c))
            if not t or any(b.get("stage") for b in boxes):
                continue
            boxes.append({"t": t, "c": round(float(c), 3), "stage": True, **_rel(box)})
            continue
        if key == "duet":
            if t == "合奏":
                duet.append(box[0] / W)
            continue
        b = {"t": t, "c": round(float(c), 3), **_rel(box)}
        if key in ("gold", "streak", "hp"):
            m = re.fullmatch(r"\D{0,2}(\d{1,3})", t)
            if not m:
                continue
            b["t"] = m[1]
            if key == "gold":
                res["goldBox"] = b
            elif key == "streak":
                f = _hsv(img, FLAME)
                warm = ((f[..., 1] > 130) & (f[..., 2] > 140) & (f[..., 0] < 22)).sum()
                cold = ((f[..., 1] > 75) & (f[..., 2] > 120) & (f[..., 0] > 85) & (f[..., 0] < 125)).sum()
                if max(warm, cold) > 12 and 0 < int(m[1]) <= 20:
                    res["streak"] = int(m[1]) * (1 if warm > cold else -1)
                continue
            elif int(m[1]) <= 100:
                res["hpBox"] = b
            else:
                continue
        elif key == "shop":
            heroes = zoom_read.hero_names()
            n = _near({"烟": "烬"}.get(re.sub(r"\W", "", t), re.sub(r"\W", "", t)), heroes)
            if not n:
                continue
            b.update(t=heroes[n], shop=True)
        m = re.match(r"(name|badge|below)(\d)", key)
        if m:
            rows.setdefault(int(m[2]), {})[m[1]] = b
        else:
            boxes.append(b)
    for b in boxes:
        if b.get("shop") and any(abs(x - b["x"]) < 0.05 for x in duet):
            b["duet"] = True
    panel, ok = _panel(rows)
    res["rowGap"] = ok != set(range(len(ok)))                      # 中间少一行：被说明框挡住、或者没读清
    if not res["goldBox"]:          # 连金币都没读到，多半被别的东西挡住了，交给整屏识别
        return None
    items = read_items(img)
    res["players"] = _players(img)        # 右侧玩家名字 + 是否阵亡（给“已识别/未识别”和侦察归属用）
    return {"engine": "RapidOCR（电脑版快速识别）", "width": w, "height": h, "fast": True, "boxes": boxes + panel, "panel": panel, "items": [i for i in items if not i.get("done")],
            "held": [i["name"] for i in items if i.get("done")] if len(_done_icons()[0]) >= 30 else None, **res}
