# DSH PRO

> **English**: DSH PRO adds a task panel to chat.deepseek.com. It sends tasks to a loopback bridge and runs DeepSeek Harness (`dsh --profile headless`) in the selected workspace. The panel shows the user's tasks and the final replies.

在 DeepSeek 页面右下角打开 **DSH PRO**，选中工作区后提交任务。模型通过 DeepSeek Harness 理解上下文，文件读取、搜索、修改和验证由 dsh 执行。对话区只显示任务和最终答复。执行状态显示在输入框上方。网页自带的输入框继续用于普通聊天。

```
chat.deepseek.com
  └─ DSH PRO 扩展面板（任务输入、最终答复）
        ↓  http://127.0.0.1:8765  （Bearer token）
     桥接服务 bridge/server.js（纯 Node 内置模块，零依赖）
        ├─ 10 个本地工具（tree/read/write/edit/search/bash/git_status/git_diff/handoff/log）
        └─ 会话：任务落盘 .dsh-pro/ → dsh headless 执行 → 提取最终答复
```

## 一次性安装（约 5 分钟）

1. **配对**：右键 `scripts\pair.ps1` →「使用 PowerShell 运行」（或终端里 `powershell -ExecutionPolicy Bypass -File "D:\DSH PRO\scripts\pair.ps1"`）。
   它会生成随机 token 写入 `bridge\config.json`，**自动复制到剪贴板**，并启动桥接服务。
2. **装扩展**：Edge 打开 `edge://extensions`（Chrome 是 `chrome://extensions`）→ 开启「开发人员模式」→「加载解压缩的扩展」→ 选择 `D:\DSH PRO\extension`。
3. **配对扩展**：打开 [DeepSeek](https://chat.deepseek.com)，点右下角 **DSH PRO**。在「桥接设置」里粘贴 token，点「连接」。看到「就绪」后即可提交任务。

从旧版升级时，等运行中的任务完成后重启桥接，再在扩展管理页重新加载 DSH PRO 并刷新网页。原有配对 token 可继续使用。

## 日常使用

1. 双击 `scripts\start-dsh-pro.cmd` 启动桥接（已在运行则跳过）。
2. 在 **DSH PRO 面板**里选择工作区并输入任务。按 Enter 发送，Shift + Enter 换行。
   - 「列出工作区根目录结构」
   - 「读 harness-desktop/main.js 前 30 行，解释启动流程」
   - 「先给出修复计划，等我确认后再改」
   - 「只审查当前 Git 改动，列出可能的回归和对应文件行号」
3. 运行中可以保留下一条草稿，或点击「停止」。刷新网页后，面板会恢复当前工作区的本地对话和任务状态。发送结果未确认时，点「确认上次提交」会沿用原任务标识。
4. 同一对话可继续追问，dsh 会收到近期任务和最终答复作为背景。点击「新对话」可开始独立任务。

## 本地桥接工具（10 个）

| 工具 | 说明 | 参数 |
|---|---|---|
| dsh_tree | 目录树（跳过 node_modules/.git） | path?, depth?=3 |
| dsh_read | 读文本文件片段（1-based 行，**带行号输出**，返回 sha256） | path, offset?=1, limit?=200 |
| dsh_write | 写文件（整文件覆盖，自动建父目录） | path, content, expectedSha256? |
| dsh_edit | 唯一匹配精确替换（expectedSha256 可防陈旧内容误改） | path, oldText, newText, expectedSha256? |
| dsh_search | 内容搜索（纯文本或正则） | query, path?, regex?, maxResults?=50 |
| dsh_bash | 安全白名单命令 | command, timeoutMs?=20000 |
| dsh_git_status | git status porcelain | path? |
| dsh_git_diff | git diff（超大自动落盘） | path?, staged?, maxBytes?=48000 |
| dsh_handoff | 计划交给 dsh headless 执行 | planText, workspace?, taskNote? |
| dsh_log | 读执行日志尾部（每次工具调用自动记录） | lines?=100 |

这些是供本地集成调用的桥接工具。所有路径都是**工作区相对路径**。超 24KB 的结果落盘到 `.dsh-pro/outputs/`，可用 `dsh_read` 分段读。

## 执行日志

桥接工具调用会追加事件到 `<工作区>/.dsh-pro/logs/execution-log.jsonl`。面板任务的状态和执行记录保存在工作区的 `.dsh-pro` 下。中间输出由本地执行器和桥接记录，页面只接收最终答复或简短失败说明。

## 安全模型

- 桥接只绑 `127.0.0.1:8765`，扩展与桥接用 64 位随机 token 配对。
- **工作区白名单**：默认 `D:\DeepSeek Harness`、`D:\HiSpark_Studio`（在 `bridge\config.json` 的 allowedRoots 增删，改后重启桥接）。路径逃逸（`..`）、符号链接穿出、`.git/`、`node_modules/`、密钥/凭据文件（`.env*`、`*.pem`、`*.key`、`*credential*`…）一律拦截。
- 桥接工具的命令白名单和文件确认规则适用于直接调用 `/tool` 的本地集成。面板任务的文件、命令和网络权限由 dsh headless 配置控制。
- 审计日志：`bridge\audit.jsonl`；每次 handoff 落盘 `<工作区>\.dsh-pro\`（plans/agent-status.md/execution-log.jsonl/runs/）。

## 执行环境

- dsh 需要已配置的 headless profile 和有效的模型登录。模型服务及数据传输遵循该配置。
- 同一个工作区建议只运行一个写入任务，避免多个执行器同时修改同一批文件。

## 开发验证

```powershell
node --test
```
