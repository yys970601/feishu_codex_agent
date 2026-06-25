# Feishu Codex Agent 技术部署手册

本文档面向交付、运维、项目管理员，以及协助部署的 AI 工具。普通策划日常使用请优先阅读 `docs/planner-guide.md`。

系统目标是把飞书当作消息通道，真正的 AI 会话、工具调用、文件读写和飞书能力调用都交给 Codex 侧处理。

## 0. 文档使用方式

### 适用对象

- 普通策划：阅读 `docs/planner-guide.md`，不需要阅读本文档全文。
- 交付/运维同学：阅读本文档，按步骤完成本机环境、飞书机器人、配置、启动、自启和排障。
- AI 部署助手：先读取本文档的“部署输入清单”和“首次部署步骤”，再按当前机器实际环境执行命令。

### AI 部署助手提示词

如果策划要让 AI 工具协助部署，可以把仓库和本文档交给 AI，并使用以下提示词：

```text
请作为 Feishu Codex Agent 的部署助手，先阅读 README.md、docs/planner-guide.md、docs/deployment-guide.md、config/feishu_agent.json、package.json 和 scripts 目录。目标是在当前 Windows 或 macOS 机器上完成部署验证。请不要打印、保存或传播任何密钥、token、密码、证书、Cookie 或生产数据库连接信息。优先确认 Node.js、Codex CLI、lark-cli、飞书事件订阅、config/feishu_agent.json、启动脚本、日志目录和 npm test。遇到需要用户提供飞书 app、chat_id、bot mention id 或账号授权时，只说明需要用户在本机完成，不要编造值。
```

### 部署输入清单

开始部署前，至少准备：

- 一台 Windows 或 macOS 机器。
- 可用的 Node.js/npm。
- 可登录的 Codex CLI。
- 已安装并授权的 `lark-cli`。
- 飞书机器人或应用。
- 需要接入的群聊 `chat_id`，或确认只做私聊。
- 机器人 `botMentionIds`，即从`飞书开放平台`的应用凭证中获取`App ID`。
- 可选：允许使用者的 `allowedSenderIds`。
- Codex 工作目录 `codexHost.cwd`。

### 从空机器到可使用的完整流程

如果部署人员或 AI 工具从一台新机器开始，按这个顺序执行：

1. 安装 Node.js LTS，并确认 `node --version`、`npm --version` 可用。
2. 安装并登录 Codex CLI，确认 `codex doctor --summary` 和 `codex app-server --help` 可用。
3. 安装并初始化 `lark-cli`，完成飞书应用配置和 `auth login --recommend` 授权。
4. 在飞书开放平台确认机器人能力、消息事件订阅和所需权限已经发布生效。
5. 获取并填写 `config/feishu_agent.json`：`botMentionIds`、群聊 `allowedChatIds`、可选 `allowedSenderIds`、`codexHost.cwd`。
6. 在仓库根目录执行 `npm ci` 和 `npm run check`。
7. 先前台启动服务，确认飞书消息能触发回复。
8. 再注册后台自启服务。
9. 使用状态脚本确认服务运行。
10. 把 `docs/planner-guide.md` 交给策划作为日常使用说明。

### 服务脚本速查

| 操作 | Windows | macOS |
|---|---|---|
| 前台启动 | `.\scripts\windows\start_feishu_agent.ps1` | `./scripts/mac/start_feishu_agent.sh` |
| 前台预览 | `.\scripts\windows\start_feishu_agent.ps1 -DryRun` | `./scripts/mac/start_feishu_agent.sh --dry-run` |
| 后台注册并启动 | `.\scripts\windows\register_feishu_agent_task.ps1 -RunNow` | `./scripts/mac/install_launch_agent.sh --run-now` |
| 查看状态 | `.\scripts\windows\status_feishu_agent.ps1` | `./scripts/mac/status_feishu_agent.sh` |
| 停止后台服务 | `.\scripts\windows\stop_feishu_agent.ps1` | `./scripts/mac/stop_feishu_agent.sh` |
| 移除后台服务 | Windows 任务计划程序中删除 `FeishuCodexAgent` | `./scripts/mac/install_launch_agent.sh --unload` |

