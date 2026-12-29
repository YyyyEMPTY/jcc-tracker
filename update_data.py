#!/usr/bin/env python3
"""从「金铲铲大数据」(https://www.dataj.cc) 拉取当前赛季资料和最新补丁的统计数据。

只用 Python 标准库。按需运行（工具启动时、点“更新数据”时、或运行中每小时检查一次版本），
每次请求之间间隔 1 秒，不做高频抓取。数据站的 robots.txt 允许这些页面。

用法：
    python update_data.py            # 更新
    python update_data.py --check    # 只看线上版本，不写文件
    python update_data.py --heroes   # 只重抓每个棋子的装备数据
    python update_data.py --icons    # 只补下载缺的装备图标
"""
import datetime
import json
import os
import re
import shutil
import sys
import threading
import time
import urllib.request

BASE = "https://www.dataj.cc"
SET_ID = 19
UA = "Mozilla/5.0 (jcc-helper personal tool; on-demand)"
ROOT = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(ROOT, "jccdata")  # 不能叫 data：GitHub 同步工具会跳过名为 data 的文件夹
HISTORY = os.path.join(DATA, "history")
MAX_COMPS = 18          # 抓取详情（站位、海克斯）的阵容数量上限
MIN_COMP_SAMPLE = 150   # 样本太少的阵容不抓详情
MIN_EARLY_SAMPLE = 8    # 前期棋盘（4~6 人口）至少打过这么多回合才收
HERO_MAX_AGE_H = 24     # 单个棋子的装备数据：补丁没变时，隔这么久才重抓（90 多页）
HERO_FRESH_AGE_H = 6    # 新补丁样本还少（<10000 局）时，隔这么久重抓


def _get(path):
    req = urllib.request.Request(BASE + path, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=40) as r:
        return r.read().decode("utf-8")


def _payload(html):
    """把 Next.js 页面里 self.__next_f.push 的数据片段拼回一段文本。"""
    parts = re.findall(r'self\.__next_f\.push\(\[1,(".*?")\]\)</script>', html, re.S)
    return "".join(json.loads(p) for p in parts)


def _extract(text, key):
    out, i, dec, pat = [], 0, json.JSONDecoder(), '"%s":' % key
    while True:
        i = text.find(pat, i)
        if i < 0:
            return out
        j = i + len(pat)
        try:
            v, end = dec.raw_decode(text, j)
            out.append(v)
            i = end
        except ValueError:
            i = j


def _first(text, key, default=None):
    v = _extract(text, key)
    return v[0] if v else default


def _now():
    return datetime.datetime.now(datetime.timezone.utc).astimezone().isoformat(timespec="seconds")


def check_online_version(log=print):
    """只读一页，返回线上当前版本和版本列表。"""
    t = _payload(_get("/hex"))
    return _first(t, "initialGameVersion"), _first(t, "gameVersions", [])


def _trim_gamedata(gd):
    equips = gd["equip"]
    by_id = {e["id"]: e for e in equips}
    keep_types = {"基础装备", "成型装备", "转职纹章", "光明武器", "神器装备", "特殊装备", "辅助装备"}
    items = []
    for e in equips:
        if e.get("type") not in keep_types:
            continue
        r1 = by_id.get(e.get("synthesis1") or "0", {}).get("name")
        r2 = by_id.get(e.get("synthesis2") or "0", {}).get("name")
        items.append({
            "id": e["id"], "name": e["name"], "type": e["type"],
            "desc": (e.get("descText") or e.get("basicDesc") or "").strip(),
            "stats": (e.get("basicDesc") or "").strip(),
            "recipe": [r1, r2] if r1 and r2 else None,
            "icon": e.get("picture"),
        })
    hexes = [{"id": h["id"], "name": h["name"], "desc": (h.get("descText") or "").strip(),
              "tier": h.get("level"), "icon": h.get("icon")} for h in gd["hex"]]
    traits = [{"id": t["id"], "checkId": t.get("checkId"), "name": t["name"],
               "kind": "职业" if t.get("type") == "1" else "种族/特殊",
               "levels": t.get("numList"), "desc": (t.get("realDesc") or t.get("descText") or "").strip()}
              for t in gd["trait"]]
    trait_by_check = {str(t["checkId"]): t["name"] for t in traits}
    # 棋子身上的羁绊编号有的是复合的（"525|513"：格温、提莫、迦娜、阿卡丽…），要拆开看，
    # 否则这些棋子会被算成没有羁绊，后期阵容就永远推不出来。个别编号数据站写错了，按羁绊描述补上。
    trait_fix = {"231": "节奏大师"}

    def trait_names(v):
        out = []
        for p in str(v if v is not None else "").split("|"):
            n = trait_by_check.get(p.strip()) or trait_fix.get(p.strip())
            if n and n not in out:
                out.append(n)
        return out

    heroes, seen, hero_id_name = [], set(), {}
    for h in gd["hero"]:
        hero_id_name[str(h["id"])] = h["name"]
        if str(h.get("setId")) != str(SET_ID) or not (1 <= int(h.get("price") or 0) <= 5):
            continue
        if h["name"] in seen:
            continue
        seen.add(h["name"])
        ts = trait_names(h.get("raceId"))
        for n in trait_names(h.get("jobId")):
            if n not in ts:
                ts.append(n)
        heroes.append({
            "id": str(h["id"]), "name": h["name"], "price": int(h["price"]),
            "traits": ts,
            "range": h.get("attackRange"), "skill": h.get("skillName"), "icon": h.get("picture"),
        })
    aliases = gd.get("searchAlias", [])
    return {"items": items, "hexes": hexes, "traits": traits, "heroes": heroes,
            "aliases": aliases, "skills": _skills(gd)}, hero_id_name


