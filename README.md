# dsh-trae-api (Trae Local API)

将本机已登录的 AI 产品（Trae CN / SOLO、WPS 灵犀、WorkBuddy、TeleAgent）的**积分/额度与可用模型**，统一转化为本地 OpenAI/Anthropic 兼容 API 服务，让 Claude Code、Cursor、Cline、Windsurf 等第三方 AI 编程工具直接调用各上游的底层模型（GLM、DeepSeek、Qwen、Kimi、MiniMax、Doubao 等）。

本项目是一个 **DeepSeek Harness (DSH) 插件**，安装后随 `dsh` 启动自动运行代理服务；也可以独立运行。

## 原理

1. 本机已安装并登录 Trae Work CN（或 TRAE SOLO CN / Trae SG / TRAE SOLO）
2. 脚本自动从本地 `storage.json` 中解密认证 Token
3. 启动本地 Express 服务器，提供 OpenAI/Anthropic 兼容的 API 端点
4. 第三方 Agent 将请求发送到本地服务器，本地服务器转发到 Trae 上游 API
5. **消耗的是 Trae 的积分，无需额外付费**

## 支持的 Trae 版本

| 版本 | IDE 名称 | 上游端点 |
|------|----------|----------|
| `cn` | Trae CN 国内版 | `trae-api-cn.mchost.guru` |
| `solo` | TRAE SOLO CN 独立部署版 | `trae-api-cn.mchost.guru` |
| `sg` | Trae 国际版 | `a0ai-api-sg.byteintlapi.com` |
| `solo-sg` | TRAE SOLO 国际版 | `a0ai-api-sg.byteintlapi.com` |

## 支持的模型来源

模型 ID 用 `provider/model` 命名空间区分，例如 `trae/Doubao-Seed-2.1-Pro`、`lingxi/GLM-5.4`。不带前缀时走默认 adapter。

| Provider | 前缀 | 凭据来源 | 模型目录 |
|----------|------|----------|----------|
| Trae CN / SOLO | `trae` | `storage.json` 自动解密 | 实时 `batch_get_detail_param`（当前 37 个，含新模型） |
| WPS 灵犀 | `lingxi` | 本机 `wps_sid` cookie | app-server `model/list`（16 个） |
| WorkBuddy | `workbuddy` | WBIPC 命名管道（桌面端登录态） | 产品配置快照（30 个可用） |
| TeleAgent | `teleagent` | 本地 `token.json` | `model-catalog.json`（6 个） |

> 各上游客户端需保持运行并已登录；`/v1/models` 会聚合所有已就绪上游的实时模型列表。

## 思考等级

调用时可以指定思考强度，网关会按各上游模型实际支持的档位自动映射（例如 `low→light`、`max→extra_high`）：

**OpenAI 兼容接口**

```json
{
  "model": "trae/deepseek-v4.1-flash",
  "reasoning_effort": "max",
  "messages": [{"role": "user", "content": "..."}]
}
```

**Anthropic 兼容接口**

```json
{
  "model": "trae/deepseek-v4.1-flash",
  "thinking": {"type": "enabled", "budget_tokens": 8192},
  "messages": [{"role": "user", "content": "..."}]
}
```

支持 `low` / `medium` / `high` / `max`（也接受 `light`、`extra_high`）；未指定时使用上游模型默认档位。

## 功能

- 自动解密四版本认证数据，无需手动配置 Token
- 多上游聚合：Trae、灵犀、WorkBuddy、TeleAgent 共用一套端点，按 `provider/model` 路由
- 模型目录全部实时读取，不使用硬编码表
- 提供 OpenAI (`/v1/chat/completions`) 和 Anthropic (`/v1/messages`) 兼容接口
- 支持 OpenAI Responses API (`/v1/responses`)
- Token 过期自动刷新，自动保存到 `.env`
- 支持流式输出 (SSE)
- 支持思考等级：OpenAI `reasoning_effort`、Anthropic `thinking`、Responses `reasoning.effort`
- 支持工具调用：Anthropic `tool_use` 与 OpenAI `tool_calls`（流式/非流式）
- 完整支持 Claude Code 工具调用
- 3 级 API 端点回退机制
- 上下文窗口自动截断，避免超出 Token 限制