前台启动时，停止方式是回到运行服务的终端按 `Ctrl+C`。停止脚本只管理后台服务。

## 1. 系统角色

### Feishu Codex Agent

本仓库里的 Node.js 服务。它负责：

- 监听飞书机器人收到的消息。
- 把飞书消息整理成 Codex 的一轮输入。
- 为每个飞书会话维护一个 Codex thread。
- 启动并连接 `codex app-server`。
- 把 Codex 的 final answer 回发到飞书。
- 把 `lark-cli` 暴露给 Codex，让 Codex 可以在会话中操作飞书文档、消息、日程、任务等。

### Codex CLI / codex app-server

Codex CLI 是 OpenAI 的本地编码/自动化 Agent。`codex app-server` 是 Codex CLI 的本地 JSON-RPC 服务模式，本系统通过它创建 thread、发起 turn、接收 Codex 输出和工具事件。

当前系统启动的形式类似：

```powershell
codex app-server --listen ws://127.0.0.1:<port>
```

系统会自动分配端口并启动，不需要策划手动执行这条命令。

### lark-cli

`lark-cli` 是飞书/Lark 官方 CLI 工具。本系统里有两种用途：

- 基础收发消息：服务用 `lark-cli event +subscribe` 监听机器人消息，用 `lark-cli im +messages-reply` 回帖。
- Codex 飞书工具能力：通过 `lark_cli_bridge` MCP server，让 Codex 可以执行任意 `lark-cli` 命令。

当前实现依赖 `lark-cli` 做飞书收发。如果未来改成飞书 OpenAPI SDK 或 HTTP webhook server，可以替换掉这一层。

## 2. 前置环境

### Windows / macOS 终端

Windows 推荐使用 PowerShell 7；macOS 推荐使用系统 Terminal 或 iTerm2，默认 shell 用 `zsh` 或 `bash` 均可。

Windows 检查 PowerShell 版本：

```powershell
$PSVersionTable.PSVersion
```

如果机器上同时存在 Windows PowerShell 5.1 和 PowerShell 7，建议用 `pwsh` 运行安装、启动和排错命令。

macOS 检查 shell 和处理器架构：

```bash
echo "$SHELL"
uname -m
```

### Node.js / npm

本项目和两个 CLI 都依赖 Node.js/npm 生态。

如果机器没有 Node.js，推荐安装当前 LTS 版本。本项目声明的最低运行版本是 Node.js 20。

- Windows：优先从 Node.js 官网下载安装包；也可以使用 `winget install OpenJS.NodeJS.LTS`。
- macOS：优先从 Node.js 官网下载安装包；如果机器已有 Homebrew，也可以使用 `brew install node`。

安装完成后重新打开终端，再检查版本。

检查：

Windows:

```powershell
node --version
npm --version
```

macOS:

```bash
node --version
npm --version
```

建议使用当前 LTS 版本的 Node.js。部署或排障时记录实际版本，后续升级才能区分运行时变化和项目回归。

### npm registry

正式部署前先确认 npm registry。项目锁文件不应意外绑定个人镜像；如果团队统一使用内网源，需要在项目级 `.npmrc` 和本文档中明确。

Windows:

```powershell
npm config get registry
```

macOS:

```bash
npm config get registry
```

如果要使用 npm 官方 registry，可在本次安装命令上显式指定：

```bash
npm ci --registry=https://registry.npmjs.org/
```

`npm audit` 需要 registry 支持安全审计接口；如果当前 registry 不支持，使用项目内 `npm run check:audit`，该命令会显式访问 npm 官方 registry。

### 版本矩阵

每次正式交付、升级或回滚前，记录实际验证版本。不要只写“当前 LTS”。

