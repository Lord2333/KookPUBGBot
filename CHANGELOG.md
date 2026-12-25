# Changelog

本项目的所有显著变更都将记录在此文件中。

本文件格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，并且本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

> 说明：本次增量改造**保持 `package.json` 版本号为 `1.0.3` 不变**（不触发 `UpdateChecker` 误报），仅数据库内部 `SCHEMA_VERSION` 由 `2` 升至 `3`（单事务幂等增量扩列与建表，无损零丢数且不触发 `VACUUM INTO`）。

### Added

- **服务端数据保存期限配置与定时清理（仅宿主机 `.env` 独占控制）**：
  - 新增 4 项宿主机独占环境变量（Zod `.strict()` 严禁进入 `data/channels.json`、`channels` 表、私信向导或任何 `!pubg` 指令）：`MATCH_CACHE_RETENTION_DAYS`（`1..30`，默认 `1`）、`PROCESSED_MATCH_RETENTION_DAYS`（硬下限 `15..365`，默认 `15`，覆盖 PUBG 14 天历史窗口防重拉循环）、`DAILY_STATS_RETENTION_MONTHS`（`1..36`，默认 `1`，保留当月与上个完整游戏月）、`DATA_CLEANUP_HOUR`（`0..23`，默认 `4`）；
  - 新增 `match_report_cache` 轻量 JSON 缓存表与 `MatchReportCacheStore`（全局上限 500 条、仅缓存非遥测降级报告、损坏 JSON 静默删脏行自愈），封装于 `MatchProcessor` 内实现 1 天内 `!pubg last` 秒回（0 次 Match API / Telemetry / LLM 调用），并对内存 `PubgReadCache` TTL 施加 `MATCH_CACHE_RETENTION_DAYS` 上限钳位；
  - 新增全局单例 `DataRetentionService`（延迟 60s 非阻塞首跑 + 每日 `DATA_CLEANUP_HOUR:00` 调度 + `lastCleanupLocalDate` 防 DST 双跑；统一使用 `rowid IN (... LIMIT 1000)` 分批短事务删除兼容 Node 22 `node:sqlite`，保护 `processing`/`retry_pending` 行；按各频道 `06:00` 游戏月与「月报安全锁」清理 `daily_match_stats` 及孤儿 `daily_summary_last_match_ms:*` 水位线；`monthly_summary_sent:*` 保留 24 个月；新建空库在 `WAL` 前预置 `PRAGMA auto_vacuum = INCREMENTAL` 并平滑执行 `incremental_vacuum(200)`，既有 `NONE` 库绝不执行全库阻塞 `VACUUM`）。
- **每月初「月度战报」高清长图（风格 A · 战术指挥室）**：
  - SQLite `SCHEMA_VERSION` 升至 `3`：`daily_match_stats` 幂等扩充 21 列（Match API 6 列、非枪械 Telemetry 8 列、物资与站位 Telemetry 6 列、结构化 ≤ 512B 裁剪的 `non_gun_breakdown_json` 1 列），`channels` 新增 `monthly_summary_enabled`（默认 `1`）；
  - PUBG 遥测与词典零破坏扩展：新增双参 `classifyVehicleDamageSubtype`（拆解 `impact`/`explosion`）、`M79` 纳入投掷物保证 `smoke_pickups <= throwable_pickups`、合并监听 4 类拾取事件（含空投/舔包/载具后备箱）、`crossbow` 并入冷兵器细项芯片；
  - 新增 `aggregateMonthlyRecords` 纯聚合器（动态 4/5/6 周 `28/35/42` 格自然月日历含当月未来日 `.is-future`、`matchId:rosterId` 去重、3 战况雷达卡及空态兜底、25% 门槛 MVP、载具撞杀逐局 `Math.max(vehicleImpactKills, roadKills)` 后求和）；
  - 新增三维度深度分析双引擎（`Noop`/`RuleBased`/`LlmMonthlySummaryReviewProvider`，严格锚定真实指标并兼容 `adviceMode=off`、熔断回退、昵称防注入、禁词局部回退与 8 人详评上限）；
  - 新增 100% 离线、无 `xmlns` 内联 SVG 模板 `src/render/monthly-card-html.ts` 及 `PlaywrightCardRenderer.renderMonthlySummary`（`960px @ 2x DPR`），`scripts/preview-card.ts` 新增 `--monthly`、`--monthly --llm` 并纳入 `--all`；
  - 新增 `MonthlySummaryService` 与 `ChannelRuntime` 非阻塞错峰调度（`0..120s` 抖动 + 每 15 分钟检查，每月 1 日 `MONTHLY_SUMMARY_HOUR:00` 推送、1–3 日停机补发、0 局记 `skipped_empty`、按月隔离重试上限 3 次；`stop()` 清除定时器并等待在途月报完成杜绝热重载并发双发）；
  - 新增 `MONTHLY_SUMMARY_ENABLED`（默认 `true`）、`MONTHLY_SUMMARY_HOUR`（仅宿主机 `.env`，默认 `10`），支持 `data/channels.json` 与私信 `!pubg config` 切换频道级 `monthlySummaryEnabled`；
  - Mode B 群频道指令扩展至 14 条，新增 `!pubg month [YYYY-MM]`（全员可用，支持上月/保留历史月/当月实时进度，走 `high` 队列且不污染 `monthly_summary_sent`），同步更新 `!pubg help` 与 `!pubg status`（展示月度战报开关与上月推送状态，绝不暴露数据保留期配置）。

