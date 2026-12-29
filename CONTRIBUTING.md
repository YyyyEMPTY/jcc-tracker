# 贡献指南

## 项目边界

- 这是**金铲铲记阵容**：只记羁绊、不看棋子；预选常用阵容 → 按 当前羁绊 + 来牌 推荐；游戏内 HUD。
- 不做棋子识别/牌池计数/胜率；不读游戏内存、不抓包、不自动点击或代替操作。
- 不要提交任何真实对局画面、玩家名、API Key、`train/.runtime`、`.worker_profile`、`var/`、日志。

## 开发

- Node 单测：`npm test`（tests/tracker-core.test.mjs、tests/board.test.mjs）
- 改 web/*.js 后：需要 F5 网页；工作页由服务重启时重开（或等它自然重载）
- 改 server.py / overlay.py 后：重启 `python server.py`
- 提交前：`git status` 别把 `.worker_profile/`、`jccdata/evidence.json` 之类运行时文件带进去; 敏感信息不要提交。

## 许可

提交 PR/代码即表示同意以本项目的**非商业使用许可**（见 LICENSE，仅限本项目原创部分，禁止商业用途）发布。上游底座（来自 Liuwei103/jcc-helper-collect）与第三方数据/素材的版权归各自权利人，详见 NOTICE.md。