| 组件 | 要求或本次验证值 | 记录方式 |
| --- | --- | --- |
| Node.js | `>=20`；本仓库当前验证过 `v20.19.5` | `node --version` |
| npm | 本仓库当前验证过 `10.8.2` | `npm --version` |
| npm registry | 确认是否为 npm 官方源或团队指定源 | `npm config get registry` |
| Codex CLI | 填写实际输出 | `codex --version` |
| lark-cli | 填写实际输出 | `lark-cli --version` 或 `lark-cli --help` |
| Windows/macOS | 填写系统版本 | Windows 设置或 `sw_vers` |

### Codex CLI

安装方式以 OpenAI 官方文档为准。当前常见方式如下。

Windows:

```powershell
npm install -g @openai/codex
```

macOS:

```bash
curl -fsSL https://chatgpt.com/codex/install.sh | sh
```

如果团队统一使用 npm 安装，macOS 也可以使用：

```bash
npm install -g @openai/codex
```

安装后检查：

```bash
codex --version
codex --help
codex app-server --help
codex doctor --summary
```

首次使用需要登录：

```bash
codex login
```

也可以直接运行 `codex`，按终端提示登录。登录方式可以是支持 Codex 的 ChatGPT 账号，也可以按公司要求配置 API key。

登录成功后再执行：

```bash
codex doctor --summary
codex app-server --help
```

这两条通过后，再继续部署本服务。

### lark-cli

安装方式以 larksuite/cli 官方文档为准。常见安装方式：

Windows:

```powershell
npx @larksuite/cli@latest install
```

macOS:

```bash
npx @larksuite/cli@latest install
```

检查：

```bash
lark-cli --help
lark-cli doctor
```

如果 PowerShell 执行策略阻止 `.ps1` shim，可改用：

```powershell
lark-cli.cmd --help
lark-cli.cmd doctor
```

macOS 如果后台自启后找不到 `codex` 或 `lark-cli`，可以设置环境变量：

```bash
export CODEX_CLI_PATH="$(command -v codex)"
export LARK_CLI_PATH="$(command -v lark-cli)"
```

也可以把这两个变量写入 `~/.zshrc`，或在 launchd plist 中补充 EnvironmentVariables。

## 3. 飞书开放平台准备

需要一个飞书/Lark 应用或机器人，至少完成这些准备：

1. 创建应用并启用机器人能力。
2. 将机器人加入需要服务的群聊，或允许用户私聊机器人。
3. 配置事件订阅，使机器人能收到 `im.message.receive_v1`。
4. 给应用开通消息读取、消息发送，以及后续 Codex 需要使用的文档、日程、任务、云空间等权限。
5. 发布/生效应用权限。

具体权限范围取决于你希望 Codex 能做什么。当前系统默认放开 Codex 侧能力，因此飞书权限越大，Codex 可执行的飞书操作范围也越大。

## 4. lark-cli 初始化和登录

### 初始化应用配置

```powershell
lark-cli config init --new
```

该命令会引导绑定飞书应用。按提示在浏览器完成授权或应用配置。如果由 AI 工具协助部署，它应把命令输出里的授权 URL 交给用户，由用户在浏览器中完成，不要让 AI 工具记录 app secret、token 或密码。

查看配置：

```powershell
lark-cli config show
```

### 登录授权

推荐先使用官方推荐权限登录：

```powershell
lark-cli auth login --recommend
```

如果由 AI 工具协助部署，同样让用户在浏览器中完成授权。后续某个命令提示缺少 scope 时，再按提示补充授权。

检查状态：

```powershell
lark-cli auth status
lark-cli auth list
lark-cli auth scopes
lark-cli doctor
```

### 身份说明

`lark-cli` 支持 `--as user` 和 `--as bot`。

- 本系统监听和回帖默认使用 bot 身份。
- Codex 通过 `lark_cli_bridge` 调用飞书命令时，可以显式传 `--as user` 或 `--as bot`。
- 对用户直接给出的 doc/wiki/sheet/base/slides URL 或 token，优先用 `--as bot` 读取；共享给应用或 bot 可见的文档不应要求用户 OAuth。
- 查询“我最近写了哪些文档”、个人云空间/云盘列表、日历、邮箱等用户个人资源时，才优先用 `--as user`。
- 只有在 bot 身份失败，且错误明确指向用户资源或缺少用户授权 scope 时，才发起 `auth login --scope ...`。
- 权限判断以 `lark-cli schema`、命令错误中的 `permission_violations`、`console_url` 和 `hint` 为准。