## [1.0.3] - 2026-12-24

### Added

- **多频道全链路隔离架构（单容器 / 单 KOOK Bot）**：
  - 支持同时服务多个服务器与文字频道，按确定性优先级 `data/channels.json`（`file`）> 旧 `.env` 兼容层（`legacy_env`）> SQLite 动态频道（`dynamic`）合并；每频道独立维护监控玩家名单、KOOK 1:1 绑定、轮询计划表、`!pubg start` 活跃加速、对局过滤、「今日战况」日汇总、管理员名单、暂停态与独立 LLM 中转站/风格配置；
  - 支持零改动旧单频道 `.env` 升级（纯 `push_only` 且无 `channels.json` / `SUPER_ADMIN_KOOK_IDS` 时保持零 WebSocket 连接）；支持零频道待命冷启动等待私信开通首个频道；
  - 支持 `SIGHUP` 与超管私信 `!pubg admin reload` 原子校验热重载 `data/channels.json`（提供 `data/channels.example.json`，支持 `defaults` 继承与 `env:VAR` 密钥占位；校验失败保留旧配置不中断服务）。
- **SQLite v1 → v2 无损自动迁移与静态加密**：
  - 启动检测 v1 数据库时自动通过 `VACUUM INTO` 生成 `0600` 权限事务一致冷备（`${dbPath}.bak.v1.<ts>`），随后单事务无损迁入 7 张按 `channel_id` 隔离的新表（`channels`、`channel_players`、`processed_matches`、`daily_match_stats`、`channel_meta`、`invite_codes`、`bot_meta`）；
  - 新增 `SecretBox`（基于 Node 22 原生 `crypto` **AES-256-GCM** + AAD 绑定 `channelId:fieldName`），加密存储动态频道自定义 PUBG/LLM Key（`CONFIG_MASTER_KEY`，支持 64 位 Hex 或标准 44 位 Base64，缺失或错误且库内含密文时启动 fail-fast）。
- **KOOK 纯私信自助开通向导（双入口）与邀请码准入**：
  - 新增 `!pubg setup` 权限位校验主入口（校验服主 / `bit 0` / `bit 1` / `bit 5` 及频道权限覆写，通过后设为默认管理员并私信发起向导）与 `self_joined_guild` 入服私信服主欢迎卡辅入口；
  - 支持 4/5 步私信向导（可选邀请码、`verifyApiKey` 实时探活、平台与批量导入玩家、智能计划表/自定义间隔、LLM 规则/默认/自定义 SSRF 防护探活），支持 `is_target_blocked` 临时消息引导、15 分钟并发互斥锁及重放保护；
  - 新增 `!pubg config [channelId]`（分权管理常规配置与高危操作：协同管理员、停用保留数据、二次确认删除并级联清理 4 表）与超管私信 `!pubg admin invite|channels|reload`；
  - 内置可选邀请码机制（`INVITE_CODE_REQUIRED`，默认 `false`），超管可创建/查看/吊销并原子扣减次数。
