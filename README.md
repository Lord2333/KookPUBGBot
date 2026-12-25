# KookPUBGBot

自托管、面向好友开黑频道与社区的 **多频道 KOOK PUBG 战绩图片播报机器人**（当前版本 `v1.0.3`）。

单容器、单 KOOK Bot 实例同时服务多个服务器与文字频道。每局 PUBG 对局结束后自动拉取结算数据与 Telemetry 遥测流，离线渲染高清深色战术 HUD 中文战绩长图（`960px @ 2x DPR`），并自动推送至对应频道。

## 核心特性

- **多频道全链路隔离**：按确定性优先级合并三种配置源——`data/channels.json`（`file`，最高）> 旧 `.env` 单频道兼容层（`legacy_env`）> SQLite 动态频道（`dynamic`）。每个频道独立维护监控玩家名单、KOOK 1:1 绑定、动态轮询计划表、`!pubg start` 活跃加速、对局过滤、「今日战况」日汇总、管理员名单、暂停态及 LLM 中转站/风格。
- **PUBG Key 分桶限流与跨频道只读复用**：严格按 `sha256(apiKey)` 指纹池化双车道滑动窗口限流器（`interactive` 手动指令优先于 `background` 轮询，杜绝共用 Key 叠加触发 429），共享 `ProxyAgent` 引用计数回收；对 Match 详情（L1 60 局/20m）与精简 Telemetry 提取结果（L2 80 条/15m）做跨频道 LRU + Single-Flight 复用。
- **纯 KOOK 私信自助开通向导（双入口）+ 可选邀请码**：管理员在目标文字频道发 `!pubg setup`（严格权限位校验防抢注）即可在私信完成 4/5 步向导并自动成为该频道默认管理员；Bot 入服（`self_joined_guild`）自动私信服主欢迎卡辅助选频道；内置 `INVITE_CODE_REQUIRED` 开关（默认关闭）。
- **零改动兼容升级与 SQLite v1 → v2 无损自动迁移**：旧版单频道 `.env` 可零改动升级（纯 `push_only` 且未设超管/`channels.json` 时保持零 WebSocket 连接）；启动检测到 v1 库时自动 `VACUUM INTO` 生成 `0600` 权限事务一致冷备并单事务迁入 7 张隔离表。
- **密钥安全与 SSRF 护栏**：动态频道自定义 Key 通过 Node 22 原生 `crypto` **AES-256-GCM**（`CONFIG_MASTER_KEY` + AAD）静态加密落盘；动态 `LLM_BASE_URL` 强制 DNS 连接级 SSRF 拦截并禁重定向（`redirect: 'error'`）；公屏误粘贴 Key 自动拦截撤回并发送仅本人可见的临时警告；`pino` 全量顶层 + 嵌套字段脱敏。
- **957 MiB 低配 VPS 稳态护栏**：全局 `TELEMETRY_CONCURRENCY=1`、`MAX_ACTIVE_CHANNELS=8`、Playwright 串行队列（高优插队 + 频道 Round-Robin + 队列上限 `50` + `20s` 硬超时强杀 + 每 `50` 次成功渲染自动回收 Chromium），适配 957 MiB RAM / 20 GB 磁盘 VPS 长期运行。
- **OpenAI V1 LLM 复盘与「今日战况」/「月度战报」汇总**：默认零费用规则引擎（`rules`），支持关闭（`off`）或接入 OpenAI 兼容 V1 中转站（`llm`），配备每频道熔断器、昵称防注入与扩展禁词过滤；支持停局「今日战况」日汇总与每月 1 日 `10:00` 风格 A（战术指挥室）**月度战报高清长图**（自然月战绩日历、3 战况雷达、非枪械三大项、前 8 名三维度深度分析及 1–3 日停机补发）。
- **服务端数据保留期限与 1 天战报缓存**：宿主机 `.env` 独占控制 `match_report_cache`（1 天轻量 JSON 缓存加速 `!pubg last` 秒回）、`processed_matches` 去重键（硬下限 `>= 15` 天覆盖 PUBG 14 天窗口）、`daily_match_stats`（按 `06:00` 游戏自然月 + 月报安全锁保留当月与上月），通过 `DataRetentionService` 分批短事务清理（零阻塞全库 `VACUUM`）。

---

## 三层配置源与合并优先级