## 5. 获取飞书配置 ID

### 获取群聊 chat_id

可以通过群名搜索：

```powershell
lark-cli im +chat-search --query "群名称" --as bot
```

也可以用 user 身份查看可见群：

```powershell
lark-cli im +chat-list --as user
```

把目标群的 `chat_id` 填到 `feishuAdapter.allowedChatIds`。

### 私聊机器人

系统不要求必须在群聊使用。私聊也可以支持，前提是：

- 私聊机器人产生的消息事件能被 `lark-cli event +subscribe` 收到。
- 事件中能带出 `chat_type=p2p` 或 `chat_type=private`。私聊不要求加入 `feishuAdapter.allowedChatIds`。

如果不知道私聊 `chat_id`，可以先给机器人发一条消息，再查看服务日志里的 accepted/ignored event，或使用 `lark-cli im +chat-messages-list --user-id <用户ID> --as bot` 让 CLI 解析 P2P chat。

### 获取 bot mention id

`feishuAdapter.botMentionIds` 当前仍是必填项。群聊中用于识别 `@机器人`，私聊中通常不实际依赖它，但配置仍需要填写。

来源可以是：

- 飞书事件中的 mention id。
- 机器人 open_id。
- 通过联系人/应用配置查询得到的机器人 id。

### 获取用户 ID

如需限制只有特定策划可用，可填 `allowedSenderIds`。先搜索用户：

```powershell
lark-cli contact +search-user --query "姓名或邮箱" --as user
```

把返回的 open_id 填入 `allowedSenderIds`。

如果不填 `allowedSenderIds`，群聊中允许 `allowedChatIds` 内所有用户触发，私聊中允许能私聊机器人的用户触发。

## 6. config/feishu_agent.json 配置说明

配置文件路径：

```text
config/feishu_agent.json
```

### feishuAdapter

```json
"feishuAdapter": {
  "allowedChatIds": [],
  "allowedSenderIds": [],
  "allowedBotSenderIds": [],
  "botMentionIds": [],
  "selfSenderIds": [],
  "acceptWithoutMentionMessageTypes": ["interactive", "merge_forward"],
  "replyMode": "reply_in_thread"
}
```

字段说明：

- `allowedChatIds`：允许机器人响应的群聊 chat_id。仅私聊使用时可以为空；私聊 `p2p/private` 事件不受该白名单限制。
- `allowedSenderIds`：可选。允许触发机器人的用户 open_id 白名单。为空表示不限制用户。
- `allowedBotSenderIds`：可选。允许其他 bot 消息触发本机器人时填写。
- `botMentionIds`：必须填写。机器人被 @ 时的 mention id 或 open_id。
- `selfSenderIds`：本机器人自己的 sender id，用于避免处理自己发出的消息。
- `acceptWithoutMentionMessageTypes`：群聊中允许不 @ 机器人也触发的消息类型。建议默认只保留 `interactive` 和 `merge_forward`，用于卡片和合并转发这类更明确的处理入口。
- `replyMode`：`reply_in_thread` 表示在消息线程内回复；`main_chat` 表示回主会话。

### codexHost

```json
"codexHost": {
  "cwd": ".",
  "model": "gpt-5.5",
  "reasoningEffort": "medium"
}
```

字段说明：

- `cwd`：Codex 工作目录。默认 `.` 表示仓库根目录。
- `model`：Codex 使用的模型。建议按当前公司 Codex 可用模型调整。
- `reasoningEffort`：推理强度，常用 `medium`。更复杂任务可改 `high`。

### policy

```json
"policy": {
  "shellToolEnabled": true,
  "sandbox": "danger-full-access",
  "approvalPolicy": "never",
  "allowedMcpServers": ["*"],
  "autoApproveMcpServers": ["*"]
}
```