- **PUBG Key 分桶限流池、跨频道只读缓存与 957 MiB VPS 资源护栏**：
  - 新增 `PubgKeyPool`（严格按 `sha256(apiKey)` 指纹分桶共享双车道限流器：`interactive` 高优插队优先于 `background` 轮询；共享 `ProxyAgent` 引用计数回收；响应头 `X-RateLimit-Limit`/`Reset` 双向同步与 401/403 单频道 15m/30m/60m 指数冷却隔离）；
  - 新增跨频道 `PubgReadCache`（L1 Match 详情 60 局/20m、L2 Telemetry 精简结果 80 条/15m、Single-Flight 去重且绝不缓存降级结果）；
  - 新增全局 `TelemetrySemaphore`（`TELEMETRY_CONCURRENCY`，957 MiB VPS 默认 `1`）、`PlaywrightCardRenderer` 两级优先级 + 频道 Round-Robin + 渲染硬超时定向强杀（`RENDER_TIMEOUT_MS=20000`）+ 队列上限（`RENDER_MAX_QUEUE_SIZE=50`）+ 按次自动回收（`BROWSER_MAX_RENDERS_BEFORE_RECYCLE=50`）及统一活跃频道上限（`MAX_ACTIVE_CHANNELS=8`）。
- **全链路安全加固（SSRF / 防误粘 Key / 日志脱敏 / 熔断器）**：
  - 新增 `ssrf-guard`（拦截全部非公网 IPv4/IPv6 与 IPv4-mapped IPv6，基于 `undici` `Agent` 连接级 `safeLookup` 防御 DNS Rebinding 并强制 `redirect: 'error'`）；`LLM_ALLOW_PRIVATE_URL` 分层默认（旧 `.env` 默认 `true`、`channels.json` 默认 `false`、动态私信频道硬编码 `false`）；
  - 新增公屏误粘 Key 前置拦截撤回（含私信向导等待输入态裸发 JWT/`sk-` 防护）与 `temp_target_id` 警告、私信提交 Key 探活通过后提醒用户手动删除原消息；
  - 新增每频道 `LlmCircuitBreaker`（连续 3 次失败或 401/403 立即开路 10 分钟并回退规则引擎）、昵称防提示词注入清洗及扩展禁词表（新增 `锁头|科技|雷达|宏`）；
  - `pino` 配置顶层与嵌套全量敏感字段 `redact` 及错误文本令牌脱敏。
- **OpenAI 兼容 V1 大模型中转站接入（`ADVICE_MODE=llm`）**：
  - 新增零重型依赖的 `OpenAiCompatLlmClient`（基于 Node 22 原生 `fetch` 与 `undici` `ProxyAgent`），支持 OneAPI / New API 等标准 `/v1/chat/completions` 接口及多种 `LLM_BASE_URL` 形态自动规范化、JSON 模式不兼容时自动单次降级重试、短暂错误退避重试与严格密钥脱敏；
  - 打通单局战报复盘（`LlmAdviceProvider`）与「今日战况」日汇总复盘（`LlmDailySummaryReviewProvider`）双链路，支持漏返单人补齐与异常/超时全量平滑回退至内置规则引擎，绝不阻塞战报发送；
  - 新增 `LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`、`LLM_SCOPE`、`LLM_STYLE`、`LLM_EXTRA_PROMPT`、`LLM_TIMEOUT_MS`、`LLM_MAX_RETRIES`、`LLM_HTTP_PROXY` 环境变量校验与 `.env.example` 配置模板（`ADVICE_MODE=rules`/`off` 保持 100% 向后兼容；`LLM_HTTP_PROXY` 不继承 `PUBG_HTTP_PROXY`/`HTTPS_PROXY`）。
- **频道热切换指令 `!pubg ai`（别名 `!pubg llm`）**：
  - 基于按频道隔离的 `channel_meta`（`LlmSettingsStore`），支持免重启实时热切换 AI **点评范围**（`both`/`match`/`daily`，支持中文别名与简写）与 **点评风格**（`tactical`/`balanced`/`roast`，支持中文别名与简写）以及 `reset` 恢复默认，并持久化跨重启生效；动态频道 `!pubg ai` 自动引导至私信 `!pubg config <channelId>`。
- **卡片预览 `--llm` 实测选项**：`scripts/preview-card.ts` 支持可选 `--llm` 参数从环境变量读取中转站配置并渲染真实 AI 点评预览图；默认 / `--daily` / `--all` 仍保持 100% 离线渲染。

