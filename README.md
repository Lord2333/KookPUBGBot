# KookPUBGBot

自托管、面向好友开黑频道与公开社区的 **多频道 KOOK PUBG 战绩图片播报机器人**（当前版本 `v1.1.0`）。

单容器、单 KOOK Bot 实例同时服务多个服务器与文字频道。每局 PUBG 对局结束后自动拉取结算数据与 Telemetry 遥测流，离线渲染高清深色战术 HUD 中文战绩长图（`960px @ 2x DPR`），并支持按车队分组的「今日战况」、自然月「月度战报」、全局绑定命令体系、共享 PUBG Key 池、KOOK 配额护栏、30 天自动休眠热唤醒，以及原生 `node:http` **Admin API v1** + 独立 Cloudflare Pages 管理面板 SPA。

---

## 核心特性（v1.1.0）

- **双部署模式（`private` / `public`）与平滑迁库**：
  - `private`（默认，零破坏兼容老部署）：沿用 `data/channels.json`（`file`）> 旧 `.env` 单频道（`legacy_env`）> SQLite 动态频道（`dynamic`）优先级与 `SIGHUP` 热重载；
  - `public`（公开数据库模式）：SQLite 为唯一真源（强制要求 `CONFIG_MASTER_KEY`），彻底忽略 `data/channels.json` 与旧 `.env` 单频道；提供 `npm run init` 交互向导与 `VACUUM INTO` `0600` 冷备一次性迁库并归档原文件为 `channels.json.migrated.<ts>`。
- **每日战报按「连续两局同玩车队组」输出与防重发**：基于 `RosterMatchUnit` 同会话并查集（间隔 `> 60m` 切会话、`>= 2` 名共享追踪队员连续相邻且间隔 `<= 120m`），避免单人桥接误合并；支持跨 `06:00` 游戏日双日补扫、`> 6h` 陈旧局跳过、`(gamingDate, groupKey)` 内存单飞锁；手动 `!pubg today` 写入 `daily_summary_pushes` 集合水位线杜绝重复烧 LLM Token，并支持 10 分钟图片 URL 复发缓存。
- **以「绑定游戏 ID ↔ KOOK ID」为核心的命令体系与频道规模联动**：新增全局 `user_bindings`（跨频道免重绑）并解耦 `auto_watch`；支持 `@用户` 交叉校验（过滤 Bot 自身与伪造 `(met)`）及 `displayName` 安全清洗；`!pubg setup` 支持 `small`（`<= 10` 人）与 `large`（`> 10` 人）频道规模联动日报默认开关与 `!pubg start` 临时活跃池。
- **共享 PUBG Key 池、KOOK 10k 配额三级熔断与三层准入**：
  - 三档优先级滑动窗口限流（`interactive > byok_or_boost > shared_background` + 按频道 Round-Robin 防饥饿），`SharedPubgKeyManager` 支持负载均衡分配、401/403 自动摘除热切换与一键暂停共享池；
  - `KookQuotaGuard` 按北京时间 `12:00`（UTC `04:00`）窗口统计 `billed` / `reply_msg_id` 折扣（`0.2`）/ `temp_target_id` 免配额，提供 `80% / 90% / 98%` 三级熔断、单频道 `daily_msg_cap` 与重型出图 15 秒冷却；
  - `GuildLifecycleService` 实现黑名单 / `join_policy`（`open` / `token_only` / `closed`）三层入服准入、双模式发码（`auto_dm_code` / `manual_group_guide` / `silent`）+ 5 道防刷护栏（DM 拒收严禁公屏发码，默认频道限 1 次无码 `!pubg claim` 提醒）、`self_exited_guild` 7 天宽限期擦除（重拉清除标记防误删）、`deleted_channel` 幂等停频道与每日对账。