| 优先级 | 来源 (`source`) | 配置方式 | 适用场景与规则 |
|---|---|---|---|
| 1（最高） | `file` | `data/channels.json`（`CHANNELS_FILE_PATH`） | 宿主机运维声明式托管，支持 `defaults` 继承、`env:VAR` 密钥占位、`SIGHUP` / `!pubg admin reload` 原子校验热重载。禁止通过私信向导覆写基础设施凭据。 |
| 2 | `legacy_env` | `.env` 的 `KOOK_CHANNEL_ID` + `PUBG_API_KEY` | 当 `data/channels.json` 不存在时自动合成单频道，100% 兼容旧版 `.env`（且纯 `push_only` 默认不启动 WebSocket）。文件存在时自动作为 `defaults` 兜底。 |
| 3 | `dynamic` | SQLite `channels` 表（私信向导创建） | 外部/好友频道通过 `!pubg setup` 或入服欢迎卡自助接入。默认**不继承**宿主机 `PUBG_API_KEY` 与 `LLM_API_KEY`（需显式设 `DYNAMIC_ALLOW_DEFAULT_*=true`），但会自动继承 `PUBG_HTTP_PROXY`（绝不传入 LLM）。 |

> **零频道待命冷启动**：多频道模式下允许启动时既不配置 `KOOK_CHANNEL_ID`/`PUBG_API_KEY` 也没有 `data/channels.json`（只需 `KOOK_BOT_TOKEN` 且未将 `SELF_SERVE_ONBOARDING_ENABLED` 显式设为 `false`），Bot 会自动连上 WebSocket 等待管理员发 `!pubg setup` 开通首个频道。

---

## 快速部署（Docker Compose）

### 1. KOOK 开发者平台准备