def _skills(gd):
    """每个棋子的属性和技能数值（按星级），给机制模型 web/mech.js 算装备用。

    vals 是技能说明里每一段数值的 [1星, 2星, 3星]，顺序和数据站一致；热补丁改数字会自动跟着变。
    shape 是去掉数字后的技能说明：它变了说明机制本身可能改了，要人工复查 mechanics.json。
    """
    out = {}
    for h in gd["hero"]:
        if str(h.get("setId")) != str(SET_ID) or not (1 <= int(h.get("price") or 0) <= 7):
            continue
        hid = str(h["id"])
        if len(hid) != 5 or hid[0] not in "123":
            continue
        name, star = h["name"], hid[0]
        o = out.setdefault(name, {"hp": [0, 0, 0], "ad": [0, 0, 0]})
        if o.get("key") not in (None, hid[1:]):   # 同名的其他单位（召唤物、复制体），只留第一个
            continue
        o["key"] = hid[1:]
        o["hp"][int(star) - 1], o["ad"][int(star) - 1] = h.get("initHp"), h.get("initAttackDamage")
        if star != "1":
            continue
        vals = []
        for seg in (h.get("skillValueDesc") or "").split("|"):
            m = re.findall(r"([\d.]+)(%?)/([\d.]+)%?/([\d.]+)%?", seg)
            vals.append([round(float(x) / (100 if m[-1][1] else 1), 5) for x in (m[-1][0], m[-1][2], m[-1][3])] if m else None)
        text = re.sub(r"<[^>]*>", "", h.get("skillDesc") or "")
        o.update({"as": float(h["attackSpeed"]), "armor": h["armor"], "mr": h["magicResist"], "range": h["attackRange"],
                  "mana": [h["initMp"], h["maxMp"]], "skill": h.get("skillName"), "text": text, "vals": vals,
                  "shape": _shape(text)})
    return {n: o for n, o in out.items() if o.get("vals")}


def _shape(text):
    return re.sub(r"[\d.%\s]+", "", text)