- **30 天自动休眠热唤醒 & 香港 4C 8G 双盘优化**：
  - 启用中频道连续 7 天无活动自动 2 倍降频，连续 `idleHibernateDays`（默认 30 天）自动休眠释放名额与内存，群内任意 `!pubg` 指令毫秒级热唤醒；
  - `PlaywrightCardRenderer` 支持 `RENDER_CONCURRENCY`（`1..4`，香港 4C 8G 推荐 `2`）、冷启动共享 Promise 防孤儿进程、按 Browser 引用计数排空回收与 `highQueue` 按频道 Round-Robin；新增 10 分钟 `AssetUrlCache`（Single-Flight）；配置 `ARCHIVE_DIR` 后自动启用每日 `03:30` HDD `.sqlite.gz` 冷备（30 天 / 12 个月轮转）及 180 天审计日志 NDJSON.gz 归档。
- **原生 `node:http` Admin API v1 与宿主机独占热控 CLI（零新增重型依赖）**：通过 `./data/admin-api.json`（`0600` 原子写）、`scrypt` 密码与 16–24 位随机路径前缀实现隐身空 `404`；主进程 `2000ms` `fs.stat` 轮询为主 + `./data/bot.pid` `SIGHUP` 为辅（兼容 Docker `init: true`），支持免重启热启停、轮换前缀/密码、受控广播中止/撤回与全量脱敏审计；可对接独立 Cloudflare Pages SPA 管理面板。
- **既有能力完整保留**：AES-256-GCM 静态加密、SSRF 连接级拦截、`OpenAI` V1 兼容 LLM 复盘（含每频道熔断器与 `!pubg ai` 热切）、风格 A「月度战报」高清长图、宿主机独占 4 项数据保留期（`DataRetentionService`）以及 SQLite `SCHEMA_VERSION` `v0/v1/v2/v3 → v4` 链式无损迁移。

---

## 双部署模式与配置优先级

| 部署模式 (`DEPLOYMENT_PROFILE`) | 频道真源 | `SIGHUP` 行为 | 适用场景 |
|---|---|---|---|
| `private`（默认） | `data/channels.json`（`file`）> 旧 `.env`（`legacy_env`）> SQLite（`dynamic`） | **同时**重载 `channels.json` 与 `admin-api.json` | 个人/熟人小群自用，旧版 `.env` 零改动升级 |
| `public` | **SQLite 唯一真源**（忽略 `channels.json` 与旧 `.env` 单频道；残余文件打警告） | **仅**重载 `admin-api.json`（绝不读 `channels.json`） | 公开开放给外部社区服务器 + Admin API 管理面板 |

**`.env` vs `system_settings` 优先级**：
- **宿主机独占只读项**（4 项数据保留期 `MATCH_CACHE_RETENTION_DAYS` / `PROCESSED_MATCH_RETENTION_DAYS` / `DAILY_STATS_RETENTION_MONTHS` / `DATA_CLEANUP_HOUR`、`DEPLOYMENT_PROFILE`、`KOOK_BOT_TOKEN`、`CONFIG_MASTER_KEY` 及 `./data/admin-api.json`）：100% 仅读 `.env` / 宿主机 CLI，绝无 HTTP 写接口。
- **动态运营参数**（`invite_code_required`、`max_active_channels`、`maintenance_mode`、`join_policy`、`onboarding_invite_mode`、`auto_dm_invite`、`manual_guide_template`、`limits` 等）：`.env` 仅作 SQLite 尚无记录时的初值，经 Admin API `PATCH /system/settings` 落库后始终以 DB 为准。

---

## 快速部署（Docker Compose）

### 1. KOOK 开发者平台准备