## 前置条件

- **Node.js >= 18**（内置 `fetch` 支持）
- **已安装并登录**以下任一 Trae IDE：Trae CN、TRAE SOLO CN、Trae（国际版）、TRAE SOLO（国际版）

## 快速开始

### 方式 A：作为 DSH 插件安装（推荐）

```bash
# 安装到 web profile
dsh plugin --profile web add dsh-trae-api
# 重启 dsh 使插件生效
dsh web
```

插件启动后，代理服务自动运行在 `http://localhost:9220`。

卸载：
```bash
dsh plugin --profile web remove dsh-trae-api
```

### 方式 B：独立运行

```bash
npm install
start.bat    # Windows 一键启动
```

首次运行会自动从本机 Trae IDE 的 `storage.json` 解密认证数据并保存到 `.env`，之后直接读取 `.env` 启动。

### 连接第三方 Agent

**Claude Code：**
```powershell
$env:ANTHROPIC_BASE_URL = "http://localhost:9220"
$env:ANTHROPIC_API_KEY = "trae-local-api"
claude
```

**Cursor / Cline / Windsurf：** 配置 OpenAI Compatible Provider，Base URL 为 `http://localhost:9220/v1`，API Key 为 `trae-local-api`。

**Python (OpenAI SDK)：**
```python
from openai import OpenAI
client = OpenAI(base_url="http://localhost:9220/v1", api_key="trae-local-api")
response = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Hello!"}],
    stream=True
)
```

## API 接口

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/v1/status` | 服务状态 |
| GET | `/v1/models` | 聚合所有已就绪上游的模型（ID 带 `provider/` 前缀） |
| GET | `/v1/credits` | 各上游积分/额度汇总 |
| POST | `/v1/chat/completions` | OpenAI 格式对话 |
| POST | `/v1/messages` | Anthropic 格式对话 |
| POST | `/v1/messages/count_tokens` | 估算 Token 数 |
| POST | `/v1/responses` | OpenAI Responses API |

## 环境变量

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `TRAE_EDITION` | Trae 版本 (cn/solo/sg/solo-sg) | cn |
| `API_KEY` | 本服务的 API Key | trae-local-api |
| `PORT` | 监听端口 | 9220 |
| `HOST` | 监听地址 | 127.0.0.1 |
| `MAX_CONTEXT_TOKENS` | 最大上下文 Token 数 | 200000 |

> 完整环境变量列表见 `.env.example`

## 注意事项

- 本工具仅在你**已经拥有对应上游积分/额度**的情况下有效，本质上是将其 API 额度通过本地代理暴露为标准接口
- 默认仅监听 `127.0.0.1`，局域网与公网无法访问
- 默认启用 API Key 鉴权（默认值 `trae-local-api`，建议修改）
- 请勿将 `.env` 文件提交到版本控制（已在 `.gitignore` 中忽略）
- 灵犀、WorkBuddy、TeleAgent 需要对应客户端保持运行并已登录；客户端退出后对应模型会返回 503
- WorkBuddy 会拒绝带有第三方客户端身份标识的系统提示词；网关会自动改写 system 消息中的相关标识后再转发
- 部分 Trae 模型（如 glm-5.4、qwen4-max）需要更高套餐，调用时上游会返回 `code 1005: {"plan":5}`
- 工具调用依赖模型按 `<tool_call>...</tool_call>` 格式输出；网关会把该格式转换为 OpenAI `tool_calls` 或 Anthropic `tool_use`，模型偶尔格式不规范时会尽量兼容，但不保证所有模型都稳定遵循

## 免责声明

本工具仅供学习和研究使用。使用本工具调用 Trae API 所产生的费用和合规问题由用户自行承担。请遵守 Trae 平台的使用条款。

## License

MIT
