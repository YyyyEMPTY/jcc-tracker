# 架构说明（金铲铲记阵容）

## 数据流

```
游戏窗口（前台，jkchess_hd）
  └─ server.py `_native_loop`：`_game_hwnd()` 找窗口 → 要求在前台 → ImageGrab 抓客户区 → 缩到 ≤1600×900
       → `overlay.hud_regions()` 涂黑 HUD 覆盖区（免得 OCR 读到小窗自己的字）→ JPEG 存 `_native["jpeg"]`
         └─ 无头 Edge 工作页（server 启动时 `_launch_worker()`，`?worker=1`，独立 profile `.worker_profile`，`--disable-gpu --disable-gpu-compositing --disable-accelerated-2d-canvas --js-flags=--max-old-space-size=256 --renderer-process-limit=1`）
               └─ `nativeTick`：POST /api/ocr?icons=1&scout=1&noitems=1&native=1&after=<seq>
                     server 直接用 `_native["jpeg"]` 跑 OCR（不传图/不回图，只回 JSON）
                     ├─ 自己画面：pc_layout.read → 阶段/等级/金币/商店/羁绊栏（只读文字）
                     └─ 看对手：pc_layout.read_scout → 羁绊栏 + 右侧玩家名 + 正在看第几行（scout）
               └─ web/app.js parseOcr / applyParsed（工作页跳过 DOM 写）
               └─ web/tracker.js onFrame：
                     · 记我方羁绊 T.mineTraits（只在 fast 自己画面、人数都读全时）
                     · 记对手羁绊 T.traits（你按 1~8 手动看对手时，自动把该玩家的羁绊记下/覆盖为最新）
                     · 来牌 T.shopSeen + S.shopNow；玩家行 T.playerRows；阵亡 T.dead
                     · 清台：连续 20s 没有对局信号才 endGameClear
               └─ trackerSendOverlay → buildTrackerHud → POST /api/overlay
                     └─ overlay.py（40 个分层窗口，点击穿透）：HUD
               └─ 每 0.9s POST /api/state（{stage,level,gold,scene,mineTraits,traits,players,dead,shopNow,seen}）
用户网页（被动展示）
  └─ GET /api/state（0.9s）→ tracker.applyState → 画常用阵容推荐 / 右侧玩家
  └─ 勾选常用阵容 → POST /api/favcomps；工作页每 2.5s 拉取 /api/favcomps
  └─ 仅当本页不是 `?passive=1` 且服务端工作页没起来（/api/worker alive=false）→ 本页才自己 startNativeLive() 顶上（兜底）；`?passive=1` 永远只读展示
  └─ `启动-副屏.bat` / `launch_secondary.ps1` 默认只确保服务已启动（最小化），启动后自动在默认浏览器打开只读展示页（`?passive=1`）窗口
```

## 推荐算法（web/tracker-core.js `recommendComps`）

只在用户预选的阵容里排序：
`score = 0.5×羁绊契合 + 0.3×当前商店来牌 + 0.2×本局刷到过`
- 羁绊契合 = 我当前羁绊人数中落在该阵容羁绊上的占比
- 当前来牌 = 商店 5 格中属于该阵容的棋子，权重 主C 2 / 副C 1.4 / 核心 1.5 / 其他 1，归一化
- 本局刷到过 = 该阵容棋子里本局出现在过商店的比例
右侧玩家「确认阵容」= `estimateComp` 覆盖率 `share ≥ 0.8` 时只显示阵容名。

## 主要接口（server.py）

- `GET /api/nativeframe?after=seq` 最新抓帧 JPEG（seq 为毫秒时间戳，跨重启单调）
- `POST /api/ocr?native=1&after=seq&...` 服务端直通 OCR（工作页用）；不带 `native=1` 仍支持上传图片
- `POST /api/overlay` 给 HUD 小窗发消息（Feeder → overlay.py）
- （已去掉「侦测」按键注入与自动侦测；对手羁绊只在你手动按 1~8 查看时记录）
- `POST/GET /api/favcomps` 常用阵容同步；`POST/GET /api/state` 工作页状态同步；`GET /api/worker` 工作页存活
- `GET /api/status`、`POST /api/update`、`GET/POST /data/*` 等