1. 打开 [KOOK 开发者平台](https://developer.kookapp.cn/)，创建应用并启用 **机器人（Bot）**，复制 Token 到 `.env` 的 `KOOK_BOT_TOKEN`，并按需记录数字应用 ID（`KOOK_APP_ID`，供 Admin API 拼装 OAuth2 邀请链接）。
2. **连接模式**：公开模式、多频道/私信向导或 Mode B（`interactive`）务必设为 **WebSocket**；仅 `private` 模式纯旧版 `push_only` 可保持零 WebSocket。
3. 邀请 Bot 进入服务器，确保拥有：**查看频道**、**发送消息**、**上传文件**、**读取消息历史**，以及（可选，公屏误粘 Key 自动撤回）**管理消息**权限。
4. 复制你的 KOOK ID 填入 `SUPER_ADMIN_KOOK_IDS`。

### 2. 交互式初始化与平滑迁库（推荐）

```bash
cp .env.example .env
chmod 600 .env
# 确保 ./data 对容器 UID 1000 (node) 可写
chown -R 1000:1000 ./data

# 交互向导：选择 private/public、自动生成 CONFIG_MASTER_KEY、冷备迁移 channels.json、可选启用 Admin API
docker compose run --rm kook-pubg-bot node dist/cli.js init
# 或在本地 Node >= 22 环境执行：
# npm run build && npm run init
```

> 迁库流程会先对现有 `bot.sqlite` 执行 `VACUUM INTO` 冷备（`bot.sqlite.bak.pre-public.<ts>`，`0600`），再单事务加密迁入 `channels`（保留 `allow_private_llm_url` 与全部历史战绩表），并将原文件重命名为 `data/channels.json.migrated.<ts>` 避免双真源。

### 3. 启动与香港 4C 8G（40 GB SSD + 2 TB HDD）生产基线

`docker-compose.yml` 默认已对齐 4C 8G 推荐基线（`mem_limit: 6g`、`shm_size: "512m"`、`127.0.0.1:8787:8787`、`json-file` 日志轮转 `20m x 5`）。如需启用 2 TB HDD 冷盘归档，取消 `docker-compose.yml` 中 `/mnt/hdd/kook-pubg-archive:/app/archive` 注释（并 `chown 1000:1000`），同时在 `.env` 配置：

```env
DEPLOYMENT_PROFILE=public
KOOK_BOT_TOKEN=<token>
KOOK_APP_ID=<数字应用ID>
CONFIG_MASTER_KEY=<64位随机hex，务必离线备份>
SUPER_ADMIN_KOOK_IDS=<超管KOOK_ID>
SYSTEM_NOTIFY_CHANNEL_ID=<运维告警频道ID>
ARCHIVE_DIR=/app/archive

# 4C 8G 性能参数（957 MiB 低配 VPS 请调回 MAX_ACTIVE_CHANNELS=8, TELEMETRY_CONCURRENCY=1, RENDER_CONCURRENCY=1, RENDER_MAX_QUEUE_SIZE=50, BROWSER_IDLE_TIMEOUT_SEC=60, BROWSER_MAX_RENDERS_BEFORE_RECYCLE=50）
MAX_ACTIVE_CHANNELS=150
TELEMETRY_CONCURRENCY=3
RENDER_CONCURRENCY=2
RENDER_MAX_QUEUE_SIZE=120
BROWSER_IDLE_TIMEOUT_SEC=600
BROWSER_MAX_RENDERS_BEFORE_RECYCLE=150
```

启动服务：

```bash
docker compose up -d --build && docker image prune -f
docker compose logs -f
```

### 4. 原生 Admin API v1 热控 CLI（与 Cloudflare Pages SPA 面板对接）

Admin API 启停、监听地址、随机路径前缀、管理密码与 CORS 白名单**严禁通过 HTTP/SQLite 修改**，仅通过宿主机 CLI 管理并热生效（无需重启容器，不掉 KOOK WS）：

```bash
# 容器内启用（容器内监听 0.0.0.0:8787，由 docker-compose 锁定宿主机仅 127.0.0.1:8787 可达）
docker compose exec kook-pubg-bot node dist/cli.js admin-api enable --host 0.0.0.0 --port 8787 --cors https://your-admin.pages.dev

# 常用热控子命令（本地等价于 npm run admin-api -- <subcommand>）
docker compose exec kook-pubg-bot node dist/cli.js admin-api status           # 仅输出掩码前缀，绝不泄露明文
docker compose exec kook-pubg-bot node dist/cli.js admin-api rotate-prefix    # 旧前缀立即返回无特征空 404
docker compose exec kook-pubg-bot node dist/cli.js admin-api rotate-secret    # 旧密码立即返回 401
docker compose exec kook-pubg-bot node dist/cli.js admin-api set-cors https://your-admin.pages.dev
docker compose exec kook-pubg-bot node dist/cli.js admin-api set-bind 0.0.0.0 --port 8787
docker compose exec kook-pubg-bot node dist/cli.js admin-api disable          # 热关闭监听释放端口
```

> 若使用独立部署在 Cloudflare Pages 的管理面板 SPA 访问，请在宿主机配置 `cloudflared` 隧道将 `https://bot-admin.yourdomain.com` 指向 `http://127.0.0.1:8787`（**严禁**将 `docker-compose.yml` 改为 `0.0.0.0:8787:8787` 直接裸露公网），或通过 `ssh -L 8787:127.0.0.1:8787` 本地转发访问。

### 5. `SIGHUP` 热重载与零丢数回滚

```bash
# private 模式同时热重载 channels.json + admin-api.json；public 模式仅重载 admin-api.json
docker kill -s HUP kook-pubg-bot

# 回滚（停容器 → 还原冷备库并清 WAL/SHM → 按需还原 channels.json → 检出旧版本重建）
docker compose stop kook-pubg-bot
cp -p data/bot.sqlite.bak.v3.<timestamp> data/bot.sqlite
rm -f data/bot.sqlite-wal data/bot.sqlite-shm
# mv data/channels.json.migrated.<timestamp> data/channels.json
git checkout cedd6d2
docker compose up -d --build
```

---

## 使用 AI 协助部署

不想手动拉取代码和配置环境？直接打开你的 AI 助手（如 Claude Code、Cursor、Codex、Antigravity 等），复制下方提示词发给它，即可从拉取仓库到启动服务一站式完成部署：

```text
请帮我从 GitHub 拉取并部署 KookPUBGBot（仓库地址：https://github.com/Lord2333/KookPUBGBot.git）。请按以下步骤执行：

1. 先检查当前机器的运行环境（Git、Docker、Docker Compose 以及内存/Swap 与磁盘空间）；如有缺失或低内存（如 ≤ 1 GiB 无 Swap），先给出安装或 Swap 方案并征求我确认。
2. 询问我希望将项目部署到哪个目录（默认当前目录下的 `KookPUBGBot`），确认后从 GitHub 克隆代码（若目标目录已是该仓库，先确认是否拉取最新更新），并确认 `data/` 目录对容器 UID 1000 读写权限正常。
3. 阅读仓库中的 `.env.example`、`docker-compose.yml`、`Dockerfile`、`data/channels.example.json` 和 `data/players.example.json`，了解配置项与运行要求。
4. 依次向我收集部署所需信息（不要自行编造，也不要在日志或回复中明文回显我的密钥）：
   - 部署模式：`private`（个人/好友自用文件模式）还是 `public`（公开数据库模式 + Admin API 管理面板）
   - KOOK Bot Token、可选 `KOOK_APP_ID`、超级管理员 KOOK ID（`CONFIG_MASTER_KEY` 可由你用 `openssl rand -hex 32` 生成并提醒我备份），以及（`private` 模式下如配置初始频道）目标文字频道 ID 与 PUBG API Key
   - 初始监控的好友 PUBG ID（及可选中文备注名）
   - 是否接入 OpenAI 兼容 V1 大模型中转站进行战绩点评（`ADVICE_MODE=llm`，可选；默认 `rules` 零费用规则引擎）
   - 当前网络是否需要为 PUBG 配置代理（注意 Docker 容器访问宿主机代理的地址写法）与是否挂载冷盘归档 `ARCHIVE_DIR`
5. 根据我提供的信息，在项目目录生成 `.env`（设置 `chmod 600 .env`）以及所需配置文件（保留 `.example` 模板文件不变）。
6. 使用 Docker Compose 构建并启动服务，随后检查容器运行状态和启动日志，确认连接与初始化正常；如我需要管理面板，协助执行 `docker compose exec kook-pubg-bot node dist/cli.js admin-api enable --host 0.0.0.0 --port 8787 --cors <origin>` 并提醒我妥善保存一次性打印的随机前缀 Endpoint 与密码。
7. 部署完成后，向我汇报部署路径、当前运行状态、需要我在 KOOK 开发者后台确认的权限设置，以及后续更新代码、热重载/修改名单和重启服务的常用命令。
```

---

## KOOK 指令参考

### 1. 群频道指令（绑定驱动，兼容全部旧别名）

| 指令 | 说明 | 权限 |
|---|---|---|
| `!pubg bind <PUBG_ID> [@用户\|KOOK_ID] [备注]` | 写入全局 `user_bindings` 并同步频道；`small` 频道未满名额自动开启 `auto_watch=1`，管理员可代他人绑定 | 全员（代绑限管理员） |
| `!pubg unbind [@用户\|KOOK_ID] [--global]` | 解除本频道绑定（`--global` 同步清全局绑定，仅限本人） | 全员（他绑限管理员） |
| `!pubg watch <add\|remove\|list> [@用户\|PUBG_ID] [备注]` | 管理本频道常驻监控名单（完整保留 `!pubg add` / `remove` / `list` 旧别名）；`list` 分三区展示 | 全员 / 频道 `adminKookIds`* |
| `!pubg start` | 切换 26 分钟高频检测；大频道已绑定玩家可自动占用临时活跃位（上限 10 人，停局 26m 释放） | 全员 |
| `!pubg last [@用户\|PUBG_ID]` | 高优查询最新一局战绩图（命中 1 天报告缓存 / 10m URL 缓存秒回，带 `reply_msg_id` 折扣） | 全员 |
| `!pubg today [@用户\|PUBG_ID\|all]` | 默认推送发起人今日所在活跃车队组（独狼出个人），支持 `@用户` 或 `all` 总览；写入水位线防重发 | 全员 |
| `!pubg month [YYYY-MM]` | 推送月度战术战报长图（默认上月，支持当月实时进度） | 全员 |
| `!pubg pause` / `!pubg resume` | 暂停或恢复自动推送（`resume` 同步清除健康异常状态） | 全员 / 频道 `adminKookIds`* |
| `!pubg status` | 查看状态面板（规模/等级 `tier`、关注名额、活跃车队、今日配额消耗、PUBG 延迟与月报状态） | 全员 |
| `!pubg ai`（别名 `!pubg llm`） | 查看或热切换 `scope`/`style`/`reset`（动态频道引导至私信 `!pubg config`） | 查看全员 / 修改按权限 |
| `!pubg setup` | 在目标文字频道发起私信开通/重配向导（含频道规模步骤与邀请码服务器绑定校验） | 服主/管理员/频道管理 |
| `!pubg help` | 显示完整指令帮助说明 | 全员 |

### 2. 私信自助开通与运维指令

- `!pubg claim <guild_id>`：入服自动私信发码被拒收时，服主主动私聊领码（全量走黑名单/退服/模式校验与 5 道防刷护栏）；
- `!pubg config [channelId]`：动态频道配置（含规模修改不静默覆写日报开关/老玩家 `auto_watch`、协同管理员、停用与级联删库）；
- `!pubg admin invite|channels|reload`：超管运维指令（`public` 模式下 `reload` 返回提示说明由数据库实时托管）。

---

## `LLM_ALLOW_PRIVATE_URL` 分层默认与 SSRF 防护

| 频道来源 | `LLM_ALLOW_PRIVATE_URL` 默认值 | 行为说明 |
|---|---|---|
| 旧 `.env` 兼容层 (`legacy_env`, 仅 `private`) | **`true`** | 兼容既有 `http://` 与 `host.docker.internal` / 本地 Ollama |
| `data/channels.json` (`file`, 仅 `private`) | **`false`** | 默认仅放行公网 HTTPS；可显式配置 `"allowPrivateLlmUrl": true` |
| 动态私信开通频道 (`dynamic`) | **硬编码 `false`** | 强制 `https:`、DNS 连接级 SSRF 防护与 `redirect: 'error'`；仅文件迁入或超管后台显式置 `1` 才放行内网地址 |

---

## 环境变量参考（v1.1.0 增量与核心项）

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `DEPLOYMENT_PROFILE` | `private` | `private`（文件/兼容模式）或 `public`（SQLite 唯一真源，强制 `CONFIG_MASTER_KEY`） |
| `KOOK_APP_ID` | 空 | 可选数字应用 ID（仅用于 Admin API 拼装 OAuth2 Bot 邀请链接） |
| `CONFIG_MASTER_KEY` | 空 | 32 字节 AES-256-GCM 主密钥（`public` 模式或库内有密文/共享 Key 时必填） |
| `MAX_ACTIVE_CHANNELS` | `8` | 活跃频道初始上限（`1..500`；4C 8G 推荐 `150`；写 DB 后以 `system_settings` 为准） |
| `RENDER_CONCURRENCY` | `1` | Playwright 并发槽位（`1..4`；957 MiB VPS 保持 `1`，4C 8G 推荐 `2`） |
| `ARCHIVE_DIR` | 空 | 可选 2 TB HDD 冷盘路径（如 `/app/archive`），开启每日 `.sqlite.gz` 冷备与审计归档 |
| `ADMIN_API_CONFIG_PATH` | `./data/admin-api.json` | 宿主机独占 Admin API 配置文件路径（`0600`） |
| `BOT_PID_FILE_PATH` | `./data/bot.pid` | 主进程 PID 文件路径（供 CLI 尽力发 `SIGHUP` 加速热重载） |
| `TELEMETRY_CONCURRENCY` | `1` | 全局 Telemetry 并发数（`1..8`；4C 8G 推荐 `3`） |
| `RENDER_TIMEOUT_MS` / `RENDER_MAX_QUEUE_SIZE` | `20000` / `50` | 单次渲染硬超时与等待队列上限（4C 8G 推荐 `120`） |
| `BROWSER_MAX_RENDERS_BEFORE_RECYCLE` / `BROWSER_IDLE_TIMEOUT_SEC` | `50` / `60` | 排空回收渲染次数与空闲关闭秒数（4C 8G 推荐 `150` / `600`） |
| `MATCH_CACHE_RETENTION_DAYS` / `PROCESSED_MATCH_RETENTION_DAYS` | `1` / `15` | **仅 `.env`**：轻量单局缓存与去重键保留天数（硬下限 `15`） |
| `DAILY_STATS_RETENTION_MONTHS` / `DATA_CLEANUP_HOUR` | `1` / `4` | **仅 `.env`**：完整历史游戏月保留数与每日清理小时 |
| `MONTHLY_SUMMARY_ENABLED` / `MONTHLY_SUMMARY_HOUR` | `true` / `10` | 月度战报默认开关与每月 1 日推送小时（`MONTHLY_SUMMARY_HOUR` 仅 `.env`） |

> 其余既有环境变量（`KOOK_BOT_TOKEN`、`KOOK_CHANNEL_ID`、`PUBG_API_KEY`、`PUBG_PLATFORM`、`INTERACTION_MODE`、`ADVICE_MODE`、`LLM_*`、`POLL_*`、`INCLUDE_*`、`PUBG_HTTP_PROXY`、`SYSTEM_NOTIFY_CHANNEL_ID`、`STARTUP_NOTIFY_ENABLED`、`DAILY_SUMMARY_ENABLED`、`UPDATE_CHECK_*` 等）全部保留兼容，详见 [.env.example](./.env.example)。

---

## 本地开发与卡片预览

需要 **Node.js >= 22.0.0**。

```bash
npm install
npx playwright install chromium

npm run preview:card                 # 离线单局吃鸡预览 (./preview-card.png)
npm run preview:card -- --daily      # 离线今日战况预览 (./preview-daily-summary.png)
npm run preview:card -- --monthly    # 离线月度战报预览 (风格 A, ./preview-monthly-summary.png)
npm run preview:card -- --all        # 离线全部主题预览（含月度战报）

npm run build
npm test
npm run cli -- --help
npm run dev
```

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
