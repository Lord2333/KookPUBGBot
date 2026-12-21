# Changelog

本项目的所有显著变更都将记录在此文件中。

本文件格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，并且本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Added

- **OpenAI 兼容 V1 大模型中转站接入（`ADVICE_MODE=llm`）**：
  - 新增零重型依赖的 `OpenAiCompatLlmClient`（基于 Node 22 原生 `fetch` 与 `undici` `ProxyAgent`），支持 OneAPI / New API 等标准 `/v1/chat/completions` 接口及多种 `LLM_BASE_URL` 形态自动规范化、JSON 模式不兼容时自动单次降级重试、短暂错误退避重试与严格密钥脱敏；
  - 打通单局战报复盘（`LlmAdviceProvider`）与「今日战况」日汇总复盘（`LlmDailySummaryReviewProvider`）双链路，支持漏返单人补齐与异常/超时全量平滑回退至内置规则引擎，绝不阻塞战报发送；
  - 新增 `LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`、`LLM_SCOPE`、`LLM_STYLE`、`LLM_EXTRA_PROMPT`、`LLM_TIMEOUT_MS`、`LLM_MAX_RETRIES`、`LLM_HTTP_PROXY` 环境变量校验与 `.env.example` 配置模板（`ADVICE_MODE=rules`/`off` 保持 100% 向后兼容；`LLM_HTTP_PROXY` 不继承 `PUBG_HTTP_PROXY`/`HTTPS_PROXY`）。
- **频道热切换指令 `!pubg ai`（别名 `!pubg llm`）**：
  - 基于 SQLite 现有 `bot_meta` 表实现 `LlmSettingsStore`（零 DDL 变更），支持免重启实时热切换 AI **点评范围**（`both`/`match`/`daily`，支持中文别名与简写）与 **点评风格**（`tactical`/`balanced`/`roast`，支持中文别名与简写）以及 `reset` 恢复 `.env` 默认值，并持久化跨重启生效；
  - 变更操作遵循 `ADMIN_KOOK_IDS` 权限控制（留空全员可用，填写后仅限管理员），`!pubg ai` / `!pubg status` / 启动日志仅展示非敏感字段（模型、范围、风格、主机名），绝不泄露密钥。
- **卡片预览 `--llm` 实测选项**：`scripts/preview-card.ts` 支持可选 `--llm` 参数从环境变量读取中转站配置并渲染真实 AI 点评预览图；默认 / `--daily` / `--all` 仍保持 100% 离线渲染。

### Changed

- Mode B 频道 `!pubg` 指令扩展至 13 条（新增 `!pubg ai` / 别名 `!pubg llm`），`!pubg help` 与 `!pubg status` 同步更新（启用 LLM 时展示模型、生效范围与风格）。

## [1.0.2] - 2026-12-13

### Added

- **分时段动态 cron 轮询计划表与完局/手动加速**：
  - 新增零依赖、支持时区与跨午夜解析的 5 位 cron 计划表引擎（`POLL_SCHEDULE` 环境变量或 `POLL_SCHEDULE_FILE_PATH` 文件，提供 `data/poll-schedule.example.json` 示例），支持 `"cron表达式": "检测间隔"`（纯数字默认为分钟，亦支持 `s`/`m`/`h` 后缀），每段规则持续至下一段规则生效并在时段边界准点切换；
  - 任意慢速时段检测到新完成的对局后，自动进入高频检测模式（按 `POLL_INTERVAL_SEC`，默认 2 分钟）；若连续 `POLL_ACTIVE_IDLE_MINUTES`（默认 26 分钟，覆盖完整约 24 分钟单局）无新对局进行，自动回落至当前时间段的计划频率。
- **「今日战况」停局自动汇总图与大模型预留接口**：
  - 每次成功推送战报时自动将监控成员的淘汰/助攻/阵亡、伤害、医疗/能量消耗、遥测回血量（`LogHeal`）、投掷物拾取/使用量（去重 `LogItemPickup`）及投掷物伤害/淘汰持久化至 SQLite `daily_match_stats` 表（按本地时区凌晨 06:00 作为游戏日分界，确保跨零点夜场归属同一天）；
  - 当检测到连续 `POLL_ACTIVE_IDLE_MINUTES`（默认 26 分钟）未开启/结束新对局时，自动聚合当日从首局至末局全员数据（**KDA、总伤害、总治疗、道具拾取量、道具伤害**等）及战局轨迹，生成每位成员的数据与行为简评（内置离线规则引擎 `RuleBasedDailySummaryProvider`，同时预留标准 `DailySummaryReviewProvider` / `ReservedLlmDailySummaryProvider` 接口供后续接入大模型深度复盘，当前不发起外部 LLM 请求），渲染 `960px @ 2x DPR` 离线中文长图推送至频道（支持 `DAILY_SUMMARY_ENABLED` 开关与幂等水位线防重复发送）；
  - Mode B 频道新增 `!pubg today` 指令（全员可用，随时手动生成并推送当日「今日战况」），本地预览脚本新增 `npm run preview:card -- --daily`。
