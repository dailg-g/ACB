# ACB — Antigravity Codex Bridge

> **Antigravity → Local OpenAI Codex CLI** zero-dependency MCP plugin for same-workspace collaboration.

[English](#english) | [中文说明](#中文说明)

---

<a id="english"></a>
## English

**ACB (Antigravity Codex Bridge)** lets **Antigravity** act as the coordinator and reviewer while dispatching bounded tasks to your locally signed-in **OpenAI Codex CLI** (`codex exec` / `codex exec resume`) in the **same workspace** — without needing a separate OpenAI API key.

### Features
- **Zero Dependencies**: Pure Node.js ESM (`node >= 18`). No `npm install` required.
- **Reuses Local Codex Auth**: Uses your existing `codex login` / Codex Desktop subscription.
- **Windows Store Codex Auto-Discovery**: Automatically finds `codex` on `PATH`, or falls back to `Get-AppxPackage OpenAI.Codex` on Windows (survives Microsoft Store updates) and `CODEX_CLI_PATH`.
- **Same-Workspace Write-Scope Locks**: Enforces `owned_paths` overlap detection so parallel jobs and the coordinator never overwrite each other.
- **Concurrency & Serial Resource Caps**: Limits total concurrent jobs (`CODEX_BRIDGE_MAX_CONCURRENT`, default `2`) and serialized heavy jobs (`serial: true`, `CODEX_BRIDGE_MAX_SERIAL`, default `1`).
- **Multi-Turn Resume**: Tracks `thread_id` automatically so you can review outputs and call `codex_resume` for targeted revisions.
- **Zero-Quota Doctor & Self-Tests**: `codex_doctor`, `dry_run: true`, and `tests/self-test.mjs` verify everything without spending tokens.

### Prerequisites
1. **Node.js >= 18**
2. **OpenAI Codex CLI** installed and signed in (`codex login` or Windows Store Codex Desktop App)

### Installation

#### Option A: Clone directly into Antigravity's plugins folder
```bash
# macOS / Linux
git clone https://github.com/dailg-g/ACB.git ~/.gemini/config/plugins/codex-bridge

# Windows (PowerShell)
git clone https://github.com/dailg-g/ACB.git "$env:USERPROFILE\.gemini\config\plugins\codex-bridge"
```

#### Option B: Clone anywhere and register the parent directory
1. Clone this repo into any folder, e.g. `~/antigravity-plugins/codex-bridge`.
2. Add the parent directory to `~/.gemini/config/plugins.json`:
```json
{
  "entries": [
    {
      "path": "/path/to/antigravity-plugins"
    }
  ]
}
```
3. Enable **ACB (Antigravity Codex Bridge)** in Antigravity Customizations.

### Configuration

Out of the box, [`mcp_config.json`](mcp_config.json) works with zero edits:
- `--data_dir=${PLUGIN_DATA}` stores job logs and state in Antigravity's plugin data folder (or OS temp dir when run standalone).
- If `CODEX_BRIDGE_DEFAULT_MODEL` is unset, `-m` is omitted so Codex uses your own `~/.codex/config.toml` default model.

You can customize behavior by adding environment variables under `mcpServers["codex-bridge"].env` in `mcp_config.json`:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `CODEX_CLI_PATH` | Auto-detected | Explicit path to `codex` / `codex.exe` (overrides `PATH` & Windows Store lookup). |
| `CODEX_HOME` | `~/.codex` | Custom Codex config/auth directory. |
| `CODEX_BRIDGE_DEFAULT_MODEL` | *(unset)* | Default model slug passed via `-m` when `model` and `task_type` map are unset. |
| `CODEX_BRIDGE_DEFAULT_EFFORT` | *(unset)* | Default `model_reasoning_effort` (`low`, `medium`, `high`, `xhigh`, `max`, `ultra`). |
| `CODEX_BRIDGE_MODEL_MAP` | `{}` | JSON map from `task_type` to model slug, e.g. `'{"design":"...","review":"..."}'`. |
| `CODEX_BRIDGE_MAX_CONCURRENT` | `2` | Maximum concurrent Codex jobs. |
| `CODEX_BRIDGE_MAX_SERIAL` | `1` | Maximum concurrent jobs marked `serial: true`. |

Example custom `mcp_config.json`:
```json
{
  "mcpServers": {
    "codex-bridge": {
      "command": "node",
      "args": [
        "${PLUGIN_ROOT}/server/index.mjs",
        "--data_dir=${PLUGIN_DATA}"
      ],
      "env": {
        "CODEX_BRIDGE_MAX_CONCURRENT": "2",
        "CODEX_BRIDGE_MAX_SERIAL": "1",
        "CODEX_BRIDGE_DEFAULT_EFFORT": "high",
        "CODEX_BRIDGE_MODEL_MAP": "{\"review\":\"o4-mini\"}"
      }
    }
  }
}
```

### MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `codex_doctor` | Zero-quota health check (`--version`, `login status`, `mcp list`, optional `check_mcp`, RAM/disk, locks). |
| `codex_run` | Dispatch a task (`prompt`, `cwd`, `owned_paths`, `sandbox`, `task_type`, `model`, `images`, `serial`, `wait`, `dry_run`). |
| `codex_resume` | Continue a previous `job_id` or `thread_id` for multi-turn revisions. |
| `codex_status` | Poll a `job_id` (returns `thread_id`, `last_message`, event count, log paths) or list recent jobs. |
| `codex_cancel` | Terminate a running job and immediately release its `owned_paths` locks. |
| `codex_locks` | Inspect active locks & concurrency counters, or clean stale dead-PID jobs (`clear_stale: true`). |

### Verification (Zero Quota)
```bash
node tests/self-test.mjs
```

---

<a id="中文说明"></a>
## 中文说明

**ACB（Antigravity Codex Bridge）** 是一个**零外部依赖**的 Antigravity MCP 插件，让 **Antigravity** 作为总控与验收端，在**同一个工作区**内安全调度本机已登录的 **OpenAI Codex CLI**（`codex exec` / `codex exec resume`）协同干活，无需额外购买 API Key。

### 核心特性
- **零依赖开箱即用**：纯 Node.js ESM（`node >= 18`），无需 `npm install`。
- **复用本机 Codex 登录态**：直接走本机 `codex login` 或 Windows 商店版 Codex Desktop 订阅额度。
- **Windows 商店版自动定位**：优先查 `PATH`，找不到时自动通过 `Get-AppxPackage OpenAI.Codex` 定位桌面版内置 `codex.exe`（商店更新后依然有效），也支持 `CODEX_CLI_PATH` 手动覆盖。
- **同工作区写锁防冲突**：强制校验 `owned_paths` 目录重叠，防止多任务并发或双方同时改写同一份文件。
- **并发与串行资源限制**：支持总并发上限（`CODEX_BRIDGE_MAX_CONCURRENT`，默认 `2`）与单路重资源串行锁（`serial: true`，`CODEX_BRIDGE_MAX_SERIAL`，默认 `1`）。
- **多轮 `resume` 返工**：自动提取并保存 `thread_id`，验收不通过时可用 `codex_resume` 让同一会话原地修改。
- **零额度体检与自测**：内置 `codex_doctor`、`dry_run: true` 与 `tests/self-test.mjs`，不消耗任何 GPT 额度即可完成全链路验证。

### 环境要求
1. **Node.js >= 18**
2. 本机已安装并登录 **OpenAI Codex CLI**（或 Microsoft Store 版 Codex Desktop）

### 安装方法

#### 方式一：直接克隆到 Antigravity 插件目录
```bash
# macOS / Linux
git clone https://github.com/dailg-g/ACB.git ~/.gemini/config/plugins/codex-bridge

# Windows (PowerShell)
git clone https://github.com/dailg-g/ACB.git "$env:USERPROFILE\.gemini\config\plugins\codex-bridge"
```

#### 方式二：克隆到任意目录并注册父目录
1. 将仓库克隆到任意目录，例如 `E:\AntigravityPlugins\codex-bridge`。
2. 在 `~/.gemini/config/plugins.json` 中加入其父目录：
```json
{
  "entries": [
    {
      "path": "E:/AntigravityPlugins"
    }
  ]
}
```
3. 在 Antigravity 的 Customizations 页面确认启用 **ACB (Antigravity Codex Bridge)**。

### 配置说明

默认 [`mcp_config.json`](mcp_config.json) 无需修改即可运行：
- `--data_dir=${PLUGIN_DATA}` 会把任务状态与日志写入 Antigravity 插件数据目录（独立运行时回退到系统临时目录）。
- 未配置 `CODEX_BRIDGE_DEFAULT_MODEL` 时默认不传 `-m`，直接沿用你本机 `~/.codex/config.toml` 的默认模型。

如需自定义模型路由、并发数或指定 `codex.exe` 路径，可在 `mcp_config.json` 的 `mcpServers["codex-bridge"].env` 中添加以下环境变量：

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CODEX_CLI_PATH` | 自动探测 | 显式指定 `codex` / `codex.exe` 路径（优先级最高）。 |
| `CODEX_HOME` | `~/.codex` | 自定义 Codex 配置与登录态目录。 |
| `CODEX_BRIDGE_DEFAULT_MODEL` | *（空）* | 未指定 `model` 且未命中路由表时使用的默认模型。 |
| `CODEX_BRIDGE_DEFAULT_EFFORT` | *（空）* | 默认推理强度（`low`、`medium`、`high`、`xhigh`、`max`、`ultra`）。 |
| `CODEX_BRIDGE_MODEL_MAP` | `{}` | 按 `task_type` 路由模型的 JSON，例如 `'{"design":"...","review":"..."}'`. |
| `CODEX_BRIDGE_MAX_CONCURRENT` | `2` | 最大总并发任务数。 |
| `CODEX_BRIDGE_MAX_SERIAL` | `1` | 标记 `serial: true` 的重资源任务最大并发数。 |

自定义配置示例（`mcp_config.json`）：
```json
{
  "mcpServers": {
    "codex-bridge": {
      "command": "node",
      "args": [
        "${PLUGIN_ROOT}/server/index.mjs",
        "--data_dir=${PLUGIN_DATA}"
      ],
      "env": {
        "CODEX_BRIDGE_MAX_CONCURRENT": "2",
        "CODEX_BRIDGE_MAX_SERIAL": "1",
        "CODEX_BRIDGE_DEFAULT_EFFORT": "high",
        "CODEX_BRIDGE_MODEL_MAP": "{\"review\":\"o4-mini\"}"
      }
    }
  }
}
```

### MCP 工具列表

| 工具名 | 用途 |
| :--- | :--- |
| `codex_doctor` | 零额度健康检查（CLI 版本、登录状态、已挂载 MCP 列表、可选 `check_mcp`、内存/磁盘、锁状态）。 |
| `codex_run` | 派发任务（支持 `prompt`、`cwd`、`owned_paths`、`sandbox`、`task_type`、`model`、`images`、`serial`、`wait`、`dry_run`）。 |
| `codex_resume` | 传入 `job_id` 或 `thread_id` 续聊返工。 |
| `codex_status` | 查询指定 `job_id` 的进度与 `last_message`，或列出最近任务。 |
| `codex_cancel` | 终止运行中的任务并立即释放 `owned_paths` 写锁。 |
| `codex_locks` | 查看当前写锁与并发计数，支持 `clear_stale: true` 清理异常残留锁。 |

### 零额度自测
```bash
node tests/self-test.mjs
```

### License
[MIT](LICENSE)