def update(log=print):
    os.makedirs(HISTORY, exist_ok=True)
    log("读取赛季资料（棋子/羁绊/装备/海克斯）…")
    gd = json.loads(_get("/api/web/gamedata?setId=%d" % SET_ID))["data"]
    game, hero_id_name = _trim_gamedata(gd)
    item_id_name = {e["id"]: e["name"] for e in gd["equip"]}

    time.sleep(1)
    log("读取装备统计…")
    te = _payload(_get("/equip"))
    version = _first(te, "initialGameVersion")
    items = [{
        "name": r["name"], "sample": r.get("sampleCount"), "playRate": r.get("playRate"),
        "avg": r.get("avgPlacement"), "top4": r.get("top4Rate"), "win": r.get("topRate"),
        "heroes": [h["name"] for h in (r.get("recommendedHeroes") or [])[:4]],
    } for r in _first(te, "initialRows", [])]

    time.sleep(1)
    log("读取海克斯统计…")
    th = _payload(_get("/hex"))
    versions = _first(th, "gameVersions", [])
    hexes = [{
        "name": r["name"], "sample": r.get("sampleCount"), "avg": r.get("avgPlacement"),
        "top4": r.get("top4Rate"), "win": r.get("topRate"), "playRate": r.get("playRate"),
        "rounds": {s["roundLabel"]: {"sample": s.get("sampleCount"), "avg": s.get("avgPlacement"),
                                     "top4": s.get("top4Rate")} for s in (r.get("roundStats") or [])},
    } for r in _first(th, "initialRows", [])]

    time.sleep(1)
    log("读取阵容列表…")
    tc = _payload(_get("/comp"))
    rows = _first(tc, "initialRows", [])
    comps = []
    for r in rows:
        heroes = r.get("heroes") or []
        hid_to_name = {h["id"]: h["heroName"] for h in heroes}
        core_items = {}
        for e in r.get("equips") or []:
            core_items.setdefault(hid_to_name.get(e.get("compHeroId"), "?"), []).append(
                item_id_name.get(str(e.get("equipId")), str(e.get("equipId"))))
        comps.append({
            "id": r["compId"], "name": r["name"], "tier": r.get("tier"),
            "avg": r.get("avgPlacement"), "top4": r.get("top4Rate"), "win": r.get("topRate"),
            "sample": r.get("sampleCount"),
            "traits": [t["name"] for t in r.get("traits") or []],
            "heroes": [{"name": h["heroName"], "price": h.get("price"), "carry": bool(h.get("isCarry")),
                        "subCarry": bool(h.get("isSubCarry")), "core": bool(h.get("isCore")),
                        "star": h.get("heroStarNum")} for h in heroes],
            "items": core_items,
        })

    detail_targets = [c for c in comps if (c["sample"] or 0) >= MIN_COMP_SAMPLE][:MAX_COMPS]
    early = {}
    for i, c in enumerate(detail_targets, 1):
        time.sleep(1)
        log("读取阵容详情 %d/%d：%s" % (i, len(detail_targets), c["name"]))
        try:
            td = _payload(_get("/comp/%s" % c["id"]))
        except Exception as ex:  # 单个阵容失败不影响整体
            log("  跳过：%s" % ex)
            continue
        comp = _first(td, "initialComp", {}) or {}
        pos = {h["heroName"]: h.get("position") for h in comp.get("heroes") or []}
        for h in c["heroes"]:
            h["pos"] = pos.get(h["name"])
        c["code"] = comp.get("gameCode")
        stats = {h["heroName"]: h for h in _first(td, "initialHeroes", []) or []}
        for h in c["heroes"]:
            s = stats.get(h["name"])
            if s:
                stars = {b["starLevel"]: b.get("avgPlacement") for b in s.get("starBreakdown") or []}
                h["starAvg"] = stars
        rec = _first(td, "initialRecommendedHexes", {}) or {}
        c["hexes"] = [{"name": x["name"], "pick": x.get("pickRate")} for x in rec.get("hexes") or []]
        builds = {}
        for grp in _first(td, "initialBattleBuilds", []) or []:
            _add_early(early, c["id"], grp, hero_id_name)
            cand = [b for b in grp.get("builds") or [] if (b.get("sampleCount") or 0) >= 50]
            if not cand:
                continue
            # 数据站对 4~6 人口给回合胜率，7 人口以上只给最终名次：有胜率比胜率，没有就比平均名次
            rated = [b for b in cand if b.get("winRate") is not None]
            placed = [b for b in cand if b.get("avgPlacement") is not None]
            if rated:
                best = max(rated, key=lambda b: b["winRate"])
            elif placed:
                best = min(placed, key=lambda b: b["avgPlacement"])
            else:
                best = max(cand, key=lambda b: b.get("sampleCount") or 0)
            builds[str(grp.get("peopleNum"))] = {
                "win": best.get("winRate"), "avg": best.get("avgPlacement"), "top4": best.get("top4Rate"),
                "sample": best.get("sampleCount"),
                "heroes": [{"name": hero_id_name.get(str(h["heroId"]), str(h["heroId"])),
                            "star": h.get("heroStarNum"), "pos": h.get("position")} for h in best["heroes"]],
            }
        c["builds"] = builds

    cur = next((v for v in versions if v.get("gameVersion") == version), {})
    meta = {
        "source": "金铲铲大数据 https://www.dataj.cc（高分段对局统计）",
        "season": "S19 棱彩音乐盛典", "setId": SET_ID,
        "version": version, "versionStart": cur.get("startTime"), "battleCount": cur.get("battleCount"),
        "versions": versions, "fetchedAt": _now(),
    }

    prev_meta = _read_json(os.path.join(DATA, "stats.json"), {}).get("meta", {})
    # 版本变了：先把旧版本的统计存档，用来做“热补丁变化”对比和小样本混合
    if prev_meta.get("version") and prev_meta.get("version") != version:
        for name in ("stats.json", "comps.json"):
            src = os.path.join(DATA, name)
            if os.path.exists(src):
                shutil.copy(src, os.path.join(HISTORY, "%s_%s" % (_safe(prev_meta["version"]), name)))
        log("检测到新补丁：%s → %s，旧版本数据已存档。" % (prev_meta["version"], version))

    _write_json(os.path.join(DATA, "gamedata.json"), {"meta": meta, **game})
    try:
        ensure_icons(log, game)
    except Exception as ex:  # 图标失败不影响数据更新
        log("装备图标下载失败：%s" % ex)
    _write_json(os.path.join(DATA, "stats.json"), {"meta": meta, "items": items, "hexes": hexes})
    _write_json(os.path.join(DATA, "comps.json"), {"meta": meta, "comps": comps, "early": list(early.values())})
    # 当前版本也存一份（同版本覆盖），保证以后有对比基准
    shutil.copy(os.path.join(DATA, "stats.json"), os.path.join(HISTORY, "%s_stats.json" % _safe(version)))
    try:
        update_heroes(meta, log)
    except Exception as ex:  # 棋子数据失败不影响其他数据
        log("棋子装备数据更新失败（沿用旧数据）：%s" % ex)
    log("完成：版本 %s，%s 局，装备 %d、海克斯 %d、阵容 %d（详情 %d）。" % (
        version, cur.get("battleCount"), len(items), len(hexes), len(comps), len(detail_targets)))
    return meta