当前交付目标是“飞书只做消息转发，能力由 Codex 侧决定”，所以默认完全放开。建议保持默认值，除非工程或安全侧明确要求切换到更受限的运行策略。

含义：

- `shellToolEnabled: true`：允许 Codex 使用 shell。
- `sandbox: "danger-full-access"`：Codex 不受仓库工作区限制。
- `approvalPolicy: "never"`：不向飞书用户发起本地执行审批。
- `allowedMcpServers: ["*"]`：允许所有 MCP server。
- `autoApproveMcpServers: ["*"]`：自动批准 MCP server 调用。

注意：这意味着机器人拥有很强的本机和飞书操作能力。交付给策划使用时，应优先通过飞书群/私聊范围、账号权限和机器隔离控制风险。如果要修改这些字段，需要同步验证 Codex app-server、MCP、shell 和飞书命令调用链路，避免出现“配置看似收紧但实际能力边界不完整”的误解。

### replySafety

```json
"replySafety": {
  "sensitiveWordsFile": "./sensitive_words.json"
}
```

可选敏感词替换文件。文件不存在时不会报错。

### 固化默认项

为了降低策划配置成本，系统已内置这些默认行为，无需在 `feishu_agent.json` 中填写：

- 使用通用飞书转发模式和完全开放的 Codex 能力档位。
- 私聊 `p2p/private` 始终不要求 @。
- 不启用飞书消息轮询补偿，仅使用事件订阅作为主链路。
- Codex 单轮和补充输入等待时间使用交付默认值。
- `lark-cli` bridge 默认开启，默认身份为 `auto`，不限制子命令；单次命令 stdout/stderr 默认最多捕获 2MB，避免异常大输出占用过多内存。
- 日志和会话快照默认写入仓库 `logs` 目录。
- 会话默认空闲 6 小时后释放。
- 图片缓存默认写入 `runtime/image-cache`，服务启动时会清理超过 7 天未更新的缓存文件，运行期间默认每 6 小时再次清理。
- 日志写入前会统一脱敏常见 token、secret、password、cookie、authorization、API key 等字段和值形态。
- 不启用多模式路由，所有会话都使用通用飞书助手模式。

### 常驻运行治理

系统默认启用以下保护，不需要策划额外配置：

- 订阅事件会对同一 `messageId` 做处理中去重，避免飞书事件重复推送时并发进入同一轮处理。
- 所有基础飞书 `lark-cli` 调用都有超时和输出捕获上限；Codex 侧通过 bridge 调用 `lark-cli` 也有同样的输出捕获上限。
- Session 快照只保留未过期的空闲会话；服务重启后不会恢复已经失效的等待补充输入状态。
- 图片缓存会在启动时和运行期间按 TTL 清理，避免长期运行后缓存无限增长。
- 日志仍会包含 message id、chat id、会话状态和必要预览，方便排障；不要把运行机器暴露给无关人员。

## 7. 首次部署步骤

以下命令默认在仓库根目录执行：

```powershell
cd D:\Code\feishu_codex_agent
```

### 安装项目依赖

Windows:

```powershell
npm ci
```

macOS:

```bash
npm ci
chmod +x ./scripts/mac/start_feishu_agent.sh ./scripts/mac/install_launch_agent.sh ./scripts/mac/status_feishu_agent.sh ./scripts/mac/stop_feishu_agent.sh
```

只有开发阶段新增、删除或升级依赖时才使用 `npm install`。正式部署、重新部署和 CI 都使用 `npm ci`，让 `package-lock.json` 成为唯一依赖树来源。

### 检查 Codex

```bash
codex --version
codex doctor --summary
codex app-server --help
```

如未登录：

```bash
codex login
```

### 检查 lark-cli

```bash
lark-cli --help
lark-cli doctor
lark-cli auth status
```

如未初始化：

```bash
lark-cli config init --new
lark-cli auth login --recommend
lark-cli doctor
```

### 填写 feishu_agent.json