- **手动触发高频监听指令 `!pubg start`**：开打前可在频道内手动发送 `!pubg start`，立即中断当前慢速等待并切换至 2 分钟高频检测（重复发送可刷新 26 分钟活跃窗口，全员可用）。
- **启动上线提示**：机器人完成启动后自动向目标 KOOK 频道发送 Markdown 富文本上线通知（展示版本号、运行模式、默认平台、监控人数、当前检测策略、激战模式开关及上线时间；支持通过 `STARTUP_NOTIFY_ENABLED=false` 关闭，发送异常不影响启动）。
- **PUBG API 连通性与延迟探测**：在 `PubgClient` 中新增轻量级 `checkApiStatus()` 方法，直连或经 `PUBG_HTTP_PROXY` 探测 `GET /status` 接口（不消耗 `/players` 限流配额），实时返回连通状态与毫秒延迟。

### Changed

- **`!pubg status` 升级为 Markdown 富文本状态面板**：新增本次开机运行时长、服务器至 PUBG API 连通性与延迟（含直连/代理标识）以及当前检测频率/活跃加速倒计时展示，并保留全部原有运行状态指标。

### Fixed

- **战绩图顶部三级头鸡背景图色差与接缝修复**：将三套内置 WebP 顶部插画（吃鸡 / 惜败第二 / 落地成盒）重制为带平滑透明通道（RGBA）与去暗底泛光处理的无痕素材，并移除与 `contain` 尺寸错位的矩形遮罩，彻底消除背景图边缘的色差与竖线接缝。

## [1.0.1] - 2026-12-12

### Added

- **战绩卡片顶部三级头鸡氛围背景与特效**：内置三套完全离线嵌入（WebP Data URI + 内联 SVG 特效，零外部网络请求）的战绩卡片顶部横幅主题：
  - **吃鸡（`#1`）**：金光庆祝特效与戴三级头的霸气公鸡横幅；
  - **惜败第二（`#2`）**：冷灰微光遗憾氛围与仰天叹息三级头鸡横幅；
  - **落地成盒（速死）**：忧郁雨滴特效与抱枪哭泣三级头鸡横幅（常规大局全员监控好友存活 `<= 300s`、小局 `<= 150s` 触发）。
- **GitHub 版本自动更新检测**：新增 `UpdateChecker` 模块，定时拉取目标 GitHub 仓库（默认 `Lord2333/KookPUBGBot`、`main` 分支）的 `package.json` 版本号并与本地对比；检测到更高版本时在 KOOK 频道推送更新提示并附上最新版 Release 链接，通过 SQLite `last_notified_version` 去重避免重复刷屏；新增 `UPDATE_CHECK_ENABLED`、`UPDATE_CHECK_REPO`、`UPDATE_CHECK_BRANCH`、`UPDATE_CHECK_INTERVAL_HOURS` 环境变量。
- **街机「激战模式」（IBR）专属支持**：新增独立配置项 `INCLUDE_IBR`（默认 `true`），无需开启 `INCLUDE_ARCADE` 即可自动识别并播报 `ibr` / `ibr-fpp` / `intense` / `intense-fpp` 对局，同时继续拦截团队淘汰赛（TDM）、训练场与自定义房间。

### Changed

- **激战模式文案与小局视觉适配**：模式标签优化为简洁的 `激战模式 · TPP` / `激战模式 · FPP`（省略 `matchType=event` 时的冗余「活动」前缀）；对总队数 `<= 10` 的小局（如 5 队激战模式）不再将 `#3–#5` 误标为「前十突围」，并将「落地成盒」判定阈值自适应缩短为 150 秒。
- **连续速开多局按时间先后推送**：`MatchPoller` 改为逆序遍历 PUBG `/players` 返回的 `matchIds`，确保同一轮询间隔内连续结束的多场快节奏对局按先旧后新的时间顺序依次出图。

### Fixed

- **实战遥测词典与召回状态修复**：补充现代 PUBG 遥测中的燃烧瓶火焰实体、汽油桶、`TslGameMode*BattleRoyale` 蓝圈、RPD、连发十字弩（`WeapRevo7_C`）、投掷镐与召回空投映射；兼容 `killerDamageInfo` 为 `None`/`Damage_None` 时回退至 `finishDamageInfo`，并在蓝色晶片召回恢复存活状态时同步更新小队存活定位。