### Changed

- Mode B 频道 `!pubg` 指令扩展至 13 条（新增 `!pubg ai` / 别名 `!pubg llm`）及入驻入口 `!pubg setup`；`!pubg add`/`bind`/`last` 显式透传 `priority: 'interactive'`；`!pubg status` 展示频道来源、脱敏 PUBG Key 指纹与 LLM 熔断态；回复自动区分 `temp_target_id`（免配额）与 `reply_msg_id`（节省配额）。
- 系统上线摘要与 GitHub 版本更新通知统一收口至 `SYSTEM_NOTIFY_CHANNEL_ID`（旧单频道自动回退 `KOOK_CHANNEL_ID`；多频道未配置时仅记日志，不再群发轰炸业务频道）。
- 单频道 Mode A 启动同步遇瞬时 PUBG API 异常改为单频道隔离并挂载退避补同步（`needsDeclarativeSync`），不再拖垮其他频道或中止整进程。
- 新增 15 项全局环境变量（`CHANNELS_FILE_PATH`、`CONFIG_MASTER_KEY`、`SUPER_ADMIN_KOOK_IDS`、`SELF_SERVE_ONBOARDING_ENABLED`、`INVITE_CODE_REQUIRED`、`LLM_ALLOW_PRIVATE_URL`、`DYNAMIC_ALLOW_DEFAULT_PUBG_KEY`、`DYNAMIC_ALLOW_DEFAULT_LLM`、`MAX_ACTIVE_CHANNELS`、`MIN_POLL_INTERVAL_SEC`、`TELEMETRY_CONCURRENCY`、`RENDER_TIMEOUT_MS`、`RENDER_MAX_QUEUE_SIZE`、`BROWSER_MAX_RENDERS_BEFORE_RECYCLE`、`SYSTEM_NOTIFY_CHANNEL_ID`），将 `KOOK_CHANNEL_ID` 与 `PUBG_API_KEY` 调整为可选。
- `package.json` 版本号更新至 `1.0.3`。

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
- **启动上线提示**：机器人完成启动后自动向目标 KOOK 频道发送 KMarkdown 富文本上线通知（展示版本号、运行模式、默认平台、监控人数、当前检测策略、激战模式开关及上线时间；支持通过 `STARTUP_NOTIFY_ENABLED=false` 关闭，发送异常不影响启动）。
- **PUBG API 连通性与延迟探测**：在 `PubgClient` 中新增轻量级 `checkApiStatus()` 方法，直连或经 `PUBG_HTTP_PROXY` 探测 `GET /status` 接口（不消耗 `/players` 限流配额），实时返回连通状态与毫秒延迟。
- **AI 一键协助部署提示词**：在 `README.md` 中新增面向 AI 助手的一站式部署提示词，支持直接从 GitHub（`Lord2333/KookPUBGBot`）克隆仓库，引导完成环境检查、配置收集、生成配置文件并通过 Docker Compose 启动。

### Changed

- **`!pubg status` 升级为 KMarkdown 富文本状态面板**：新增当前版本号、本次开机运行时长、服务器至 PUBG API 连通性与延迟（含直连/代理标识）以及当前检测频率/活跃加速倒计时展示，并保留全部原有运行状态指标。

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
- **定向网络代理与自托管部署支持**：支持通过 `PUBG_HTTP_PROXY`（或备选 `HTTPS_PROXY`）仅对 PUBG API 与 Telemetry 流量走代理，保持 KOOK 接口直连；提供内置 `Noto Sans CJK` 中文字体与非 root 运行的 `Dockerfile`、带 `init: true` 与数据卷持久化的 `docker-compose.yml`、配置模板（`.env.example`、`data/players.example.json`）、项目文档（`README.md`）、MIT 开源协议（`LICENSE`）以及基于 TypeScript 与 Vitest 的自动化测试套件。

[Unreleased]: https://github.com/Lord2333/KookPUBGBot/compare/v1.0.3...HEAD
[1.0.3]: https://github.com/Lord2333/KookPUBGBot/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/Lord2333/KookPUBGBot/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/Lord2333/KookPUBGBot/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/Lord2333/KookPUBGBot/releases/tag/v1.0.0