def _add_early(out, comp_id, grp, names):
    """4~6 人口的真实棋盘和每回合胜率，给 web/early.js 用。同一个棋盘后来走成几套阵容的，合在一起，分别记场次。"""
    for b in grp.get("builds") or []:
        n, win = b.get("sampleCount") or 0, b.get("winRate")
        if win is None or n < MIN_EARLY_SAMPLE or not 4 <= (grp.get("peopleNum") or 0) <= 6:
            continue
        hs = sorted([names.get(str(h["heroId"]), str(h["heroId"])), h.get("heroStarNum") or 1] for h in b["heroes"])
        e = out.setdefault(json.dumps(hs, ensure_ascii=False), {"pop": grp["peopleNum"], "heroes": hs, "n": 0, "won": 0, "comps": {}})
        e["n"] += n
        e["won"] = round(e["won"] + n * win / 100, 1)
        e["comps"][str(comp_id)] = e["comps"].get(str(comp_id), 0) + n


def _hours_since(iso):
    try:
        t = datetime.datetime.fromisoformat(iso)
        return (datetime.datetime.now(datetime.timezone.utc) - t).total_seconds() / 3600
    except (TypeError, ValueError):
        return 1e9


def update_heroes(meta, log=print, force=False):
    """每个棋子自己的数据：带哪件装备名次好、三件套、各星级名次；以及各羁绊档位的名次。

    写入 jccdata/heroes.json，给“现在怎么做最强”用。页面多，所以补丁没变时不频繁重抓。
    """
    path = os.path.join(DATA, "heroes.json")
    old = _read_json(path, {})
    om = old.get("meta", {})
    small = (meta.get("battleCount") or 0) < 10000
    max_age = HERO_FRESH_AGE_H if small else HERO_MAX_AGE_H
    if not force and om.get("version") == meta["version"] and _hours_since(om.get("fetchedAt")) < max_age:
        log("棋子装备数据还新（%s），不重抓。" % om.get("fetchedAt"))
        return old

    time.sleep(1)
    log("读取羁绊统计…")
    tiers = {}
    for r in _first(_payload(_get("/trait")), "initialRows", []):
        # traitTierId 末两位 = 第几档
        tiers.setdefault(r["name"], []).append(
            {"tier": int(r["traitTierId"]) % 100, "sample": r.get("sampleCount"), "avg": r.get("avgPlacement")})
    for v in tiers.values():
        v.sort(key=lambda x: x["tier"])

    time.sleep(1)
    log("读取棋子列表…")
    best = {}   # 同名棋子有几条（不同形态），取样本最多的
    for r in _first(_payload(_get("/hero")), "initialRows", []):
        if r["name"] not in best or (r.get("sampleCount") or 0) > (best[r["name"]].get("sampleCount") or 0):
            best[r["name"]] = r
    if not best:
        raise RuntimeError("棋子列表是空的，页面格式可能变了")
    heroes, failed = {}, []
    for i, (name, r) in enumerate(best.items(), 1):
        time.sleep(1)
        if i % 10 == 1:
            log("读取棋子装备数据 %d/%d…" % (i, len(best)))
        try:
            t = _payload(_get("/hero/%s" % r["heroId"]))
        except Exception as ex:  # 单个棋子失败不影响整体
            failed.append(name)
            log("  跳过 %s：%s" % (name, ex))
            continue
        heroes[name] = {
            "id": r["heroId"], "price": r.get("price"), "sample": r.get("sampleCount"), "avg": r.get("avgPlacement"),
            "stars": {str(x["starLevel"]): {"sample": x.get("sampleCount"), "avg": x.get("avgPlacement")}
                      for x in _first(t, "initialStarBreakdown", []) or []},
            "equipCount": [x.get("sampleCount") or 0 for x in sorted(
                _first(t, "initialEquipCountBreakdown", []) or [], key=lambda x: x["equipCount"])],
            "items": [{"name": e["name"], "sample": e.get("sampleCount"), "avg": e.get("avgPlacement")}
                      for e in _first(t, "initialEquipDetails", []) or [] if (e.get("sampleCount") or 0) >= 10],
            "combos": [{"items": [e["name"] for e in c.get("equips") or []], "sample": c.get("sampleCount"),
                        "avg": c.get("avgPlacement")}
                       for c in _first(t, "initialThreeEquipCombos", []) or [] if (c.get("sampleCount") or 0) >= 10],
        }
    if len(heroes) < len(best) * 0.7:
        raise RuntimeError("棋子数据抓取失败太多（%d/%d），保留旧数据" % (len(heroes), len(best)))
    # 没抓到的沿用同补丁的旧数据
    if om.get("version") == meta["version"]:
        for n in failed:
            if n in old.get("heroes", {}):
                heroes[n] = old["heroes"][n]
    if om.get("version") and om["version"] != meta["version"]:
        shutil.copy(path, os.path.join(HISTORY, "%s_heroes.json" % _safe(om["version"])))
    out = {"meta": {**{k: meta[k] for k in ("source", "season", "setId", "version", "battleCount")},
                    "fetchedAt": _now()}, "heroes": heroes, "traits": tiers}
    _write_json(path, out)
    log("棋子装备数据：%d 个棋子，%d 个羁绊。" % (len(heroes), len(tiers)))
    return out


