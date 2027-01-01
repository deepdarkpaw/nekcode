# nekcode coding agent

nekcode is an extensible terminal coding agent. The CLI is installed as `nek`, stores user data under `~/.nek/agent`, and uses `.nek/` for trusted project resources.

It provides file inspection, search, shell execution, deterministic editing, session persistence, multiple model providers, plan mode, todo tracking, and bounded subagents. The built-in `nek` extension also provides `ast_grep`, Cursor-style read output, and Claude Code-style edit semantics.

The published npm package identifier remains `@earendil-works/pi-coding-agent` so that the existing workspace dependency graph and package distribution remain usable. This does not change the application name or command.

## Install

nekcode is not published to the npm registry. The registry package `@earendil-works/pi-coding-agent` is upstream pi and installs the `pi` command, not `nek`. Use the install script instead (Git and Node.js 22.19 or newer required; run it again to update):

```bash
# Linux / macOS
curl -fsSL https://raw.githubusercontent.com/deepdarkpaw/nekcode/nek/scripts/install.sh | bash
```

```powershell
# Windows PowerShell
irm https://raw.githubusercontent.com/deepdarkpaw/nekcode/nek/scripts/install.ps1 | iex
```

See the [repository README](../../README.en.md) for installer options and search-tool setup.

Start it in the directory it should inspect and modify:

```bash
cd /path/to/project
nek
```

Authenticate with `/login`, then give the agent a task. For Linux, macOS, Windows, WSL, and Termux details, see the [documentation](docs/index.md).

## Run from source

From the repository root:

```bash
npm install --ignore-scripts
./nek-test.sh
```

The script can be called from any directory. It preserves the caller's working directory and loads the source CLI directly.

## Built-in tools and modes

A new session activates `read`, `bash`, `edit`, `write`, and `ast_grep` by default. The `nek` extension adds:

- `todo_write` for bounded task lists
- `switch_mode`, `create_plan`, and `ask_question` for plan mode
- `task` and `await` for foreground and background subagents

Agent data is stored in `~/.nek/agent/`; trusted project resources are stored in `.nek/`. Configure plan and subagent behavior in `~/.nek/agent/nek.yaml` or `.nek/nek.yaml`.

nek automatically discovers [skills](docs/skills.md#choose-where-it-loads) in a trusted working directory's `.nek/skills`, `.claude/skills`, `.codex/skills`, and `.agents/skills`, and in `<agentDir>/skills` (default `~/.nek/agent/skills`). To use skills stored elsewhere, opt in via settings, a package, or `--skill`.

See [docs/nek.md](docs/nek.md) for the full nekcode-specific behavior and [docs/index.md](docs/index.md) for the general CLI documentation.
