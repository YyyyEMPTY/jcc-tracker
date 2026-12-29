# -*- coding: utf-8 -*-
"""下载英雄头像 / 缺的装备图标到本机缓存（第三方素材，不随仓库分发）。

用法：python scripts/fetch_icons.py
会把图标写到 jccdata/hero_icons/ 与 jccdata/icons/，并生成 jccdata/hero_icons.json
（英雄名 → 头像文件名）。网页靠它显示常用阵容里的头像与装备图标；不下载也能用（文字占位/远程地址兜底）。
"""
import concurrent.futures as cf
import json
import os
import re
import sys
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "jccdata")
UA = {"User-Agent": "Mozilla/5.0"}


def norm(s):
    return re.sub(r"[\s·•・\-—_.]", "", s)


def strip_paren(s):
    return re.sub(r"[（(].*?[)）]", "", s)


def main():
    g = json.load(open(os.path.join(DATA, "gamedata.json"), encoding="utf-8"))
    gh = {h["name"]: h.get("icon") for h in g["heroes"]}
    cs = json.load(open(os.path.join(DATA, "champions_s19.json"), encoding="utf-8"))["champions"]
    ro = {c["name"]: c.get("icon") for c in cs}
    gnorm = {norm(n): n for n in gh}
    rnorm = {norm(strip_paren(n)): n for n in ro}
    comps = json.load(open(os.path.join(DATA, "comps.json"), encoding="utf-8"))["comps"]
    extra = json.load(open(os.path.join(DATA, "comps_extra.json"), encoding="utf-8"))["comps"]
    names = set()
    for c in comps:
        names.update(h["name"] for h in c["heroes"])
    for e in extra:
        names.update(e["heroes"])
    os.makedirs(os.path.join(DATA, "hero_icons"), exist_ok=True)
    tasks, hmap, unresolved = [], {}, []
    for n in sorted(names):
        url, key = None, norm(n)
        if gh.get(n):
            url = gh[n]
        elif gh.get(gnorm.get(key)):
            url = gh[gnorm[key]]
        elif ro.get(rnorm.get(key)):
            url = ro[rnorm[key]]
        elif gh.get(gnorm.get(key.replace("垭", "娅"))):
            url = gh[gnorm[key.replace("垭", "娅")]]
        if not url:
            unresolved.append(n)
            continue
        base = url.rsplit("/", 1)[-1]
        hmap[n] = base
        tasks.append((url, os.path.join(DATA, "hero_icons", base)))
    items_missing = []
    imap = {it["name"]: it for it in g["items"]}
    icon_dir = os.path.join(DATA, "icons")
    have = {f[:-4] for f in os.listdir(icon_dir) if f.endswith(".png")} if os.path.isdir(icon_dir) else set()
    need = set()
    for c in comps:
        for _h, its in (c.get("items") or {}).items():
            need.update(its)
    for n in sorted(need):
        it = imap.get(n)
        if it and it["id"] not in have and it.get("icon"):
            tasks.append((it["icon"], os.path.join(icon_dir, it["id"] + ".png")))
            items_missing.append(n)

    def fetch(t):
        url, path = t
        if os.path.exists(path) and os.path.getsize(path) > 800:
            return True
        for _ in range(2):
            try:
                req = urllib.request.Request(url, headers=UA)
                with urllib.request.urlopen(req, timeout=25) as r:
                    data = r.read()
                if len(data) < 300:
                    raise ValueError("tiny file")
                open(path, "wb").write(data)
                return True
            except Exception:
                time.sleep(0.6)
        print("  fail", url)
        return False

    print("to fetch: hero icons %d, missing item icons %d, unresolved %s" % (len(hmap), len(items_missing), unresolved))
    ok = 0
    with cf.ThreadPoolExecutor(12) as ex:
        for r in ex.map(fetch, tasks):
            ok += 1 if r else 0
    json.dump({"heroes": hmap, "unresolved": unresolved}, open(os.path.join(DATA, "hero_icons.json"), "w", encoding="utf-8"), ensure_ascii=False)
    print("done: %d/%d ok; wrote jccdata/hero_icons.json (%d entries)" % (ok, len(tasks), len(hmap)))


if __name__ == "__main__":
    sys.exit(main())