## [1.0.0] - 2026-12-12

### Added

- **自动战绩追踪与多平台支持**：定时轮询 PUBG Official API（支持 `steam`、`kakao`、`xbox`、`psn` 平台及按玩家独立配置平台），自动执行 10 人/批分批查询与 10 次/分钟限流控制，复用 SQLite 缓存的 `account_id` 避免重复名称查询；支持按对局结束时效（`MAX_MATCH_AGE_MINUTES`）与对局模式过滤（默认仅播报常规、排位、休闲与赛季大逃杀，可选开启街机 `INCLUDE_ARCADE` 与自定义房间 `INCLUDE_CUSTOM`）。
- **开黑去重与防刷屏基线机制**：基于 Node.js 22 内置 `node:sqlite` 持久化存储监控名单、运行状态与对局记录，按 `(match_id, roster_id)` 原子去重，多名好友同局开黑仅推送一张战绩图；新玩家首次录入自动基线化近期历史对局以防刷屏，重启时自动恢复未完成的处理任务。
- **双运行模式（纯推送 / 频道交互）**：通过 `INTERACTION_MODE` 支持部署期切换：
  - **纯推送模式（`push_only`，默认）**：零 WebSocket 网关连接，仅通过 KOOK REST API 上传图片并发送至目标频道；以 `data/players.json`（优先）或 `SEED_PLAYERS` 作为声明式名单真源，启动时自动同步。
  - **频道交互模式（`interactive`）**：建立 KOOK WebSocket 长连接（含心跳保活、断线重连与 `sn` 顺序消息去重），首次启动导入初始名单后由 SQLite 接管；提供 10 条 `!pubg` 频道指令（`add`、`bind`、`unbind`、`remove`、`list`、`last`、`pause`、`resume`、`status`、`help`），支持 KOOK 账号与 PUBG ID 一对一绑定及基于 `ADMIN_KOOK_IDS` 的管理权限控制。
- **流式 Telemetry 遥测解析与趣味高光**：边解压边流式解析 gzip 遥测 JSON 数组（内置 80 MB 体积上限保护），遥测缺失或超限时优雅降级为基础战绩图；内置中文化地图、模式与武器词典，按需提炼 150m+ 超远狙杀、投掷/爆破物输出与淘汰、载具击杀、近战（含平底锅）击杀、十字弩击杀、友伤警告及离奇阵亡（自雷、蓝圈、摔落、轰炸区等）等 7 类趣味高光。
- **高清离线中文战绩长图渲染**：使用 Playwright Chromium 串行离线渲染 `960px @ 2x DPR` 深色战术 HUD 中文战绩长图，包含吃鸡、前十突围与常规战局三套名次视觉主题，展示对局概览、小队数据明细（伤害、击杀/助攻、击倒、救援、存活时长、MVP 与好友高亮标识）、趣味高光与个人复盘板块；支持浏览器空闲自动关闭（`BROWSER_IDLE_TIMEOUT_SEC`）及 `npm run preview:card` 本地预览脚本。
- **个人复盘建议引擎与可扩展 LLM 接口**：内置零外部成本的规则复盘引擎（`ADVICE_MODE=rules`），结合战斗统计与遥测信号生成个人风格标签与客观中文技战术建议；支持 `ADVICE_MODE=off` 关闭该板块，并预留标准 `AdviceProvider` 接口与 `ADVICE_MODE=llm` 占位回退机制（v1.0.0 不发起外部 LLM 请求，配置为 `llm` 时自动安全回退至规则引擎）。
- **定向网络代理与自托管部署支持**：支持通过 `PUBG_HTTP_PROXY`（或备选 `HTTPS_PROXY`）仅对 PUBG API 与 Telemetry 流量走代理，保持 KOOK 接口直连；提供内置 `Noto Sans CJK` 中文字体与非 root 运行的 `Dockerfile`、带 `init: true` 与数据卷持久化的 `docker-compose.yml`、配置模板（`.env.example`、`data/players.example.json`）、项目文档（`README.md`）以及基于 TypeScript 与 Vitest 的自动化测试套件。

[Unreleased]: https://github.com/Lord2333/KookPUBGBot/compare/v1.0.2...HEAD
[1.0.2]: https://github.com/Lord2333/KookPUBGBot/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/Lord2333/KookPUBGBot/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/Lord2333/KookPUBGBot/releases/tag/v1.0.0
