# KookPUBGBot

自托管、面向好友开黑频道的 **KOOK PUBG 战绩图片播报机器人**。

每局 PUBG 对局结束后自动拉取结算数据与 Telemetry 遥测流，离线渲染高清深色战术 HUD 中文战绩长图（`960px @ 2x DPR`），并自动推送至指定 KOOK 文字频道。

## 核心特性

- **自动发现与开黑去重**：定时批量查询监控名单（遵守 PUBG `/players` 10 人/批、10 次/分钟限流），SQLite 按 `(match_id, roster_id)` 原子去重，多名好友同局开黑**严格只发一张战绩图**；首次录入自动基线化历史对局，不刷屏。
- **双模式部署期解耦**：通过 `INTERACTION_MODE` 自由切换纯推送模式（Mode A `push_only`）或 WebSocket 频道指令模式（Mode B `interactive`）。
- **流式 Telemetry 彩蛋提取**：边解压边解析 gzip 遥测 JSON 数组（80 MB 体积保护），按需展示投掷/爆破物、载具击杀、近战、弩箭、友伤警告、150m+ 超远狙杀及离奇阵亡；遥测缺失或异常时自动降级为仅基础战绩图。
- **个人复盘建议与「今日战况」停局汇总（支持接入大模型中转站）**：默认内置零费用规则引擎（`rules`），支持关闭（`off`）或接入 OpenAI 兼容 V1 中转站（`ADVICE_MODE=llm`，如 OneAPI / New API），自动生成单局与「今日战况」AI 复盘点评，并在超时/限流/异常时平滑回退至内置规则引擎；Mode B 频道内支持通过 `!pubg ai` **免重启热切换**点评范围与文案风格并持久化至 SQLite。打完游戏停局（默认连续 26 分钟无新对局）自动统计全天 **KDA、总伤害、总治疗、道具拾取量、道具伤害**并生成「今日战况」汇总长图与个人简评。
- **低资源单容器自托管**：Node.js 22 内置 `node:sqlite` + 串行 Playwright Chromium（并发度 1 + 空闲自动关闭）+ 容器内置 `Noto Sans CJK` 离线中文字体，适合 1–2 GB 内存 Linux VPS 或家庭 NAS 长期运行。

---

## 运行模式对比：Mode A vs Mode B

通过 `.env` 中的 `INTERACTION_MODE` 控制：

| 对比项 | Mode A：`push_only`（默认） | Mode B：`interactive` |
|---|---|---|
| 定时轮询 + 自动发图 | 开启 | 开启 |
| KOOK WebSocket 长连接 | **不建立**（零网关请求） | 开启（含心跳、断线重连、`sn` 顺序去重） |
| 频道 `!pubg` 指令交互 | 不支持 | 支持全部 13 条 `!pubg` 指令 |
| 玩家名单真源 | **声明式配置**（`data/players.json` 或 `SEED_PLAYERS`） | **SQLite 运行时真源**（通过频道指令增删改） |
| 重启时的名单同步行为 | 每次启动按配置文件同步：新增并基线化、移除则停用 | 配置文件**仅首次启动导入一次**（写入 `initial_seed_completed='1'`），后续重启不再覆盖 |
| KOOK 开发者后台设置 | 仅需 Bot Token 与频道发言/上传权限 | 需在后台将连接模式设为 **WebSocket**，并授予频道消息读取权限 |

> **模式切换说明**：若前期使用 Mode A，后续切换到 Mode B，SQLite 中已缓存的玩家与历史去重记录会自动沿用。

---

## 准备工作

### 1. KOOK 开发者平台配置