_ev_lock = threading.Lock()
_ev_last = [0.0]


def _explore(key, rules, keep):
    """向数据站的自定义查询要一次统计。按补丁缓存在 jccdata/evidence.json，同一个补丁 24 小时内不重复查；两次请求至少隔 1 秒。

    rules: [(棋子编号, 名字, 星级, 件数)]，留空表示不限；keep(返回的 data) → 要存下来的内容
    """
    path = os.path.join(DATA, "evidence.json")
    ver = _read_json(os.path.join(DATA, "heroes.json"), {}).get("meta", {}).get("version")
    if not ver:
        raise ValueError("还没有棋子数据")

    def load():
        c = _read_json(path, {})
        c = c if c.get("version") == ver else {"version": ver, "data": {}}
        h = c["data"].get(key)
        return c, h if h and _hours_since(h.get("at")) < 24 else None
    _, hit = load()                      # 查过的直接给，不用等前面排队的查询
    if hit:
        return {**hit, "version": ver}
    with _ev_lock:
        cache, hit = load()
        if hit:
            return {**hit, "version": ver}
        time.sleep(max(0, 1 - (time.time() - _ev_last[0])))
        body = json.dumps({"setId": SET_ID, "version": ver, "filter": {"combinator": "and", "rules": [
            {"type": "hero", "targetId": str(i), "targetName": n, "starCount": star, "equipCount": eq, "hexRound": "",
             "equipCarry": "", "nameMatch": False, "enable": True, "exclude": False} for i, n, star, eq in rules]}}).encode("utf-8")
        req = urllib.request.Request(BASE + "/api/web/explorer/query", data=body,
                                     headers={"User-Agent": UA, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=45) as r:
                row = {**keep(json.loads(r.read())["data"]), "at": _now()}
        finally:
            _ev_last[0] = time.time()
        cache["data"][key] = row
        _write_json(path, cache)
        return {**row, "version": ver}


def _hero_id(name):
    return _read_json(os.path.join(DATA, "heroes.json"), {}).get("heroes", {}).get(name, {}).get("id")


def evidence(hero, star, items=3):
    """真实对局核对：高分段里，这个棋子以 star 星、正好带 items 件装备结束的对局有多少、平均第几名。

    注意：这是“结束时的棋盘”，不是中途的强度。（数据站的“1+件”筛选实际不起作用，所以只用精确件数。）
    """
    hid = _hero_id(hero)
    if not hid or star not in (1, 2, 3) or items not in (0, 1, 2, 3):
        raise ValueError("没有这个棋子的编号")
    return _explore("%s|%d|%d" % (hero, star, items), [(hid, hero, str(star), str(items))], lambda d: {
        "hero": hero, "star": star, "items": items, "n": d["overview"].get("battleCount") or 0,
        "avg": d["overview"].get("avgPlacement"), "top4": d["overview"].get("top4Rate")})


def lineup(heroes):
    """这几个核心棋子一起上场的对局里，各自带每件装备的场次和平均名次（装备对这套阵容的实际帮助）。"""
    heroes = sorted(set(heroes))
    ids = [(_hero_id(h), h, "", "") for h in heroes]
    if not 2 <= len(heroes) <= 3 or not all(i[0] for i in ids):
        raise ValueError("要 2~3 个认识的棋子")
    return _explore("阵容|" + "|".join(heroes), ids, lambda d: {
        "heroes": heroes, "n": d["overview"].get("battleCount") or 0, "avg": d["overview"].get("avgPlacement"),
        "items": {h: [{"name": e["name"], "sample": e["sampleCount"], "avg": e["avgPlacement"]}
                      for e in d.get("heroEquips") or [] if e.get("heroName") == h and (e.get("sampleCount") or 0) >= 8] for h in heroes}})


def _wearable(it):
    """会出现在棋子身上的装备（药水、宝箱这类用掉就没的不算）。"""
    return it.get("type") in ("基础装备", "成型装备", "转职纹章", "光明武器", "神器装备", "辅助装备") or "携带者" in (it.get("desc") or "")


def ensure_icons(log=print, game=None):
    """下载装备图标到 jccdata/icons/<装备 id>.png（已有的跳过），识别散件和棋子身上的装备用。返回新下了几个。

    worn_icons/ 里已经有从游戏画面剪下来的样子的，除了散件都不用下。"""
    if game is None:
        game = _read_json(os.path.join(DATA, "gamedata.json"), {})
    icon_dir = os.path.join(DATA, "icons")
    os.makedirs(icon_dir, exist_ok=True)
    cut = {re.split(r"[._]", f)[0] for f in os.listdir(os.path.join(ROOT, "worn_icons"))} if os.path.isdir(os.path.join(ROOT, "worn_icons")) else set()
    todo = [it for it in game.get("items", []) if it.get("icon") and _wearable(it)
            and (it["type"] == "基础装备" or str(it["id"]) not in cut)
            and not os.path.exists(os.path.join(icon_dir, "%s.png" % it["id"]))]
    got, bad = 0, []
    for it in todo:
        path = os.path.join(icon_dir, "%s.png" % it["id"])
        try:
            req = urllib.request.Request(it["icon"], headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=30) as r:
                data = r.read(2_000_000)
            if not data.startswith(b"\x89PNG"):
                raise ValueError("不是 PNG")
            with open(path + ".tmp", "wb") as f:
                f.write(data)
            os.replace(path + ".tmp", path)
            got += 1
        except Exception as ex:                  # 一个下不到不影响别的；下次启动再试
            bad.append(it["name"])
            if len(bad) >= 5 and not got:        # 一上来就连着失败：多半没网，别再试
                log("装备图标下载不了：%s" % ex)
                return got
        time.sleep(0.3)
    if got or bad:
        log("下载装备图标 %d 个%s。" % (got, "，没下到：" + "、".join(bad) if bad else ""))
    return got


def _safe(s):
    return re.sub(r"[^0-9A-Za-z._-]+", "_", str(s))


def _read_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


if __name__ == "__main__":
    if "--icons" in sys.argv:
        ensure_icons()
    elif "--heroes" in sys.argv:
        update_heroes(_read_json(os.path.join(DATA, "stats.json"), {})["meta"], force=True)
    elif "--check" in sys.argv:
        v, vs = check_online_version()
        print("线上版本：", v)
        for x in vs:
            print("  ", x)
    else:
        update()
