# nekcode

**中文** | [English](README.en.md) | [用户手册](https://deepdarkpaw.github.io/nekcode/)

nekcode（命令名 `nek`）是一个运行在终端里的编程助手，基于 [pi](https://github.com/earendil-works/pi) 二次开发。它可以读代码、跑命令、改文件，并在此基础上增加了：

- **Plan 模式**：先调研、写计划，确认后再动手。
- **Todo 列表**：任务进度固定显示在输入框上方。
- **子代理（subagent）**：内置可写 `generalPurpose` 和只读 `explorer`，默认继承当前模型，可前台或后台运行，可由模型或 Esc 停止；支持自行添加类型。
- **结构化搜索 `ast_grep`**、Cursor 风格的分块读文件、Claude Code 风格的精确替换编辑。
- **MCP 服务器**和按需加载工具的 `tool_search`。
- **`web_search`** 联网搜索，默认使用 Tavily（需 API key），也可显式选择 Exa。
- **崩溃后续跑**：每一步都写入会话数据库（SQLite），进程被杀掉后用 `nek -c` 重新打开，中断的回合会接着跑完。见 [Durable 会话](packages/coding-agent/docs/durable-sessions.md)。

## 一键安装

直接运行下面的命令即可。已有的 Git 和 Node.js 会复用；缺少时脚本会自动安装。Linux 可能需要 `sudo`，macOS 可能需要确认 Apple 的安装提示。

**Linux / macOS**

```bash
curl -fsSL https://raw.githubusercontent.com/deepdarkpaw/nekcode/nek/scripts/install.sh | bash
```

**Windows（PowerShell）**

```powershell
irm https://raw.githubusercontent.com/deepdarkpaw/nekcode/nek/scripts/install.ps1 | iex
```

安装脚本会依次：

1. 检查 Git、Node.js、npm 的版本；
2. 下载源码（Linux/macOS 放在 `~/.local/share/nekcode`，Windows 放在 `%LOCALAPPDATA%\nekcode`），默认取最新的正式版本（`nek-v*` 标签，见[更新](#更新)）；
3. 安装依赖，生成内置的模型列表；
4. 创建 `nek` 命令（Linux/macOS 放在 `~/.local/bin`；Windows 放在 `%LOCALAPPDATA%\nekcode\bin`，并自动加入 PATH）；
5. 准备好搜索工具 fd、rg、ast-grep（见[搜索工具](#搜索工具)）。

装好后打开一个新终端，验证：

```bash
nek --version
```

> 上述方式直接从源码运行，不需要本机编译。如果脚本提示安装目录不在 PATH 里，按提示把那一行加入 `~/.bashrc` 或 `~/.zshrc`。

### 预编译压缩包

也可在 [GitHub Releases](https://github.com/deepdarkpaw/nekcode/releases) 的 Assets 中选择对应系统与架构的 `nek-*.zip`（Windows）或 `nek-*.tar.gz`（Linux/macOS）。下载后可使用同一页面的 `SHA256SUMS` 校验，再**完整解压整个目录**并运行其中的 `nek.exe` 或 `nek`。这些是便携包，不是 MSI/图形安装程序，不会自动修改 PATH；搜索工具需另行准备。预发布版本需展开对应的 prerelease 页面，构建完成后才会出现 Assets。

## 更新

```bash
nek --version          # 例如 nek 0.1.0 (pi 1.0.2)：nek 自己的版本，括号里是基于的 pi 版本
nek update --check     # 只检查，不改任何文件
nek update             # 更新到所选通道的最新版本
```

有两个更新通道：

| 通道 | 跟踪 | 说明 |
|---|---|---|
| `stable`（默认） | 最新的 `nek-v*` 发布标签 | 正式版本 |
| `dev` | `nek` 分支最新提交 | 开发中的代码，更新更快 |

用 `nek update --channel dev`（或 `stable`）切换通道，选择会保存在全局设置 `updateChannel` 中；`--check` 不会保存。

预发布使用独立的 `nek-beta-v*` 标签，不进入 `stable`。尝鲜可切换到 `dev`，它持续跟踪 `nek` 分支，不会固定在某个 beta 标签。

- `nek update --check` 只通过 `git ls-remote` 访问源码仓库的 `origin`，不调用 GitHub API。退出码：`0` 没有更新，`2` 有更新，`1` 无法检查。
- nek 启动时不会自动检查更新。
- `nek update` 会以原来的安装选项重新运行安装脚本，这些选项保存在源码目录的 `.nek-install-state.json` 中。只有依赖变化时才会重新安装依赖。
- 再运行一次一键安装命令也能更新。
- 已打开的 nek 会话需要退出后重新运行，才会用上新版本。

如果你改过安装目录里的源码，或者在里面有自己的提交，脚本会停下并提示，不会覆盖你的改动。

## 开始使用

进入项目目录，运行 `nek`：

```bash
cd /path/to/project
nek
```

第一次使用需要选模型。在 nek 里输入 `/login`，选择服务商，按提示登录或填入 API key；之后用 `/model` 切换模型。自定义接口（如 OpenAI 兼容的中转地址）写在 `~/.nek/agent/models.json`，见 [模型与服务商](packages/coding-agent/docs/models.md)。

常用操作：

| 操作 | 说明 |
|---|---|
| `/plan <需求>` | 进入 Plan 模式，先出计划再实现 |
| `alt+m` | 在 Agent 和 Plan 模式之间切换 |
| `/model` | 切换模型 |
| `/todos` | 查看 todo 列表 |
| `/subagents` | 查看和管理子代理 |
| `/mcp` | 查看 MCP 服务器状态 |
| `nek -c` | 继续当前目录最近的会话 |
| `nek -p "问题"` | 非交互模式，直接输出结果 |

## 界面

nek 默认以全屏模式运行，对话记录由 nek 自己滚动：

- `PageUp` / `PageDown` 翻页，`Home` / `End` 跳到开头或最新消息，也可以用鼠标滚轮。
- 在 tmux 里使用鼠标滚轮需要先 `set -g mouse on`；键盘翻页始终可用。见 [tmux](packages/coding-agent/docs/tmux.md)。
- 想用终端自己的滚动条和回滚记录，可以用 `nek --tui-mode regular`，或在 `/settings` 里把 TUI mode 改成 regular。

Plan 模式写完计划后，完整计划会出现在对话记录里，可以像普通消息一样滚动查看；输入框位置只保留"实现 / 新会话实现 / 继续规划 / 退出 Plan"几个选项。

**OpenTUI 界面（实验性）**：`nek --ui opentui` 启动一个基于 [OpenTUI](https://opentui.com) 的新界面，原来的界面不受影响。它和 agent 运行在同一个 Bun 进程里，功能与原界面对齐：全部斜杠命令、选择器、会话树、`/login`、`/settings`、扩展界面、Plan 审批，以及全屏和 regular 两种模式（`--tui-mode regular`）。外观上使用分层背景、圆角对话框和弱化的次要文字。需要 [Bun](https://bun.sh) 1.3 或更高版本；运行安装脚本前设置 `NEK_INSTALL_BUN=1` 可以自动安装 Bun。用法和已知限制见 [OpenTUI 前端](packages/coding-agent/docs/opentui.md)，逐项对齐清单见 [PARITY.md](packages/opentui/PARITY.md)。

## 搜索工具

nek 的部分功能依赖三个外部命令行工具：

| 工具 | 用于 |
|---|---|
| [fd](https://github.com/sharkdp/fd) | `find` 查找文件 |
| [ripgrep](https://github.com/BurntSushi/ripgrep)（`rg`） | `grep` 搜索文本 |
| [ast-grep](https://ast-grep.github.io/) | `ast_grep` 结构化搜索、`read` 读大文件时的代码大纲 |

nek 按以下顺序查找它们：

1. `~/.nek/agent/bin/`（Windows 为 `%USERPROFILE%\.nek\agent\bin\`）；
2. 系统 PATH（Debian/Ubuntu 上的 `fdfind` 也能识别）；
3. 都找不到时，自动从 GitHub 下载到第 1 个目录。

安装脚本会提前执行这一步，并逐个运行 `--version` 确认能用，所以第一次使用时不用再等下载。之后想重新检查，可以在安装目录运行：

```bash
node --import ./packages/coding-agent/src/experimental/source-resolver.ts scripts/setup-tools.ts
```

**Linux 上的 ast-grep**：自动下载的版本需要系统有 `unzip`（用来解压），并且 glibc 不低于 2.34（Ubuntu 22.04+、Debian 12+、RHEL 9+）。在更老的系统或 Alpine 上请自己安装，例如 `npm install -g @ast-grep/cli`；只要 `ast-grep` 在 PATH 里，nek 就会直接使用。

**离线环境**：设置 `NEK_OFFLINE=1` 后 nek 不会尝试下载，请提前用系统包管理器装好这三个工具。

### 联网搜索认证

`web_search` 默认调用 Tavily 官方 API。设置 `TAVILY_API_KEY` 环境变量，或在 `~/.nek/agent/settings.json` 中配置：

```json
{
  "webSearch": {
    "provider": "tavily",
    "apiKey": "$TAVILY_API_KEY",
    "numResults": 8
  }
}
```

未配置 Tavily key 时会明确报错，不会自动切换服务。`apiKey` 也支持字面值和 `!command`，只在搜索时解析；密钥通过请求头发送，不写入 URL。要使用 Exa，必须设置 `"provider": "exa"`；可选 `"apiKey": "$EXA_API_KEY"`，不配置 key 时使用 Exa 的免 key 限额。详见 [搜索设置](packages/coding-agent/docs/settings.md#web-search)。

## 安装选项

运行安装脚本前设置这些环境变量，可以改变默认行为：

| 变量 | 作用 | 默认值 |
|---|---|---|
| `NEK_INSTALL_DIR` | 源码目录 | `~/.local/share/nekcode` / `%LOCALAPPDATA%\nekcode` |
| `NEK_BIN_DIR` | `nek` 命令所在目录 | `~/.local/bin` / `%LOCALAPPDATA%\nekcode\bin` |
| `NEK_CHANNEL` | 更新通道：`stable` 或 `dev` | `stable` |
| `NEK_BRANCH` | `dev` 通道跟踪的分支 | `nek` |
| `NEK_REPO_URL` | 仓库地址（例如换成镜像） | `https://github.com/deepdarkpaw/nekcode.git` |
| `NEK_SKIP_TOOLS=1` | 跳过 fd / rg / ast-grep 的准备 | 不跳过 |
| `NEK_INSTALL_BUN=1` | 没有 Bun 时自动安装（OpenTUI 界面需要） | 不安装 |

例如：

```bash
curl -fsSL https://raw.githubusercontent.com/deepdarkpaw/nekcode/nek/scripts/install.sh | NEK_INSTALL_DIR=~/src/nekcode bash
```

```powershell
$env:NEK_INSTALL_DIR = 'D:\tools\nekcode'; irm https://raw.githubusercontent.com/deepdarkpaw/nekcode/nek/scripts/install.ps1 | iex
```

## 卸载

删除源码目录和 `nek` 命令即可：

- Linux/macOS：`rm -rf ~/.local/share/nekcode ~/.local/bin/nek`
- Windows：删除 `%LOCALAPPDATA%\nekcode`，并从用户环境变量 PATH 中移除 `%LOCALAPPDATA%\nekcode\bin`

`~/.nek/` 里保存着设置、登录凭据和历史会话，需要彻底清除时再手动删除。

## 配置文件

公共仓库只提供通用默认值和示例，不附带个人配置或凭据。`settings.json` 不存在或为 `{}` 时使用应用默认值。个人指令、settings 和自定义子代理留在本机 `~/.nek/agent/`；仓库的 `AGENTS.md` 是通用开发说明，本地覆盖可写入被忽略的 `AGENTS.override.md`。

| 位置 | 内容 |
|---|---|
| `~/.nek/agent/settings.json` | 全局设置 |
| `~/.nek/agent/models.json` | 自定义服务商和模型 |
| `~/.nek/agent/auth.json` | 登录凭据（不要外传） |
| `~/.nek/agent/mcp.json` | MCP 服务器，见 [MCP](packages/coding-agent/docs/mcp.md) |
| `~/.nek/agent/agents/*.md` | 自定义子代理类型 |
| `~/.nek/agent/AGENTS.md` | 对所有项目生效的指令 |
| 项目里的 `.nek/` | 项目级设置、计划（`.nek/plans/`）、子代理 |
| 项目里的 `AGENTS.md` | 项目级指令 |

更多文档：

- [nekcode 特有功能](packages/coding-agent/docs/nek.md)：Plan 模式、子代理、工具列表
- [完整文档目录](packages/coding-agent/docs/index.md)：设置、会话、快捷键、扩展 API
- [安全说明](packages/coding-agent/docs/security.md)

## 安全

nek 以启动它的用户的权限运行，可以读写文件、执行命令，执行工具前不会逐个确认。"项目信任"只决定是否加载项目里的配置，它不是沙箱。处理不可信的代码或无人值守运行时，请放在容器或其他沙箱里。

## 参与开发

```bash
git clone https://github.com/deepdarkpaw/nekcode.git
cd nekcode
npm ci --ignore-scripts
npm run hydrate:model-data   # 生成内置模型列表
npm run check                # 类型检查和代码格式
./test.sh                    # 运行不需要联网的测试
./nek-test.sh                # 用当前源码运行 nek
```

代码规范见 [AGENTS.md](AGENTS.md) 和 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可证

MIT