1. 打开 [KOOK 开发者平台](https://developer.kookapp.cn/)，创建一个应用并启用 **机器人（Bot）**。
2. 在「机器人」页面复制 **Token**，填入 `.env` 的 `KOOK_BOT_TOKEN`。
3. **连接模式**：
   - 使用 **Mode B（`interactive`）** 时，务必将机器人连接模式设置为 **WebSocket**；
   - 使用 **Mode A（`push_only`）** 时，机器人仅主动调用 KOOK HTTP REST 接口，不建立 WebSocket 连接。
4. 通过邀请链接将机器人拉入你的开黑服务器，并在目标文字频道确保机器人拥有以下权限：
   - 查看频道
   - 发送消息
   - 上传文件（发送战绩 PNG 必须）
   - 读取消息历史 / 接收消息（Mode B 必需）
5. 获取 **频道 ID（`KOOK_CHANNEL_ID`）**：在 KOOK 客户端「设置 → 高级设置」中开启**开发者模式**，右键目标文字频道 → **复制 ID**。
6. （可选，仅 Mode B 限制管理员指令时）右键管理员头像 → **复制 ID**，填入 `ADMIN_KOOK_IDS`（多个用英文逗号分隔）。

### 2. 获取 PUBG Developer API Key

1. 访问 [PUBG Developer Portal](https://developer.pubg.com/) 注册账号并创建应用，即可获得免费个人开发者 API Key。
2. 将 Key 填入 `.env` 的 `PUBG_API_KEY`。
3. 确认平台 `PUBG_PLATFORM`（默认 `steam`，支持 `steam` / `kakao` / `xbox` / `psn`）。
   - 免费 Key 对 `/players` 限流 **10 次/分钟**（机器人自动 10 人分批并限速），`/matches` 与 Telemetry CDN 下载不计入限额。

---

## 快速部署（Docker Compose）

### 第 1 步：准备环境变量

```bash
cp .env.example .env
```

编辑 `.env`，至少填写以下必填项：

```env
KOOK_BOT_TOKEN=你的_KOOK_Bot_Token
KOOK_CHANNEL_ID=你的目标文字频道_ID
PUBG_API_KEY=你的_PUBG_API_Key

# 选择运行模式：push_only（Mode A）或 interactive（Mode B）
INTERACTION_MODE=push_only
PUBG_PLATFORM=steam
```

### 第 2 步：配置初始监控玩家名单

支持两种方式，**若 `data/players.json` 存在则优先读取文件，忽略 `SEED_PLAYERS`**：

#### 方式 1：挂载 `data/players.json`（推荐，支持备注名与混合平台）

```bash
cp data/players.example.json data/players.json
```

编辑 `data/players.json`：

```json
[
  {
    "pubgName": "Ares_Sniper98k",
    "displayName": "阿强",
    "platform": "steam"
  },
  {
    "pubgName": "LaoWang_Medic",
    "displayName": "老王"
  }
]
```

- `pubgName`：游戏内 PUBG ID（区分大小写）；
- `displayName`：可选，战绩图上显示的中文好友备注；
- `platform`：可选，省略时继承 `PUBG_PLATFORM`。

#### 方式 2：使用 `.env` 中的 `SEED_PLAYERS`

适合简单名单，支持逗号分隔或 JSON 数组：

```env
# 逗号分隔
SEED_PLAYERS=Ares_Sniper98k,LaoWang_Medic

# 或 JSON 数组（可带备注名）
# SEED_PLAYERS=[{"pubgName":"Ares_Sniper98k","displayName":"阿强"}]
```

> - **Mode A**：修改 `data/players.json` 后执行 `docker compose restart`；修改 `.env`（含 `SEED_PLAYERS`）后需执行 `docker compose up -d` 重新加载环境变量（也可直接执行 `docker compose up -d --force-recreate` 确保两者变更均立即生效）。已有玩家的 `account_id` 会直接复用 SQLite 缓存，不会重复消耗 PUBG 名称查询额度。
> - **Mode B**：名单只在空库首次启动时导入一次；之后请直接在 KOOK 频道中使用 `!pubg add` / `bind` / `remove` 管理。

### 第 3 步：启动容器

```bash
docker compose up -d --build
```

查看运行日志：

```bash
docker compose logs -f
```

常用运维命令：

```bash
# 仅修改 data/players.json 后重启容器同步名单（restart 不会重新读取 .env）
docker compose restart

# 修改 .env（含 SEED_PLAYERS 等环境变量）后重新加载生效
docker compose up -d

# 通用重载：无论修改了 .env 还是 data/players.json，均强制重建并生效
docker compose up -d --force-recreate

# 停止并移除容器（保留 ./data 中的 SQLite 数据）
docker compose down
```

> **提示**：`docker-compose.yml` 已启用 `init: true` 以自动回收 Chromium 子进程，并将 `./data` 挂载到容器 `/app/data` 持久化 SQLite 数据库与 `players.json`。若宿主机 `./data` 目录权限受限，请确保容器内 UID `1000`（`node` 用户）对该目录具备读写权限（如 `chown -R 1000:1000 ./data`）。

---

## 可选网络代理（`PUBG_HTTP_PROXY`）

如果部署在国内服务器，直连 KOOK（`www.kookapp.cn`）顺畅但访问 PUBG API（`api.pubg.com`）或 Telemetry CDN 较慢，可在 `.env` 中配置代理：

```env
# Docker Compose 部署（代理运行在宿主机上）：使用 host.docker.internal 或宿主机局域网 IP
PUBG_HTTP_PROXY=http://host.docker.internal:7890
# 或填写宿主机局域网 IP，例如：
# PUBG_HTTP_PROXY=http://192.168.1.10:7890

# 仅本机直接运行 npm run dev / npm start（非 Docker）时，才可使用 127.0.0.1：
# PUBG_HTTP_PROXY=http://127.0.0.1:7890
```

- **Docker 桥接网络注意事项**：在默认的 Docker bridge 容器内，`127.0.0.1` 指向的是**容器自身**而非宿主机代理，直接填写 `http://127.0.0.1:7890` 会导致连接被拒绝。`docker-compose.yml` 已内置 `extra_hosts: ["host.docker.internal:host-gateway"]`，在 Linux / macOS / Windows Docker 中均可直接填写 `http://host.docker.internal:<端口>`（或宿主机局域网 IP），同时请确保宿主机代理已开启允许局域网连接（如 `allow-lan: true` 并放行对应端口）。
- 该代理**仅作用于 PUBG API 与 Telemetry 下载**，KOOK REST 与 WebSocket 始终直连，互不干扰。
- 当 `PUBG_HTTP_PROXY` 与 `HTTPS_PROXY` 同时存在时，优先使用 `PUBG_HTTP_PROXY`。

---

## Mode B 频道指令清单（全部 13 条）

仅在 `INTERACTION_MODE=interactive` 时生效，且仅响应 `KOOK_CHANNEL_ID` 频道内普通成员发送的消息（自动忽略其他频道、私信及 Bot 消息）：

| 指令 | 说明 | 权限 |
|---|---|---|
| `!pubg add <PUBG_ID> [备注名]` | 将玩家加入监控名单（不绑定发送者 KOOK 账号），自动基线化历史对局 | 全员 |
| `!pubg bind <PUBG_ID> [备注名]` | 将发送者本人的 KOOK 账号与该 PUBG ID 进行 1:1 绑定（未入库则顺便加入并基线化；已绑定其他号时自动迁移；已被他人绑定时拒绝抢占） | 全员 |
| `!pubg unbind` | 解除发送者本人的 KOOK 账号绑定（玩家仍保留在监控名单中） | 全员 |
| `!pubg remove <PUBG_ID>` | 将指定玩家移出监控名单（停用） | 全员 / 管理员* |
| `!pubg list` | 查看当前监控玩家列表（含备注、平台、是否绑定）及自动推送状态 | 全员 |
| `!pubg last [PUBG_ID]` | 手动拉取并推送最新一局战绩图（省略 `<PUBG_ID>` 时查询发送者绑定的账号；允许重发已推送过的对局） | 全员 |
| `!pubg today` | 立即统计当日全部已记录对局并推送「今日战况」汇总长图与表现简评 | 全员 |
| `!pubg start` | 开打时手动立即切换至高频检测模式（按 `POLL_INTERVAL_SEC`，默认 2 分钟/次；若连续 `POLL_ACTIVE_IDLE_MINUTES` 分钟无新对局结束自动恢复计划频率） | 全员 |
| `!pubg pause` | 暂停定时自动推送（持久化到 SQLite，不影响手动 `!pubg last`） | 全员 / 管理员* |
| `!pubg resume` | 恢复定时自动推送 | 全员 / 管理员* |
| `!pubg status` | 以 Markdown 富文本查看运行状态（本次运行时长、PUBG API 连通性与延迟、当前检测频率/计划档位、交互模式、自动推送状态、监控人数、已推送场数、建议模式及 AI 模型/范围/风格、上次轮询时间） | 全员 |
| `!pubg ai` | 查看当前 AI 配置，或热切换点评范围与风格并持久化到 SQLite（别名 `!pubg llm`，支持 `scope` / `style` / `reset` 及中英文简写） | 查看全员 / 修改全员或管理员* |
| `!pubg help` | 显示指令帮助说明 | 全员 |

> `*` 当 `.env` 中 `ADMIN_KOOK_IDS` 留空时，频道内所有成员均可使用全部指令；填写管理员 KOOK ID 后，`remove` / `pause` / `resume` 以及 `!pubg ai` 的修改操作（`scope` / `style` / `reset` / 简写切换）仅允许管理员执行。

---

## 分时段动态轮询计划表（`POLL_SCHEDULE`）

如果不希望全天固定 2 分钟高频轮询 PUBG API，可通过 `.env` 的 `POLL_SCHEDULE`（或挂载 `data/poll-schedule.json`，优先读取文件，参考 `data/poll-schedule.example.json`）按个人作息配置不同时间段的检测频率。

配置采用简洁的 `{"cron表达式": "检测间隔"}` JSON 映射：

- **键（Key）**：标准 5 位 cron 表达式（`分 时 日 月 周`，按 `TZ` 时区解析；周几中 `0` 和 `7` 均表示周日，也支持 `1-5`、`0,6`、`SAT,SUN` 等写法）；**每条规则从触发时间点一直生效到下一条规则开始**（天然支持跨午夜）。
- **值（Value）**：检测间隔，纯数字默认单位为**分钟**（如 `"30"` 表示 30 分钟），也支持显式后缀 `s`/`m`/`h`（如 `"120s"`、`"10m"`、`"1h"`）。
- **开黑自动/手动加速与回落**：在任意慢速时段内，只要检测到新完成的对局，或在 Mode B 频道中手动发送 `!pubg start`，Bot 都会立即切换为 `POLL_INTERVAL_SEC`（默认 `120` 秒 = 2 分钟）高频检测；若连续 `POLL_ACTIVE_IDLE_MINUTES`（默认 `26` 分钟，覆盖完整一局约 24 分钟的 PUBG 对局）没有新对局结束，则自动恢复为当前时间段的计划频率。

示例配置（`.env` 或 `data/poll-schedule.json`）：

```json
{
  "0 1 * * *": "60",
  "0 8 * * *": "30",
  "30 13 * * 1-5": "30",
  "30 13 * * 0,6": "10",
  "0 18 * * *": "5"
}
```

对应时段效果（`Asia/Shanghai`）：

| 时间段 | Cron 起点 | 慢速检测频率 |
|---|---|---|
| 凌晨 `01:00 ~ 08:00` | `0 1 * * *` | 每 60 分钟（1 小时）一次 |
| 上午 `08:00 ~ 13:30` | `0 8 * * *` | 每 30 分钟一次 |
| 周内下午 `13:30 ~ 18:00`（周一至周五） | `30 13 * * 1-5` | 每 30 分钟一次 |
| 周末下午 `13:30 ~ 18:00`（周六、周日） | `30 13 * * 0,6` | 每 10 分钟一次 |
| 晚上 `18:00 ~ 次日 01:00` | `0 18 * * *` | 每 5 分钟一次 |

> 将 `POLL_SCHEDULE` 留空且不创建 `data/poll-schedule.json` 时，退回按 `POLL_INTERVAL_SEC` 固定间隔轮询。

---

## 复盘建议引擎与 OpenAI V1 大模型中转站接入

通过 `.env` 的 `ADVICE_MODE` 控制单局战绩图与「今日战况」长图底部的复盘建议板块：

- `rules`（默认）：内置 `RuleBasedAdviceProvider` / `RuleBasedDailySummaryProvider`，基于客观战斗与生存数据生成短标签与中文建议，**零外部费用与网络延迟**。
- `off`：使用 Noop Provider，关闭建议计算并隐藏复盘板块。
- `llm`：接入支持 **OpenAI 兼容 V1 协议（`/v1/chat/completions`）** 的大模型中转站（如 OneAPI / New API / 官方兼容接口）。若中转站超时、限流、返回异常或字段校验失败，单人漏返会由规则引擎局部补齐，整体异常会自动平滑回退至内置规则引擎，**绝不阻塞战报发送**。

### 配置示例（OneAPI / New API / OpenAI V1 中转站）

```env
ADVICE_MODE=llm
# 支持填写站点根地址、/v1、/v1/、/openai/v1 或完整 /v1/chat/completions 地址
LLM_BASE_URL=https://relay.example.com/v1
LLM_API_KEY=sk-你的中转站密钥
LLM_MODEL=gpt-4o-mini

# 可选默认值（Mode B 启用后支持在 KOOK 频道热切换并持久化至 SQLite）
LLM_SCOPE=both
LLM_STYLE=balanced
# 可选补充风格提示词（最多 300 字符）
# LLM_EXTRA_PROMPT=语言简练，多肯定配合亮点
# 可选超时、重试与独立代理（LLM_HTTP_PROXY 不会继承 PUBG_HTTP_PROXY / HTTPS_PROXY）
LLM_TIMEOUT_MS=15000
LLM_MAX_RETRIES=1
# LLM_HTTP_PROXY=http://host.docker.internal:7890
```

> **安全说明**：`LLM_API_KEY` 与 `LLM_EXTRA_PROMPT` 严禁出现在日志、报错信息、启动通知及频道指令回复中；`LLM_HTTP_PROXY` 独立于 `PUBG_HTTP_PROXY` / `HTTPS_PROXY`，避免影响直连中转站。若某中转站或模型不支持 `response_format: { type: "json_object" }`（返回 `400`/`422`），客户端会自动去掉该参数重试一次。

### 频道热切换 AI 范围与风格（`!pubg ai`，别名 `!pubg llm`）

在 Mode B（`INTERACTION_MODE=interactive`）且 `ADVICE_MODE=llm` 时，修改结果会立即生效并持久化至 SQLite 现有 `bot_meta` 表（零表结构变更，重启后继续生效）：

- 查看当前设置与生效来源（`热切换` / `默认配置`）：`!pubg ai` 或 `!pubg ai status`
- 切换点评范围（支持中英文与简写）：
  - `!pubg ai scope both`（别名：`all` / `全部` / `全部点评` / `每局+每日` / `双开`，可简写 `!pubg ai 全部`）
  - `!pubg ai scope match`（别名：`single` / `每局` / `单局` / `每局点评` / `单局点评`，可简写 `!pubg ai 每局`）
  - `!pubg ai scope daily`（别名：`today` / `每日` / `日汇总` / `今日` / `每日点评` / `今日战况`，可简写 `!pubg ai 每日`）
- 切换点评风格（支持中英文与简写）：
  - `!pubg ai style tactical`（别名：`pro` / `专业` / `战术` / `专业战术`，可简写 `!pubg ai 专业战术`）
  - `!pubg ai style balanced`（别名：`normal` / `default` / `平衡` / `平衡风格` / `均衡`，可简写 `!pubg ai 平衡`）
  - `!pubg ai style roast`（别名：`fun` / `banter` / `互损` / `开黑互损` / `锐评` / `吐槽`，可简写 `!pubg ai 互损`）
- 清除覆盖恢复 `.env` 默认值：`!pubg ai reset`

> 若 `ADVICE_MODE` 未设为 `llm`，`!pubg ai` 会明确提示当前未启用 AI 模式及启用方式，不会静默伪造生效状态。

### 「今日战况」停局自动汇总

当开启 `DAILY_SUMMARY_ENABLED=true`（默认开启）时，机器人会在每局战报成功推送后自动把每位监控好友的当日数据写入 SQLite `daily_match_stats` 表（以本地时区凌晨 `06:00` 为游戏日分界，跨零点夜场自动归属同一天）：

- **自动触发时机**：在完成至少一局对局后，若连续 `POLL_ACTIVE_IDLE_MINUTES`（默认 `26` 分钟）未检测到新对局完成，判定今日开黑结束，自动汇总当日从首局到末局的全员数据（**KDA、总伤害、总治疗 HP / 药能与救援、道具拾取与使用量、道具伤害与淘汰**等）及战局轨迹，离线渲染 `960px @ 2x DPR` **「今日战况」**长图并推送到频道（含幂等水位线防重复发送；若当晚再次开黑结束后会自动更新发送全天汇总）。
- **手动查询**：在 Mode B 频道中随时可发送 `!pubg today` 立即生成并推送当日「今日战况」。

> **重要内容边界约束**：无论规则引擎还是 LLM Provider，**严禁**在提示词、规则文案或输出建议中提及、推断或暗示任何外挂、作弊、封禁相关内容，复盘建议必须严格聚焦于团队配合、交战节奏、走位转移与道具使用等客观技战术维度。

---

## 环境变量完整参考

| 变量名 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `KOOK_BOT_TOKEN` | 是 | — | KOOK 机器人 Token |
| `KOOK_CHANNEL_ID` | 是 | — | 推送战绩与监听指令的 KOOK 文字频道 ID |
| `PUBG_API_KEY` | 是 | — | PUBG Developer API Key |
| `PUBG_PLATFORM` | 否 | `steam` | 默认平台：`steam` / `kakao` / `xbox` / `psn` |
| `INTERACTION_MODE` | 否 | `push_only` | `push_only`（Mode A）或 `interactive`（Mode B） |
| `ADVICE_MODE` | 否 | `rules` | `rules`（默认规则）/ `off`（关闭）/ `llm`（OpenAI V1 中转站 + 自动回退规则） |
| `LLM_BASE_URL` | `llm` 时必填 | — | OpenAI 兼容 V1 中转站地址（`http://` 或 `https://`，自动规范化 `/v1/chat/completions`） |
| `LLM_API_KEY` | `llm` 时必填 | — | 中转站 Bearer API Key（严禁出现在日志/报错/频道回复） |
| `LLM_MODEL` | `llm` 时必填 | — | 目标模型名（如 `gpt-4o-mini`、`deepseek-chat`） |
| `LLM_SCOPE` | 否 | `both` | 默认 AI 点评范围：`both` / `match` / `daily`（可通过 `!pubg ai scope` 热切换） |
| `LLM_STYLE` | 否 | `balanced` | 默认 AI 点评风格：`balanced` / `tactical` / `roast`（可通过 `!pubg ai style` 热切换） |
| `LLM_EXTRA_PROMPT` | 否 | 空 | 追加到 System Prompt 末尾的自定义补充提示词（最多 300 字符） |
| `LLM_TIMEOUT_MS` | 否 | `15000` | 单次 LLM HTTP 请求超时毫秒数（`3000..60000`） |
| `LLM_MAX_RETRIES` | 否 | `1` | 网络错误 / 超时 / `429` / `5xx` 退避重试次数（`0..2`） |
| `LLM_HTTP_PROXY` | 否 | 空 | LLM 专用 HTTP/HTTPS 代理（**不继承** `PUBG_HTTP_PROXY` 或 `HTTPS_PROXY`） |
| `POLL_INTERVAL_SEC` | 否 | `120` | 基础轮询间隔（秒，正整数）；启用 `POLL_SCHEDULE` 时作为完局或 `!pubg start` 后的高频检测间隔 |
| `POLL_SCHEDULE` | 否 | 空 | 分时段动态检测计划表 JSON（`{"cron":"分钟"}`），留空则按 `POLL_INTERVAL_SEC` 固定轮询 |
| `POLL_SCHEDULE_FILE_PATH` | 否 | `./data/poll-schedule.json` | 计划表 JSON 文件路径（存在时优先于 `POLL_SCHEDULE`，示例见 `data/poll-schedule.example.json`） |
| `POLL_ACTIVE_IDLE_MINUTES` | 否 | `26` | 完局或 `!pubg start` 后保持高频检测、以及停局自动触发「今日战况」汇总所需的连续空闲时长（分钟，默认 26 分钟覆盖完整单局） |
| `MAX_MATCH_AGE_MINUTES` | 否 | `60` | 超过该结束时长的旧对局自动跳过（分钟） |
| `INCLUDE_IBR` | 否 | `true` | 是否播报街机「激战模式」（Intense Battle Royale，含 `ibr`/`ibr-fpp`），独立于 `INCLUDE_ARCADE`（默认开启，不会顺带放行死斗/训练场） |
| `INCLUDE_ARCADE` | 否 | `false` | 是否播报其他街机/死斗（TDM）/训练场模式 |
| `INCLUDE_CUSTOM` | 否 | `false` | 是否播报自定义房间对局 |
| `ADMIN_KOOK_IDS` | 否 | 空 | Mode B 管理员 KOOK ID（逗号分隔；空则全员可用） |
| `DB_PATH` | 否 | `./data/bot.sqlite` | SQLite 数据库文件路径 |
| `PLAYERS_FILE_PATH` | 否 | `./data/players.json` | 玩家列表 JSON 文件路径（存在时优先于 `SEED_PLAYERS`） |
| `SEED_PLAYERS` | 否 | 空 | 初始玩家名单（CSV 或 JSON 数组） |
| `PUBG_HTTP_PROXY` | 否 | 空 | PUBG API 与 Telemetry 专用 HTTP/HTTPS 代理 |
| `HTTPS_PROXY` | 否 | 空 | 备选代理（仅在 `PUBG_HTTP_PROXY` 未设置时生效） |
| `BROWSER_IDLE_TIMEOUT_SEC` | 否 | `60` | Playwright Chromium 空闲自动关闭超时（秒） |
| `TZ` | 否 | `Asia/Shanghai` | 对局结束时间、计划表时区、游戏日分界与日志显示时区（也支持 `TIMEZONE` 覆盖） |
| `LOG_LEVEL` | 否 | `info` | 日志级别：`fatal`/`error`/`warn`/`info`/`debug`/`trace`/`silent` |
| `STARTUP_NOTIFY_ENABLED` | 否 | `true` | 启动完成后是否在 `KOOK_CHANNEL_ID` 发送 Markdown 富文本上线提示 |
| `DAILY_SUMMARY_ENABLED` | 否 | `true` | 检测到打完游戏（连续空闲 `POLL_ACTIVE_IDLE_MINUTES` 分钟无新对局）后，是否自动生成并推送「今日战况」汇总长图 |
| `UPDATE_CHECK_ENABLED` | 否 | `true` | 是否开启 GitHub 仓库 `package.json` 版本自动更新检测（发现新版本后在频道提示一次并附最新 Release 链接） |
| `UPDATE_CHECK_REPO` | 否 | `Lord2333/KookPUBGBot` | 用于检测新版本的 GitHub 仓库（`owner/repo` 格式） |
| `UPDATE_CHECK_BRANCH` | 否 | `main` | 检测 `package.json` 所使用的 GitHub 分支 |
| `UPDATE_CHECK_INTERVAL_HOURS` | 否 | `6` | 定时检查新版本的间隔（小时，正整数） |

---

## 本地开发与战绩卡片预览

需要 **Node.js >= 22.0.0**。

```bash
# 安装依赖
npm install

# 安装 Playwright Chromium（若本机尚未安装系统 Chromium）
npx playwright install chromium

# 使用模拟吃鸡对局本地离线渲染战绩卡片（输出 ./preview-card.png，零网络请求）
npm run preview:card

# 单独离线预览「今日战况」汇总长图（输出 ./preview-daily-summary.png）
npm run preview:card -- --daily

# 一次离线渲染全部卡片预览（吃鸡 / 第 2 名遗憾 / 5 分钟内落地成盒 / 今日战况）
npm run preview:card -- --all

# 可选：加载 .env 中的 LLM_* 配置渲染真实 AI 点评预览图（支持与 --daily / --all 组合）
node --env-file=.env --import tsx scripts/preview-card.ts --llm
node --env-file=.env --import tsx scripts/preview-card.ts --daily --llm

# 运行 TypeScript 编译与全部测试
npm run build
npm test

# 本地热重载开发运行（自动加载项目根目录 .env 并静默 ExperimentalWarning）
npm run dev
```

执行 `npm run preview:card` 后会在项目根目录生成 `preview-card.png`（`--daily` 生成 `preview-daily-summary.png`，`--all` 还会生成 `preview-card-runner-up.png` 与 `preview-card-early-death.png`，均已加入 `.gitignore`），可直接打开检查中文字体、三级头鸡顶部特效、数值对齐、高光彩蛋与复盘建议排版效果。默认不传 `--llm` 时完全离线运行；传入 `--llm` 时读取环境变量中的 `LLM_*`（缺失则直接报错并退出非零）。

---

## 常见问题（FAQ）

- **首次启动或新增玩家后为什么没有立刻推送历史对局？**
  这是预期设计：新玩家首次进入监控时会先将其近期历史 `match_id` 标记为 `baselined`，避免过去 14 天的旧战绩刷屏。若想立刻测试发图效果，在 Mode B 中使用 `!pubg last <PUBG_ID>` 即可强制生成并推送最近一局。
- **朋友刚打完一局，多久能收到战报？**
  PUBG 官方 API 通常在整场对局结束（不是个人早退，而是整局吃鸡结算）后约 1–3 分钟入库，加上默认 120 秒轮询周期，一般在整局结束后 2–5 分钟内送达。
- **为什么战绩图底部提示「本局遥测暂不可用」？**
  当 PUBG Telemetry CDN 临时不可达、遥测缺失或单局文件超过 80 MB 安全上限时，机器人会自动降级跳过彩蛋统计，确保基础战绩图仍能正常送达。