至少填写 `botMentionIds`。如果要在群聊或话题群使用，还需要填写 `allowedChatIds`：

```json
"allowedChatIds": ["oc_xxx"],
"botMentionIds": ["ou_xxx"]
```

如果只通过私聊使用，`allowedChatIds` 可以保持空数组；私聊仍建议通过 `allowedSenderIds` 限制使用者。

如需限制使用者：

```json
"allowedSenderIds": ["ou_user_xxx"]
```

### 运行测试

```bash
npm run check
```

发布前建议再执行：

```bash
npm run check:audit
```

### 启动服务

建议首次部署先前台启动，能在当前终端直接看到失败原因。

Windows:

```powershell
.\scripts\windows\start_feishu_agent.ps1 -DryRun
.\scripts\windows\start_feishu_agent.ps1
```

macOS:

```bash
./scripts/mac/start_feishu_agent.sh --dry-run
./scripts/mac/start_feishu_agent.sh
```

也可以使用 npm：

```bash
npm start
```

等价于跨平台 Node 命令：

```bash
node ./src/main.mjs --config ./config/feishu_agent.json
```

前台启动成功后，在飞书私聊或配置好的群聊中发送测试消息。验证完成后，在服务终端按 `Ctrl+C` 停止前台服务，再注册后台自启。

## 8. 注册开机自启

### Windows 计划任务

仓库提供了 PowerShell 脚本：

```powershell
.\scripts\windows\register_feishu_agent_task.ps1 -RunNow
```

仅预览将注册的任务：

```powershell
.\scripts\windows\register_feishu_agent_task.ps1 -WhatIf
```

手动启动脚本：

```powershell
.\scripts\windows\start_feishu_agent.ps1
```

预览启动参数：

```powershell
.\scripts\windows\start_feishu_agent.ps1 -DryRun
```

也可以通过 npm 脚本前台启动：

```powershell
npm run start:win
```

查看后台服务状态：

```powershell
.\scripts\windows\status_feishu_agent.ps1
npm run status:win
```

停止后台服务，但保留计划任务：

```powershell
.\scripts\windows\stop_feishu_agent.ps1
npm run stop:win
```

### macOS launchd

前台启动：

```bash
./scripts/mac/start_feishu_agent.sh
```

预览启动参数：

```bash
./scripts/mac/start_feishu_agent.sh --dry-run
```

注册为当前用户的 launchd 服务并立即启动：

```bash
./scripts/mac/install_launch_agent.sh --run-now
```

移除 launchd 服务：

```bash
./scripts/mac/install_launch_agent.sh --unload
```

也可以通过 npm 脚本前台启动：

```bash
npm run start:mac
```

查看后台服务状态：

```bash
./scripts/mac/status_feishu_agent.sh
npm run status:mac
```

停止后台服务，但保留 plist 文件：

```bash
./scripts/mac/stop_feishu_agent.sh
npm run stop:mac
```

再次启动后台服务：

```bash
./scripts/mac/install_launch_agent.sh --run-now
```

## 9. 日常验收清单

### 基础命令

```powershell
npm test
codex doctor --summary
lark-cli doctor
lark-cli auth status
```

### 服务状态

Windows:

```powershell
.\scripts\windows\status_feishu_agent.ps1
```

macOS:

```bash
./scripts/mac/status_feishu_agent.sh
```

状态脚本会输出后台服务注册/加载状态、`logs/runtime-status.json`、最新日志文件和匹配到的 Node.js 服务进程。它不会修改服务状态。

### 飞书消息链路

1. 在配置的群或私聊里发送一条消息。
2. 检查机器人是否回复。
3. 检查 `logs/runtime-status.json` 是否存在且更新时间正常。
4. 如果没有回复，先看 `logs` 目录下最新日志。

### lark-cli 事件链路

可以临时运行：

```powershell
lark-cli event +subscribe --event-types im.message.receive_v1 --compact --quiet --as bot
```

然后给机器人发消息，观察是否有 NDJSON 输出。验证完成后按 `Ctrl+C` 停止，避免和正式服务抢事件。

