# SeeAlpha Agent

SeeAlpha 是一个常驻的飞书社区 AI 助理框架：用 kimi-cli 作为"大脑"（大模型推理），用 lark-cli 提供飞书的 user / bot 身份收发消息，监听 SeeDAO 内部群、全量采集消息，并在被触发（如被 @）时以指定身份回应。

它把"人格"与"连接配置"完全外置：每个 agent 由一份可热重启的常驻服务驱动，加载一个 workspace（soul）作为人格，把对话与社区数据落库到本地 SQLite，按需触发回复，并内置一套面向社区的事件（轻量游戏化）系统。

## 核心特性

- **双进程协作**：kimi-cli 负责推理，lark-cli 负责飞书 user / bot 两种身份的消息收发，框架负责编排。
- **监听与采集分离**：可监听全部内部群（或指定群），全量采集消息入库；是否回复由触发策略（mention / prefix / all）单独控制。`--quiet` 静默模式照常采集但不对外回复。
- **人格（soul）系统**：人格、价值观、用户画像、协作规则都写在 `workspaces/<soul>/` 的 Markdown 里，运行时拼装为 system prompt，并注入记忆与当天日志。
- **常驻服务 + 热重启**：`serve` 以监督者方式运行，`update` 重新构建后通过信号热重启，无需手动停服。
- **本地落库**：消息、群成员同步轮次、AP 余额、错误账本等存入 `.agent/` 下的 SQLite，支持历史数据回填。
- **事件系统**：内置定时 / 手动触发的社区事件（如潜水成员提醒、欢迎入群、商店开幕等），可生成配图并 @ 相关成员，支持 `--test` 仅发给操作者本人验收。
- **自愈**：启动时自动隔离上次崩溃 / 热重启遗留的损坏会话，`doctor` 可诊断与修复。
- **MCP 接口**：附带一个 MCP server，可把能力暴露给支持 Model Context Protocol 的客户端。

## 架构概览

```
飞书群 / 私聊
    │  (lark-cli：user / bot 身份收发)
    ▼
channels (cli / feishu-user / feishu-bot)
    │
    ▼
core/agent  ── 拼装 system prompt（soul + 记忆 + 日志）
    │            │
    │            └─ kimi-cli（大脑：大模型推理）
    ▼
core/store ── 本地 SQLite（.agent/seealpha.db：消息 / 成员 / AP / 错误账本）
    │
    ├─ events（社区事件 / 游戏化）
    └─ supervisor（常驻、热重启、自愈）
```

## 目录结构

```
src/
  bin/agent.ts          命令行入口（cli / serve / update / events 等）
  channels/             接入层：cli、feishu-user、feishu-bot
  core/
    agent.ts            单个 agent 的应答流程
    configs.ts          配置加载与解析（agents / lark / kimi）
    kimi.ts kimi-session.ts   kimi-cli 调用与会话管理
    lark.ts             lark-cli 封装（收发消息、群成员、撤回等）
    store.ts db.ts      SQLite 存取
    events.ts           事件系统
    event-render.ts     事件配图渲染
    soul.ts memory.ts   人格拼装与记忆 / 日志注入
    supervisor.ts       常驻监督者与热重启
    auth.ts state.ts transcript.ts paths.ts log.ts
  tools/mcp-server.ts   MCP 服务
configs/                配置（agents.json / kimi.json / lark.example.json）
workspaces/<soul>/      人格与资源（IDENTITY / SOUL / USER / AGENTS / 资源图）
```

## 环境要求

- Node.js >= 22
- pnpm（推荐；仓库使用 pnpm 锁定依赖）
- [kimi-cli](https://github.com/) —— 作为大脑，需可在本机调用
- lark-cli —— 飞书命令行，提供 user / bot 身份：`npm i -g @larksuite/cli`，并完成登录

## 安装

```bash
pnpm install
pnpm build
```

## 配置

1. **飞书配置**：复制示例并填入你自己的真实值（该文件已被忽略，不会入库）：

   ```bash
   cp configs/lark.example.json configs/lark.json
   ```

   按需填写 `appId`、`tenantKey`、`userOpenId`、`botOpenId`、`botName`，以及 `knownInternalChats`（群别名到 `oc_` 群 id 的映射）。

2. **环境变量**：复制 `.env.example` 为 `.env`，按需填写：

   ```bash
   cp .env.example .env
   ```

   - `KIMI_BIN` / `LARK_RUN`：kimi-cli、lark-cli 的可执行路径（不在 PATH 时指定）
   - `BOT_OPEN_ID` / `OPERATOR_OPEN_ID` / `OPERATOR_NAME` / `EVENT_TARGET_CHAT_ID`：事件系统使用的身份与目标群；留空则使用代码内的占位值。

3. **agent 配置**：`configs/agents.json` 定义每个 agent 的身份（`user` / `bot`）、监听范围（`listen`）、触发策略（`trigger`）、是否采集（`capture`）、回复前缀（`replyPrefix`）等。

4. **kimi 配置**：`configs/kimi.json` 配置 kimi 可执行路径、超时、会话粒度（`per-chat` / `per-message`）、重试预算等。

5. 完成 lark-cli 登录（user / bot），确保对应 profile 处于已登录状态。

## 使用

```bash
# 本地终端 REPL，直接和 agent 对话（不接飞书，有对话记忆）
pnpm cli
pnpm cli seealpha

# 启动常驻服务（监督者，支持热重启）
pnpm agent serve
pnpm agent serve --only seealpha-user     # 只启动指定 agent
pnpm agent serve --quiet                   # 静默：照常采集，不对外回复

# 改完代码后重新构建并热重启运行中的 serve
pnpm agent update
pnpm agent update --pull                    # 先 git pull 再构建

# 查看 / 管理
pnpm agent agents                           # 列出 agent 及其身份 / 监听 / 触发
pnpm agent souls                            # 列出可用 soul
pnpm agent doctor                           # 诊断损坏会话与最近错误（--fix 修复）

# 事件系统
pnpm agent events                           # 列出已定义事件（编号 / 范围 / 排程）
pnpm agent event 1                          # 手动触发 1 号事件
pnpm agent event 1 --test                   # 仅发给操作者本人 P2P（验收用）
pnpm agent event 1 --dry-run                # 只预览不发送
pnpm agent unsend <message_id>              # 撤回一条已发送消息

# 数据
pnpm agent backfill                         # 把旧的 JSONL 采集记录迁移进 SQLite
pnpm agent daily-reset --floor 20           # 每日 AP 补底
```

开发模式可用 `pnpm dev`（tsx 直接跑源码）；MCP 服务用 `pnpm mcp`（或 `pnpm mcp:dev`）。

## 数据与隐私

以下内容默认不入库（见 `.gitignore`），请勿手动强制添加：

- `.agent/` —— 运行时目录，包含本地 SQLite 数据库、采集到的逐字记录、游标与登录状态。
- `configs/lark.json`、`configs/*.local.json` —— 含真实飞书标识符的配置（仅入库 `*.example.json`）。
- `workspaces/*/memory/`、`workspaces/*/work/` —— 运行记忆、聊天逐字记录与工作目录。
- `.env`、各类日志与构建产物。

真实的应用密钥（app_secret）由 lark-cli 在本机自行保管，不在本仓库中。

## 许可证

[MIT](./LICENSE)