## 关键常量（overlay.py，1600×900 坐标）

- 左上 `PANEL["tl"] = (8, 8, 428, 154)`；HUD 涂黑区 `hud_regions()`：(0,0,446,155) / (1160,142,1412,585) / (1452,640,1594,694)
- 右侧玩家标签右边缘 1406（游戏玩家名从约 1415 起，不能盖）

## 性能相关

- 抓帧按需：最近 1 秒内有 `/api/nativeframe` 或 `/api/ocr?native=1` 请求才抓；主循环 0.25 秒一轮，抓帧最小间隔 0.45 秒（最快约 2 次/秒），窗口枚举 2 秒一次；游戏不在前台不抓
- 工作页 native 直通（不传图、不画 canvas、不重编码）；每帧处理完歇 600ms（约 1.5 次/秒），空闲（nativeIdle）时 250ms 轮询（原 90ms 太密，造成大量 TIME_WAIT）
- 工作页定时回收（TTL）：`_worker_guard` 每 `_GUARD_EVERY = 5` 秒轻量检查一次（只 poll + 比较时间）；工作页自 `_jcc_worker["born"]` 起存活超过 `WORKER_TTL = 360` 秒就 `_stop_worker("ttl")`：`taskkill /PID <主进程> /T /F` 杀整棵进程树，再用 PowerShell/WMI 按命令行只清理带 `.worker_profile` 的 msedge 兜底（不碰用户自己的 Edge），返回后同一轮 `_worker_guard_tick` 立即 `_launch_worker()` 换新。TTL 主动回收不调用 `_note_worker_exit`，不计异常退出、不触发退避
- 异常退避：`_worker_guard_tick` 发现工作页自己退出（`poll() is not None`）或闸门 `_stop_worker("gate")` 时记一次退出；`EXIT_WINDOW = 180` 秒内 ≥ `EXIT_LIMIT = 3` 次则 `next_try = now + _BACKOFF(300 秒)`，退避期内各轮直接返回；窗口滑过后恢复拉起
- 系统提交内存闸门：`_native_loop` 约每 5 秒用 `GlobalMemoryStatusEx` 读 `ullAvailPageFile`；剩余可提交 < `LOW_COMMIT = 1.5GB` 时暂停抓帧、清空 `_native["jpeg"]` 并 `_stop_worker("gate")` 无头工作页（计入异常退出，日志记一行）；回升 ≥ `RESUME_COMMIT = 2.5GB` 后才恢复抓帧，并在同一次 `_gate_check` 里立即调用 `_worker_guard_tick()` 重拉工作页（不等下一轮；退避中仍按 `next_try` 等待，迟滞避免抖动）
- 无头 Edge 额外加 `--disable-gpu-compositing --disable-accelerated-2d-canvas` 压低 GPU/共享内存增长；刻意没加 `--disable-software-rasterizer`（关软件光栅可能导致无头页无法绘制/加载）
- OCR 线程：`ocr_engine.WIN_THREADS = 2`（cv2 线程数同步限制为 2）
- `units`（棋子星级/装备/外观 ONNX）已关闭；tracker 模式跳过 inferBoard/fillBoard/readUnits/trackFrame
- 工作页跳过 DOM 写 / drawPreview；recordDebug 仅调试面板打开时记录；localStorage 写入节流
- `_game_hwnd` 有 pid→exe 缓存；scout 整屏 OCR 兜底已关

## 已知限制

- 依赖游戏窗口在前台才抓帧；游戏在后台/切走时 HUD 收起（设计如此）
- 只读文字 OCR，偶尔会读错字（如个别羁绊/玩家名）；对手羁绊靠你手动看对手时记录（看约 1 秒）
- 工作页为无头 Edge，内存占用不小：私有提交仅 ~270MB，但共享/驱动类非私有内存约 13 分钟能涨到 2.5~3GB（每 6 分钟 TTL 主动换新来规避，增长是否被新 GPU flags 压低未做长时间验证）；「同羁绊」只统计已侦察到的对手