注意：不要同时运行多个长期 `event +subscribe` 实例。官方帮助里提示 `--force` 会绕过单实例锁，可能导致事件被多个连接随机拆分。

### lark-cli 回帖链路

用已有消息 ID 测试：

```powershell
lark-cli im +messages-reply --as bot --message-id om_xxx --text "测试回复" --reply-in-thread
```

### Codex app-server 链路

服务启动时会自动启动 `codex app-server`。如果要单独验证命令存在：

```powershell
codex app-server --listen ws://127.0.0.1:4500
```

再开一个终端可用：

```powershell
codex --remote ws://127.0.0.1:4500
```

正式运行时不需要手动启动这个测试 server。

## 10. 升级和回滚

### 升级步骤

1. 记录当前 Git commit、Node.js、npm、Codex CLI、lark-cli 和系统版本。
2. 确认 `config/feishu_agent.json`、`config/sensitive_words.json` 和运行机器上的 CLI 登录状态不需要被覆盖。
3. 停止后台服务，确认状态脚本显示服务已停止。
4. 更新代码到目标 commit。
5. 执行 `npm ci`。
6. 执行 `npm run check`。
7. 执行 `npm run check:audit`，确认没有 high 级别审计项。
8. 前台启动一次，完成飞书私聊或受控群聊验收。
9. 再注册或启动后台服务，并用状态脚本确认运行状态。

### 回滚步骤

1. 停止后台服务。
2. 切回升级前记录的 Git commit。
3. 执行 `npm ci`。
4. 执行 `npm run check`。
5. 前台启动并完成最小链路验收。
6. 再恢复后台服务。

如果升级后出现会话恢复异常，优先检查 `logs/session-state.json`。Session 快照采用原子写入，但不恢复已经失效的等待补充输入状态。

## 11. 群聊和私聊行为确认

日常使用说明已经拆分到 `docs/planner-guide.md`。这里保留部署验收所需的行为确认。

### 群聊验收

- 机器人必须加入目标群。
- 群的 `chat_id` 必须在 `allowedChatIds`。
- 默认情况下，群聊文本、富文本和图片消息需要 @ 机器人。
- `acceptWithoutMentionMessageTypes` 中列出的消息类型可以不 @ 机器人。默认 `interactive`、`merge_forward` 可免 @，适合互动卡片和合并转发消息。
- 图片会作为 Codex 的 `localImage` 输入附件传递；卡片 body 内的图片也会按通用图片处理。
- 推荐群内使用 `reply_in_thread`，避免刷屏。

### 私聊验收

- 私聊不需要改代码，当前架构支持。
- 私聊 `p2p/private` 不要求 `chat_id` 在 `allowedChatIds`。
- 私聊不要求 @ 机器人。
- 私聊文本和图片消息都可以直接触发，仍会受 `allowedSenderIds`、`allowedBotSenderIds`、`selfSenderIds` 约束。
- 如果私聊没有稳定 thread/root 字段，系统可能按每条消息创建新 Codex thread。需要用真实私聊事件确认字段。

## 12. 常见问题

### `feishuAdapter.botMentionIds is required`

没有配置机器人 mention id/open_id。即使私聊不依赖 @，当前配置仍要求填写。

### PowerShell 里 `lark-cli` 无法运行

可能是 `.ps1` shim 被执行策略阻止。改用：

```powershell
lark-cli.cmd doctor
```

或使用 PowerShell 7。

### macOS 后台服务找不到 `node` / `codex` / `lark-cli`

launchd 不会读取你的交互式 shell 配置。先确认前台命令可用：

```bash
./scripts/mac/start_feishu_agent.sh --dry-run
```

如果 dry run 里 PATH 不包含 CLI 所在目录，可以：

- 使用 Homebrew 默认路径 `/opt/homebrew/bin` 或 `/usr/local/bin` 安装 CLI。
- 如果 `node` 不在 PATH 里，设置 `NODE_BIN=/absolute/path/to/node`。
- 在启动前设置 `CODEX_CLI_PATH` / `LARK_CLI_PATH`。
- 修改 `~/Library/LaunchAgents/com.feishu.codex.agent.plist` 的 `EnvironmentVariables.PATH` 后重新加载。

