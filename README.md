# Feishu Codex Agent

一个纯净版飞书到 Codex 的交互宿主，用于让用户在飞书群、话题或私聊里通过机器人和 Codex 对话。

## 功能边界

- 监听飞书消息事件。
- 按群、发送人、机器人 mention 策略过滤消息。
- 支持飞书 `p2p/private` 私聊直接触发，不要求群白名单或 @ 机器人。
- 为每个飞书会话维护一个 Codex thread。
- 启动并连接 `codex app-server`。
- 将飞书消息整理为 Codex turn 输入。
- 将飞书图片消息和卡片图片作为 Codex `localImage` 输入附件。
- 将 Codex final answer 回帖到飞书。
- 支持 Codex 发起的补充输入请求。
- 通过 `lark_cli_bridge` 暴露完整 `lark-cli` 能力。

本工程只包含飞书消息到 Codex 对话的通用宿主能力，不内置任何特定领域知识或外部检索逻辑。

## 目录

- `src/adapters/feishu/`：飞书事件接收、消息解析、过滤和回帖。
- `src/host/`：Codex app-server 连接、会话编排、session 持久化。
- `src/capability_profiles/`：运行能力上限，目前默认 `feishu_basic`。
- `src/modes/`：交互模式，目前默认 `feishu_assistant`。
- `src/orchestration/`：补充输入和 MCP 审批策略。
- `src/domain/reply/`：飞书回帖渲染与降级。
- `config/feishu_agent.json`：本地运行配置。

## 配置

启动前至少需要填写：

- `feishuAdapter.botMentionIds`
- 群聊/话题群使用时填写 `feishuAdapter.allowedChatIds`
- 私聊-only 使用时 `allowedChatIds` 可以保持空数组
- 如需允许特定 bot/user 消息，填写 `allowedBotSenderIds` / `allowedSenderIds`

内部默认策略是通用飞书转发模式、Codex 能力完全开放、`lark-cli` 子命令不限制。飞书只负责消息转发，实际能力由 Codex 侧配置决定。

## 文档

- [策划使用说明](docs/planner-guide.md)：给日常使用者阅读，说明在哪里使用、什么时候需要 @、如何保持上下文、能发送什么以及安全提醒。
- [技术部署手册](docs/deployment-guide.md)：给交付、运维或 AI 部署助手阅读，说明 Windows/macOS 环境、Codex CLI、lark-cli、飞书开放平台、配置项、启动、自启、排障和安全边界。

## 启动

```bash
npm start
```

等价于：

```bash
node ./src/main.mjs --config ./config/feishu_agent.json
```

Windows 前台脚本：

```powershell
npm run start:win
```

macOS 前台脚本：

```bash
npm run start:mac
```

后台服务的状态检查和停止：

```powershell
npm run status:win
npm run stop:win
```

```bash
npm run status:mac
npm run stop:mac
```

## 验证

```bash
npm test
npm run check
npm run check:audit
```

正式部署、重新部署和 CI 使用 `npm ci` 安装依赖；只有开发阶段新增、删除或升级依赖时才使用 `npm install`。

## 运行产物

- 日志目录：`logs`
- 运行状态：`logs/runtime-status.json`
- 会话快照：`logs/session-state.json`

这些文件是本地运行产物，不应提交为场景配置。
