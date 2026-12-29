# NOTICE · 来源、数据来源与许可声明（更新 2026-12-29）

本项目（金铲铲记阵容 / jcc-tracker）是一个**非官方、非商业、仅供学习交流**的开源项目。
**禁止任何形式的商业售卖 / 付费分发。** 如任何内容侵犯了您的权益，请通过仓库 Issues 联系，
我们会在核实后**立即删除**相关内容或整个仓库。

## 上游底座（未声明许可证）

本项目基于 **Liuwei103/jcc-helper-collect**（发布包 `v2026.12.14.2`，<https://github.com/Liuwei103/jcc-helper-collect>）二次开发，底座文件源自上游：

`server.py`、`pc_layout.py`、`pc_units.py`、`ocr_engine.py`、`icon_match.py`、`zoom_read.py`、`overlay.py`、`update_data.py`、`web/` 下除 `tracker*` 外的文件、`models/board.onnx`、`worn_icons/`、`train/`、`assets/eye_view.png` 等。

- 截至 2026-12-29，上游仓库的 GitHub `license` 字段为 `null`，发布包也无 LICENSE 文件；按默认版权规则，这些文件的版权归上游作者所有。
- 本项目曾向上游提交再分发/修改许可申请：<https://github.com/Liuwei103/jcc-helper-collect/issues/3>（截至 2026-12-29 未获回复）。
- 本项目在此**明确：不主张上游部分的任何版权，也没有获得原作者的明示授权**；保留上游文件是出于非商业学习交流之目的。**若原作者提出异议，将立即删除相关文件或整个仓库。**
- 如果你要商用或再分发，请先自行联系上游作者取得许可（或不要使用本项目）。

## 本项目新增/重写的部分（非商业使用许可，见 LICENSE）

- `web/tracker.js`、`web/tracker-core.js`、`web/tracker.css`（记阵容前端：常用阵容预览/筛选、来牌推荐、HUD 构建、被动展示状态）
- `web/app.js` 中新增的记阵容相关逻辑（原生采集循环、无头工作页/被动展示模式；对上游代码的修改仍属衍生部分）
- `overlay.py`/`server.py` 中新增的记阵容相关功能（HUD 面板/右侧玩家标签/前两个羁绊、原生抓帧、native 直通 OCR、工作页管理与定时回收、提交内存闸门、常用阵容/状态同步等）——这些是上游文件的衍生修改
- `tests/`（含新增单测）、`scripts/fetch_icons.py`、`package.json`、`README.md`、`NOTICE.md`、`LICENSE`、`CONTRIBUTING.md`、`docs/*`、`启动*.bat`、`launch_secondary.ps1`、`make_shortcut.ps1`

对上游文件的主要修改：`server.py`（原生采集/native OCR/自动侦测历史/工作页/内存闸门/favcomps/state 等接口）、`overlay.py`（HUD 内容与布局、玩家标签与确认阵容、HUD 区域涂黑）、`web/app.js`（记阵容模式跳过旧推荐引擎、关闭 units、native 轮询/工作页/被动展示、多处性能优化）、`web/index.html`（标题与脚本）、`web/tracker*`（重写）。

## 第三方依赖（由 pip 安装，各依其许可证）

rapidocr-onnxruntime、onnxruntime、numpy、opencv-python、pillow、PyYAML、shapely 等。

## 数据来源（版权归各自权利人，仅用于非商业学习交流）

> 以下数据/图片随仓库保留是为了开箱即用；**版权均归原权利人**，本项目不主张权利。
> **如有侵权，请通过 Issues 告知，立即删除。**

| 内容 | 来源 |
| --- | --- |
| 对局统计、装备/海克斯统计、阵容（33 套）、英雄数据（gamedata.json / stats.json / comps.json / heroes.json / history/* / evidence.json 缓存等） | 金铲铲大数据 **dataj.cc**（<https://www.dataj.cc>，高分段对局统计；`update_data.py` 运行时自动同步） |
| 推荐阵容补充（dataj） | dataj.cc `/api/web/comp/recommended?setId=19` |
| 补充阵容（comps_extra.json） | 游侠手游 **ali213**（m.ali213.net，S19 阵容大全 14 篇）+ **metabot.gg**（第 19 赛季阵容 18 套）+ **maomitft.com**（`#comps?season=jcc`，33 套，加入 24 套） |
| 棋子/羁绊官方资料（champions_s19.json / traits_s19.json） | 腾讯官方金铲铲资料库 **game.gtimg.cn**（`images/lol/act/jkzlk/js/19/19.19.1-S20/`）；解锁条件来自 jcc.np5.top S19 资料页 |
| 英雄头像（jccdata/hero_icons/、hero_icons.json，94 张） | 腾讯官方资料库 **game.gtimg.cn**（头像图）与 **img.dataj.cc**；由 `scripts/fetch_icons.py` 下载缓存 |
| 装备图标（jccdata/icons/） | **img.dataj.cc/images/equip/** 与上游发布包自带图标；缺的由 `scripts/fetch_icons.py` 下载 |
| 模型 `models/board.onnx`、`worn_icons/`、`assets/eye_view.png`、`train/` | 来自上游 `Liuwei103/jcc-helper-collect` 发布包 v2026.12.14.2（上游/原权利人） |
| 游戏画面/UI/图标版权 | 腾讯 / 拳头游戏（Riot Games）及各自权利人 |

- 真实对局截图/调试数据（`train/.runtime`、`.worker_profile/`、`var/`、`.tmp` 等）不进仓库。
- 本项目的英雄头像与装备图标仅用于在本地网页/界面中展示对应棋子与装备。

## 非商业与侵权处理

- 本项目为**非商业**项目：禁止出售、付费分发、付费下载、付费服务/会员/广告变现等任何商业用途（详见 LICENSE）。
- 非官方项目，与腾讯、拳头及《金铲铲之战》官方无关。
- 只读本机屏幕上的游戏画面，不读内存、不抓包；第三方工具可能违反游戏用户协议，使用风险自担。
- **如任何权利人认为本仓库内容侵犯其权益，请通过 GitHub Issues 联系，我们会在核实后立即删除相关文件/内容（必要时删除整个仓库）。**
- 本文不构成法律意见。
