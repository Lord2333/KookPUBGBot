# KookPUBGBot

一个面向好友开黑频道的自托管 **KOOK PUBG 战绩播报机器人**。

每局 PUBG 结束后，机器人会自动生成一张高清中文战绩长图并发送到指定的 KOOK 文字频道，开黑间隙不用切出去查战绩网页，就能一起复盘、互相调侃。

## 主要功能

- **自动播报，开黑不刷屏**：自动追踪名单内好友的对局，结束后发图；多位好友同局开黑只会发送一张战报，新加入的好友也不会把历史旧战绩刷到频道里。
- **一目了然的战绩长图**：
  - **对局概览**：最终名次、吃鸡 / 惜败第二 / 落地成盒专属氛围横幅、地图、模式、对局时长与结束时间。
  - **小队数据**：伤害、击杀/助攻、击倒、救援、存活时长，高亮标注频道好友并区分路人队友。
  - **趣味高光**：按需展示手雷/爆破物、载具、平底锅等近战、弩箭击杀，以及超远狙杀、友伤和离奇阵亡（本局没触发则自动隐藏）。
  - **个人复盘建议**：结合本局表现为每位好友附上简短的风格标签与实用复盘建议（可按需关闭）。
- **两种使用模式**：
  - **纯推送模式（默认）**：配好名单即可自动发图，省心免维护。
  - **频道交互模式**：额外支持在 KOOK 频道内通过 `!pubg` 指令管理名单、绑定个人账号、手动查上一局或暂停/恢复播报。
- **轻量自托管 & 更新提醒**：支持 Docker 一键启动，普通云服务器或家用 NAS 均可长期稳定运行；检测到仓库新版本时自动在频道提醒。

## 快速开始

开始前先准备好三项信息：

1. 在 [KOOK 开发者平台](https://developer.kookapp.cn/) 创建机器人，获取 **Bot Token**，并将机器人拉入你的服务器与目标文字频道（如使用频道交互模式，请在后台开启 WebSocket 连接与读取消息权限）。
2. 在 KOOK 客户端开启开发者模式，复制目标文字频道的 **频道 ID**。
3. 在 [PUBG Developer Portal](https://developer.pubg.com/) 申请免费的 **PUBG API Key**。

克隆仓库后，在项目根目录三步启动：

1. **填写基础配置**：复制 `.env.example` 为 `.env`，填入 `KOOK_BOT_TOKEN`、`KOOK_CHANNEL_ID` 和 `PUBG_API_KEY`（如需开启频道指令，将 `INTERACTION_MODE` 改为 `interactive`；国内服务器如需代理访问 PUBG，可配置 `PUBG_HTTP_PROXY`）。
2. **添加好友名单**：复制 `data/players.example.json` 为 `data/players.json`，填入好友的 PUBG 游戏 ID 和备注名。
3. **启动机器人**：

```bash
docker compose up -d --build
```

> 更多可选配置项见 [`.env.example`](.env.example)，版本更新记录见 [`CHANGELOG.md`](CHANGELOG.md)。

## 使用 AI 协助部署

不想手动拉取代码和配置环境？直接打开你的 AI 助手（如 Claude Code、Cursor、Codex、Antigravity 等），复制下方提示词发给它，即可从拉取仓库到启动服务一站式完成部署：

```text
请帮我从 GitHub 拉取并部署 KookPUBGBot（仓库地址：https://github.com/Lord2333/KookPUBGBot.git）。请按以下步骤执行：

1. 先检查当前机器的运行环境（Git、Docker 与 Docker Compose 是否就绪）；如有缺失，先给出安装或替代方案并征求我确认。
2. 询问我希望将项目部署到哪个目录（默认当前目录下的 `KookPUBGBot`），确认后从 GitHub 克隆代码（若目标目录已是该仓库，先确认是否拉取最新更新），并确认 `data/` 目录读写权限正常。
3. 阅读仓库中的 `.env.example`、`docker-compose.yml`、`Dockerfile` 和 `data/players.example.json`，了解配置项与运行要求。
4. 依次向我收集部署所需信息（不要自行编造，也不要在日志或回复中明文回显我的密钥）：
   - KOOK Bot Token、目标文字频道 ID、PUBG API Key
   - 使用模式：纯推送模式（push_only）还是频道交互模式（interactive）
   - 初始监控的好友 PUBG ID（及可选中文备注名）
   - 当前网络是否需要为 PUBG 配置代理（注意 Docker 容器访问宿主机代理的地址写法）
5. 根据我提供的信息，在项目目录生成 `.env` 和 `data/players.json`（保留模板文件不变）。
6. 使用 Docker Compose 构建并启动服务，随后检查容器运行状态和启动日志，确认连接与初始化正常。
7. 部署完成后，向我汇报部署路径、当前运行状态、需要我在 KOOK 开发者后台确认的权限设置，以及后续更新代码、修改名单和重启服务的常用命令。
```

## 频道常用指令

> 仅在开启「频道交互模式」后生效。

| 指令 | 说明 |
| --- | --- |
| `!pubg add <PUBG_ID> [备注名]` | 将好友加入监控名单 |
| `!pubg bind <PUBG_ID> [备注名]` | 将自己的 KOOK 账号与该 PUBG ID 绑定（支持 `!pubg unbind` 解绑） |
| `!pubg remove <PUBG_ID>` | 将玩家移出监控名单 |
| `!pubg list` | 查看当前监控名单与推送状态 |
| `!pubg last [PUBG_ID]` | 手动查询并推送最新一局战绩图（已绑定后可省略 ID） |
| `!pubg pause` / `!pubg resume` | 暂停或恢复自动推送 |
| `!pubg status` | 查看机器人当前运行状态 |
| `!pubg help` | 查看指令帮助 |

## 温馨提示

- **为什么打完没有秒推？** PUBG 官方数据通常在整局游戏完全结算后约 1–3 分钟才可查询，战报一般会在整局结束后 2–5 分钟内送达频道。
- **默认播报哪些模式？** 默认播报常规、排位、休闲大逃杀与街机「激战模式」，死斗、训练场与自定义房间默认忽略（可在 `.env` 中调整）。

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