1. 打开 [KOOK 开发者平台](https://developer.kookapp.cn/)，创建应用并启用 **机器人（Bot）**，复制 Token 到 `.env` 的 `KOOK_BOT_TOKEN`。
2. **连接模式**：使用多频道/私信向导/Mode B（`interactive`）时务必设置为 **WebSocket**；仅旧版纯 `push_only` Mode A 可保持零 WebSocket。
3. 邀请 Bot 进入目标服务器，确保拥有：**查看频道**、**发送消息**、**上传文件**、**读取消息历史**，以及（可选，用于公屏误粘 Key 自动撤回）**管理消息**权限。
4. 在客户端开启「开发者模式」右键头像复制你的 KOOK ID，填入 `.env` 的 `SUPER_ADMIN_KOOK_IDS`（推荐）。

### 2. 准备 `.env`

```bash
cp .env.example .env
chmod 600 .env
```

#### 方案 A：多频道模式（推荐）

```env
KOOK_BOT_TOKEN=你的_KOOK_Bot_Token

# 生成 32 字节加密主密钥：openssl rand -hex 32（务必离线妥善备份！）
CONFIG_MASTER_KEY=<64位随机hex>
SUPER_ADMIN_KOOK_IDS=<你的KOOK用户ID>
SELF_SERVE_ONBOARDING_ENABLED=true
INVITE_CODE_REQUIRED=false

# 可选：统一收口上线摘要与 GitHub 新版本提醒（留空则仅写日志，不轰炸业务频道）
SYSTEM_NOTIFY_CHANNEL_ID=<你的运维通知频道ID>

# 957 MiB VPS 推荐护栏
MAX_ACTIVE_CHANNELS=8
TELEMETRY_CONCURRENCY=1
RENDER_TIMEOUT_MS=20000
RENDER_MAX_QUEUE_SIZE=50
BROWSER_MAX_RENDERS_BEFORE_RECYCLE=50
```

如需通过宿主机文件托管自用频道，复制并编辑 `data/channels.json`（推荐 `chmod 600 data/channels.json` 并使用 `"env:VAR_NAME"` 引用密钥）：

```bash
cp data/channels.example.json data/channels.json
chmod 600 data/channels.json
```

示例 `data/channels.json`（完整结构见 [data/channels.example.json](./data/channels.example.json)）：

```json
{
  "version": 1,
  "defaults": {
    "pubgPlatform": "steam",
    "interactionMode": "interactive",
    "pollIntervalSec": 120,
    "pollActiveIdleMinutes": 26,
    "maxMatchAgeMinutes": 60,
    "includeIbr": true,
    "dailySummaryEnabled": true,
    "monthlySummaryEnabled": true,
    "timezone": "Asia/Shanghai",
    "adviceMode": "rules",
    "pubgApiKey": "env:PUBG_API_KEY",
    "pubgHttpProxy": "env:PUBG_HTTP_PROXY"
  },
  "channels": [
    {
      "channelId": "1111111111111111",
      "guildId": "9999999999999999",
      "name": "今天你鸡了吗",
      "legacyPrimary": true,
      "enabled": true,
      "interactionMode": "interactive",
      "pubgApiKey": "env:PUBG_KEY_CH1",
      "pubgRateLimitRpm": 10,
      "adminKookIds": ["12345678"],
      "adviceMode": "llm",
      "llm": {
        "baseUrl": "https://relay-a.example.com/v1",
        "apiKey": "env:LLM_KEY_CH1",
        "model": "deepseek-chat",
        "scope": "both",
        "style": "balanced",
        "allowPrivateLlmUrl": false
      },
      "seedPlayers": [
        { "pubgName": "Alice", "displayName": "阿丽" }
      ]
    }
  ]
}
```

#### 方案 B：旧版单频道 `.env` 零改动升级

保留原有 `KOOK_BOT_TOKEN`、`KOOK_CHANNEL_ID`、`PUBG_API_KEY`、`INTERACTION_MODE`、`SEED_PLAYERS` / `data/players.json` 即可直接升级。若需同时启用私信自助开通，额外补充 `CONFIG_MASTER_KEY`、`SUPER_ADMIN_KOOK_IDS` 与 `SELF_SERVE_ONBOARDING_ENABLED=true`。

> **v1 → v2 无损自动迁移**：旧数据库升级时，程序会先通过 `VACUUM INTO` 生成 `data/bot.sqlite.bak.v1.<timestamp>`（权限 `0600`），再单事务将原有玩家、对局、日汇总与频道级元数据归属至 `legacyPrimaryChannelId`（优先取 `channels.json` 中 `legacyPrimary: true`，其次 `.env` 的 `KOOK_CHANNEL_ID`）。若旧库非空且未指定主频道归属，启动会直接 fail-fast 报错保护数据。

### 3. 启动与热重载

```bash
# 确保 ./data 对容器 UID 1000 (node) 可写
chown -R 1000:1000 ./data

docker compose up -d --build
docker compose logs -f

# 修改 data/channels.json 后免重启热重载（原子校验，失败保留旧配置不中断服务）
docker kill -s HUP kook-pubg-bot
# 或由超级管理员在私信中发送：!pubg admin reload
```

---

## 使用 AI 协助部署

不想手动拉取代码和配置环境？直接打开你的 AI 助手（如 Claude Code、Cursor、Codex、Antigravity 等），复制下方提示词发给它，即可从拉取仓库到启动服务一站式完成部署：

```text
请帮我从 GitHub 拉取并部署 KookPUBGBot（仓库地址：https://github.com/Lord2333/KookPUBGBot.git）。请按以下步骤执行：

1. 先检查当前机器的运行环境（Git、Docker、Docker Compose 以及内存/Swap 状态）；如有缺失或低内存（如 ≤ 1 GiB 无 Swap），先给出安装或 Swap 方案并征求我确认。
2. 询问我希望将项目部署到哪个目录（默认当前目录下的 `KookPUBGBot`），确认后从 GitHub 克隆代码（若目标目录已是该仓库，先确认是否拉取最新更新），并确认 `data/` 目录对容器 UID 1000 读写权限正常。
3. 阅读仓库中的 `.env.example`、`docker-compose.yml`、`Dockerfile`、`data/channels.example.json` 和 `data/players.example.json`，了解配置项与运行要求。
4. 依次向我收集部署所需信息（不要自行编造，也不要在日志或回复中明文回显我的密钥）：
   - 部署方式：多频道模式（推荐，支持私信自助开通 `!pubg setup` / `data/channels.json` 托管）还是单频道快速模式
   - KOOK Bot Token、超级管理员 KOOK ID（多频道模式，可选 `CONFIG_MASTER_KEY` 可由你用 `openssl rand -hex 32` 生成并提醒我备份），以及（如配置初始频道）目标文字频道 ID 与 PUBG API Key
   - 初始监控的好友 PUBG ID（及可选中文备注名）
   - 是否接入 OpenAI 兼容 V1 大模型中转站进行战绩点评（`ADVICE_MODE=llm`，可选；默认 `rules` 零费用规则引擎）
   - 当前网络是否需要为 PUBG 配置代理（注意 Docker 容器访问宿主机代理的地址写法）
5. 根据我提供的信息，在项目目录生成 `.env`（设置 `chmod 600 .env`）以及所需配置文件（保留 `.example` 模板文件不变）。
6. 使用 Docker Compose 构建并启动服务，随后检查容器运行状态和启动日志，确认连接与初始化正常。
7. 部署完成后，向我汇报部署路径、当前运行状态、需要我在 KOOK 开发者后台确认的权限设置，以及后续更新代码、热重载/修改名单和重启服务的常用命令。
```

---

## KOOK 私信自助开通与运维指令

### 1. 频道自助开通（`!pubg setup` / 入服欢迎卡）

1. **主入口**：拥有服务器管理权、管理员权限位、目标频道管理权（遵循频道权限覆写）的成员或服主/超管，在目标文字频道发送 `!pubg setup`；
2. **辅入口**：Bot 新加入服务器时会自动私信服主欢迎卡片（可按钮选择最多 8 个文字频道）；
3. **私信向导流程**：
   - Step 0（仅 `INVITE_CODE_REQUIRED=true`）：输入有效邀请码预检；
   - Step 1：输入 PUBG API Key（实时 `verifyApiKey` 探活，或开启 `DYNAMIC_ALLOW_DEFAULT_PUBG_KEY=true` 时点选复用宿主机默认 Key）；
   - Step 2：选择平台并批量录入初始监控玩家（高优队列查人并基线化历史对局）；
   - Step 3：选择智能分时段轮询计划表或固定/自定义间隔（`>= MIN_POLL_INTERVAL_SEC`）；
   - Step 4：选择复盘模式（`rules` / `off` / 复用默认 LLM / 自定义 `https://` OpenAI V1 中转站 + 实时 SSRF 校验与探活）。
4. **安全提示**：因 KOOK API 无法删除用户发送的私聊消息，每次提交 Key 探活通过后 Bot 会提醒用户**手动删除原消息**。若在任意公共频道误粘贴 Key，Bot 会立即尝试撤回并发送仅本人可见的红色警告，绝不记录消息正文。

### 2. 动态频道管理（私信 `!pubg config [channelId]`）

- 不带参数列出当前账号可管理的动态频道（`file`/`legacy_env` 托管频道受保护不可在私信覆写）；
- **常规配置**（协同管理员可操作）：更新 PUBG Key、轮询策略、LLM 配置、开关月度战报、暂停/恢复推送（同时清除 `auth_error` / `kook_error`）；
- **高危治理**（仅限频道创建者 `ownerKookId`、服主或超管）：管理协同管理员（不可移除 `ownerKookId` 或清空列表）、停用频道（保留业务历史数据）、二次确认删除频道（单事务级联清理 `channel_players` / `processed_matches` / `daily_match_stats` / `match_report_cache` / `channel_meta`）。

### 3. 超级管理员运维指令（私信 `!pubg admin ...`）

仅限 `.env` 中 `SUPER_ADMIN_KOOK_IDS` 配置的用户执行：

| 指令 | 说明 |
|---|---|
| `!pubg admin invite create [次数] [天数] [备注]` | 创建邀请码（如 `PUBG-XXXX-YYYY`） |
| `!pubg admin invite list` | 查看邀请码列表与使用情况 |
| `!pubg admin invite revoke <CODE>` | 吊销指定邀请码 |
| `!pubg admin channels` | 查看全局活跃频道数 / 上限、来源、健康态、脱敏 Key 指纹与监控人数 |
| `!pubg admin reload` | 原子校验并热重载 `data/channels.json`（等效 `SIGHUP`） |

### 4. 群频道日常指令（14 条 + `!pubg setup`）

仅在已注册且 `interactionMode === 'interactive'` 的文字频道响应（未注册或 `push_only` 频道静默忽略；`help`/`status`/拒绝/用法提示自动走 `temp_target_id` 免配额临时消息）：

| 指令 | 说明 | 权限 |
|---|---|---|
| `!pubg setup` | 在目标文字频道发起私信开通/重配向导 | 服主/管理员/频道管理 |
| `!pubg add <PUBG_ID> [备注名]` | 加入监控名单（高优查询并基线化历史对局） | 全员 |
| `!pubg bind <PUBG_ID> [备注名]` | 1:1 绑定发送者 KOOK 账号（跨频道独立不冲突） | 全员 |
| `!pubg unbind` | 解除发送者本人的 KOOK 绑定 | 全员 |
| `!pubg remove <PUBG_ID>` | 移出监控名单（停用） | 全员 / 管理员* |
| `!pubg list` | 查看当前频道监控名单与自动推送状态 | 全员 |
| `!pubg last [PUBG_ID]` | 手动拉取并推送最新一局战绩图（高优插队；1 天内命中非降级报告缓存秒回） | 全员 |
| `!pubg today` | 手动生成并推送当日「今日战况」汇总长图 | 全员 |
| `!pubg month [YYYY-MM]` | 手动生成并推送月度战术战报长图（不填默认上月，支持当月实时进度） | 全员 |
| `!pubg start` | 立即切换至高频检测模式（默认 2 分钟/次） | 全员 |
| `!pubg pause` / `!pubg resume` | 暂停或恢复自动推送（`resume` 同步清除健康异常状态） | 全员 / 管理员* |
| `!pubg status` | 查看状态面板（来源、脱敏 Key 指纹、PUBG 延迟、月度战报状态、LLM 熔断态等） | 全员 |
| `!pubg ai`（别名 `!pubg llm`） | 查看或热切换 `scope`/`style`/`reset`（动态频道引导至私信 `!pubg config`） | 查看全员 / 修改全员或管理员* |
| `!pubg help` | 显示指令帮助说明 | 全员 |

> `*` 填写频道 `adminKookIds` 后仅限该频道管理员与全局 `SUPER_ADMIN_KOOK_IDS` 执行。

---

## `LLM_ALLOW_PRIVATE_URL` 分层默认与 SSRF 防护

| 频道来源 | `LLM_ALLOW_PRIVATE_URL` 默认值 | 行为说明 |
|---|---|---|
| 旧 `.env` 兼容层 (`legacy_env`) | **`true`** | 兼容既有 `http://` 与 `host.docker.internal` / 本地 Ollama，无破坏升级。 |
| `data/channels.json` (`file`) | **`false`** | 默认仅放行公网 HTTPS；如需内网地址可在全局设 `LLM_ALLOW_PRIVATE_URL=true` 或在单频道显式设 `"allowPrivateLlmUrl": true`。 |
| 动态私信频道 (`dynamic`) | **硬编码 `false`（不可覆盖）** | 强制 `https:`、拦截全部私网/回环/Metadata/IPv4-mapped IPv6、通过 `undici` `Agent` 连接级 `safeLookup` 防御 DNS Rebinding 并设置 `redirect: 'error'`。 |

---

## 957 MiB RAM / 20 GB 磁盘 VPS 调优建议

1. **开启 1 GB Swapfile**（防止 Chromium + Telemetry 瞬时峰值触发 OOM Kill）：
   ```bash
   free -h && swapon --show
   # 若无 Swap：
   fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
   ```
2. **推荐 `.env` 护栏值**：`MAX_ACTIVE_CHANNELS=8`（对包括超管在内的全部来源统一生效）、`TELEMETRY_CONCURRENCY=1`、`RENDER_TIMEOUT_MS=20000`、`RENDER_MAX_QUEUE_SIZE=50`、`BROWSER_MAX_RENDERS_BEFORE_RECYCLE=50`、`BROWSER_IDLE_TIMEOUT_SEC=60`。
3. **日志与镜像清理**：`docker-compose.yml` 已配置 `json-file` 日志轮转（`10m x 3`）；每次重建后执行 `docker image prune -f && docker builder prune -f` 释放磁盘。
4. **回滚步骤**：停容器后将自动冷备 `data/bot.sqlite.bak.v1.<ts>` 拷回 `data/bot.sqlite` 并清理 `-wal`/`-shm`，切回旧版标签重建即可零丢数回滚。

---

## 环境变量参考

### 服务端数据保留期与月度战报变量（SCHEMA v3 增量）

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `MATCH_CACHE_RETENTION_DAYS` | `1` | **仅限宿主机 `.env`**：单局报告轻量 JSON 缓存表 `match_report_cache` 与终态 `last_error` 保留天数（`1..30`），同时作为内存 `PubgReadCache` TTL 上限钳位 |
| `PROCESSED_MATCH_RETENTION_DAYS` | `15` | **仅限宿主机 `.env`**：`processed_matches` 去重主键保留天数（硬下限 `15..365`，覆盖 PUBG 14 天历史窗口防重拉循环） |
| `DAILY_STATS_RETENTION_MONTHS` | `1` | **仅限宿主机 `.env`**：`daily_match_stats` 保留完整历史游戏自然月数（`1..36`；默认 `1` 保留当月 + 上 1 完整月，配月报安全锁防误删） |
| `DATA_CLEANUP_HOUR` | `4` | **仅限宿主机 `.env`**：每日定时清理执行小时（`0..23`，按全局 `TZ`；月界判定始终按 `06:00` 游戏日） |
| `MONTHLY_SUMMARY_ENABLED` | `true` | 每月自动月度战报默认开关（可在 `data/channels.json` 或私信 `!pubg config` 按频道覆盖） |
| `MONTHLY_SUMMARY_HOUR` | `10` | **仅限宿主机 `.env`**：每月 1 日自动月报推送小时（`0..23`，按各频道时区，避开 `06:00` 游戏日切点） |

### 新增多频道与安全变量（v1.0.3）

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `CHANNELS_FILE_PATH` | `./data/channels.json` | 声明式多频道配置文件路径（不存在时不报错） |
| `CONFIG_MASTER_KEY` | 空 | AES-256-GCM 静态加密主密钥（64 位 Hex 或标准 44 位 Base64，32 字节）；存在加密记录时必填 |
| `SUPER_ADMIN_KOOK_IDS` | 空 | 逗号分隔的全局超级管理员 KOOK ID |
| `SELF_SERVE_ONBOARDING_ENABLED` | 条件推导 | 旧 `.env` `push_only` 且无超管/`channels.json` 时默认 `false`，其余场景默认 `true` |
| `INVITE_CODE_REQUIRED` | `false` | 开启后非超管私信开通新频道需提供有效邀请码 |
| `LLM_ALLOW_PRIVATE_URL` | 分层默认 | 见上表（动态频道永远强制 `false`） |
| `DYNAMIC_ALLOW_DEFAULT_PUBG_KEY` | `false` | 是否允许动态频道显式复用宿主机默认 `PUBG_API_KEY` |
| `DYNAMIC_ALLOW_DEFAULT_LLM` | `false` | 是否允许动态频道显式复用宿主机默认 LLM 配置 |
| `MAX_ACTIVE_CHANNELS` | `8` | 活跃频道总数硬上限（`1..100`，全来源统一计入） |
| `MIN_POLL_INTERVAL_SEC` | `30` | 动态频道允许配置的最小轮询间隔秒数（`15..3600`） |
| `TELEMETRY_CONCURRENCY` | `1` | 全局 Telemetry 解压/解析最大并发数（`1..8`） |
| `RENDER_TIMEOUT_MS` | `20000` | 单次 Playwright 渲染硬超时毫秒数（`5000..120000`） |
| `RENDER_MAX_QUEUE_SIZE` | `50` | Playwright 渲染等待队列上限（`5..500`） |
| `BROWSER_MAX_RENDERS_BEFORE_RECYCLE` | `50` | 单 Chromium 累计渲染 N 次后自动回收（`0` 禁用） |
| `SYSTEM_NOTIFY_CHANNEL_ID` | 旧单频道回退 `KOOK_CHANNEL_ID`；多频道空 | 上线摘要与 GitHub 更新提醒统一收口频道（为空仅写日志） |

### 既有环境变量（全部保留兼容）

| 变量名 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `KOOK_BOT_TOKEN` | 是 | — | KOOK 机器人 Token |
| `KOOK_CHANNEL_ID` | 否（可选） | 空 | 旧单频道 `.env` 兼容与 v1→v2 迁移主频道归属 |
| `PUBG_API_KEY` | 否（可选） | 空 | 旧单频道 `.env` 兼容或 `defaults` 兜底（动态频道默认不继承） |
| `PUBG_PLATFORM` | 否 | `steam` | `steam` / `kakao` / `xbox` / `psn` |
| `INTERACTION_MODE` | 否 | `push_only` | `push_only` 或 `interactive` |
| `ADVICE_MODE` | 否 | `rules` | `rules` / `off` / `llm` |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | `llm` 时必填 | — | OpenAI 兼容 V1 中转站地址、密钥与模型 |
| `LLM_SCOPE` / `LLM_STYLE` | 否 | `both` / `balanced` | 默认点评范围与风格（可 `!pubg ai` 热切换） |
| `LLM_EXTRA_PROMPT` | 否 | 空 | 补充风格提示词（≤ 300 字符） |
| `LLM_TIMEOUT_MS` / `LLM_MAX_RETRIES` | 否 | `15000` / `1` | 超时（`3000..60000`）与重试（`0..2`） |
| `LLM_HTTP_PROXY` | 否 | 空 | LLM 专用代理（不继承 `PUBG_HTTP_PROXY`） |
| `POLL_INTERVAL_SEC` / `POLL_SCHEDULE` / `POLL_SCHEDULE_FILE_PATH` | 否 | `120` / 空 / `./data/poll-schedule.json` | 轮询间隔与动态 cron 计划表 |
| `POLL_ACTIVE_IDLE_MINUTES` / `MAX_MATCH_AGE_MINUTES` | 否 | `26` / `60` | 活跃加速/停局汇总空闲窗口与旧对局过滤 |
| `INCLUDE_IBR` / `INCLUDE_ARCADE` / `INCLUDE_CUSTOM` | 否 | `true` / `false` / `false` | 激战模式、其他街机与自定义房间开关 |
| `ADMIN_KOOK_IDS` | 否 | 空 | 旧单频道管理员 KOOK ID |
| `DB_PATH` / `PLAYERS_FILE_PATH` / `SEED_PLAYERS` | 否 | `./data/bot.sqlite` / `./data/players.json` / 空 | SQLite 路径与初始名单 |
| `PUBG_HTTP_PROXY` / `HTTPS_PROXY` | 否 | 空 | PUBG API 与 Telemetry 代理（动态频道自动继承） |
| `BROWSER_IDLE_TIMEOUT_SEC` | 否 | `60` | Playwright 空闲关闭超时（秒） |
| `TZ` / `LOG_LEVEL` | 否 | `Asia/Shanghai` / `info` | 时区与日志级别 |
| `STARTUP_NOTIFY_ENABLED` / `DAILY_SUMMARY_ENABLED` | 否 | `true` / `true` | 上线摘要与「今日战况」自动推送开关 |
| `UPDATE_CHECK_ENABLED` / `REPO` / `BRANCH` / `INTERVAL_HOURS` | 否 | `true` / `Lord2333/KookPUBGBot` / `main` / `6` | GitHub 新版本检查 |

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

# 可选：加载 .env 中 LLM_* 实测 AI 点评排版
node --env-file=.env --import tsx scripts/preview-card.ts --llm
node --env-file=.env --import tsx scripts/preview-card.ts --daily --llm
node --env-file=.env --import tsx scripts/preview-card.ts --monthly --llm

npm run build
npm test
npm run dev
```

---

## 常见问题（FAQ）

- **为什么设置了 `ADVICE_MODE=llm` 但日志提示缺失 `CONFIG_MASTER_KEY`？**
  仅在通过私信向导动态保存自定义 PUBG/LLM Key 到 SQLite 时需要 `CONFIG_MASTER_KEY`。纯 `.env` 或 `data/channels.json` 使用不会强制要求（但若数据库内已存在 `enc:v1:` 密文记录，则必须恢复原 `CONFIG_MASTER_KEY` 否则启动会报错退出）。
- **在公共频道误贴了 API Key 怎么办？**
  Bot 会尝试撤回并发送仅本人可见的警告且不记录正文；仍请立即前往 PUBG / 中转站后台吊销并轮换密钥。
- **多个频道共用了同一个 PUBG Key 会互相撞限流吗？**
  不会。`PubgKeyPool` 严格按 `sha256(apiKey)` 指纹共享同一个滑动窗口限流器，且用户手动 `!pubg add/bind/last` 优先于后台轮询。
- **为什么重启后没有收到上线通知或版本更新通知？**
  多频道模式下若未设置 `SYSTEM_NOTIFY_CHANNEL_ID`，系统通知仅写日志而不群发到业务频道。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