### 机器人收不到消息

检查：

- 机器人是否在目标群或可被私聊。
- 飞书应用是否订阅 `im.message.receive_v1`。
- 群聊场景下，`allowedChatIds` 是否填了正确 `chat_id`。
- 私聊场景下，事件里是否带 `chat_type=p2p/private`。
- 是否有另一个 `event +subscribe` 实例占用事件。
- `lark-cli event +subscribe --event-types im.message.receive_v1 --compact --quiet --as bot` 是否能看到事件。

### 机器人能收到但不回复

检查：

- `allowedSenderIds` 是否把当前用户排除了。
- `senderType` 是否不是 `user`。
- 群聊场景下，是否没有 @ 机器人，且消息类型不在 `acceptWithoutMentionMessageTypes`。
- 如果是图片消息，确认已包含 `image`，并确认 lark-cli 具备图片资源下载权限。
- 日志中是否出现飞书审核拦截。

### Codex 没有响应或超时

检查：

```powershell
codex doctor --summary
codex app-server --help
```

再检查：

- `codexHost.model` 是否是当前账号可用模型。
- 网络是否能访问 Codex 后端。
- 日志中是否出现 `turn timed out` 或 Codex app-server 连接失败。
- 日志中是否有 `Codex host connection attempt failed`。

### Codex 无法操作飞书

检查：

- `allowedMcpServers` 是否包含 `"*"` 或 `"lark_cli_bridge"`。
- `autoApproveMcpServers` 是否包含 `"*"` 或 `"lark_cli_bridge"`。
- 系统默认会开启 `lark-cli` bridge；如果仍无法调用，优先检查 Codex app-server 启动日志里是否注册了 `lark_cli_bridge`。
- `lark-cli auth status` 是否正常。
- 具体命令是否缺少飞书 scope。

### lark-cli 命令缺少权限

先查看当前权限：

```powershell
lark-cli auth status
lark-cli auth scopes
```

再按需要重新登录：

```powershell
lark-cli auth login --recommend
```

如果仍缺少特定权限，用命令报错中的 scope 或 `lark-cli schema` 查询后补充授权。

## 13. 安全边界

当前默认策略是完全开放：

- Codex 可以使用 shell。
- Codex 使用 `danger-full-access`。
- MCP server 默认全允许、全自动批准。
- Codex 可以通过 `lark_cli_bridge` 执行任意 `lark-cli` 子命令。

这符合“飞书只是消息转发媒介”的目标，但它不是生产安全沙箱。capability 配置用于向 Codex app-server 声明运行能力，不构成宿主级安全沙箱；`policy` 字段描述的是 Codex 侧执行权限，不应被理解为完整的安全隔离层。当前代码会做日志脱敏、输出限制、事件去重、缓存 TTL 等运行保护，但这些保护不能替代机器、账号和飞书权限隔离。

因此必须通过外部方式控制风险：

- 使用专门机器，或专门 Windows/macOS 系统用户运行服务。
- 使用独立飞书机器人和最小必要飞书权限。
- 优先私聊或小范围群使用。
- 不要把机器人加入无关大群。
- 不要把生产敏感配置、密钥、数据库权限暴露给运行机器。
- 定期检查 `logs` 和飞书应用权限。
- 修改 `policy` 前先确认 Codex app-server、MCP、shell 和 `lark-cli` 的实际行为，并完成端到端验证。

## 14. 参考资料

- Node.js 下载：https://nodejs.org/
- OpenAI Codex CLI 官方文档：https://developers.openai.com/codex/cli
- OpenAI Codex CLI 参数参考：https://developers.openai.com/codex/cli/reference
- OpenAI Codex app-server 协议说明：https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md
- lark-cli 官方仓库：https://github.com/larksuite/cli
- 飞书开放平台文档：https://open.feishu.cn/document/
