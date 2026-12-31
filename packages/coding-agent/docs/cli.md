<a id="cli-and-modes-reference"></a>

# Command Line

This page documents nekcode's command-line commands and options. Run `nek --help` or append `--help` to a command for the exact interface in your installed version. The top-level help also includes options registered by loaded extensions.

```sh
nek [options] [--] [@files...] [messages...]
nek auth <check|print-api-key|print-bearer-token> [options]
nek gui-info [--json]
nek mcp <add|remove|list|login|logout> [options]
nek update [--channel stable|dev] [--check]
```

<a id="modes"></a>

## Invocation and output

```sh
pi
nek --print "Summarize this repository"
git diff | nek --print "Review this change"
nek --mode json "Inspect this repository" > events.jsonl
```

With terminal stdin and stdout, nekcode opens the terminal UI unless `--print`, `--mode json`, or `--mode rpc` selects another interface. When either stream is redirected and neither JSON nor RPC mode is selected, nekcode uses print mode. See [CLI Integration](cli-integration.md) for choosing between interactive, print, JSON, RPC, and SDK integration.

| Input | Behavior |
|---|---|
| `message` | Provide an initial prompt |
| `@path` | Include a text file or image in the first prompt |
| nekcodeped stdin | Prepend its contents to the first prompt |
| `--` | Stop option parsing so a prompt can begin with `-` |

nekcode resolves `@path` from the current working directory. The working directory also controls project configuration, resource discovery, and session grouping.

`--print` controls whether nekcode runs once and exits. `--mode` selects the output interface. `--mode text` does not force one-shot execution when stdin and stdout are terminals; use `--print` for that behavior.

| Option | Behavior |
|---|---|
| `-p`, `--print` | Run the supplied prompts, write the final assistant text to stdout, then exit |
| `--mode text` | Select text output; still open the terminal UI when stdin and stdout are terminals |
| `--mode json` | Run the supplied prompts, write JSONL events to stdout, then exit |
| `--mode rpc` | Read JSONL commands from stdin and write responses and events to stdout until shutdown |
| `--control` | With `--mode rpc`: run the session-less control process described in [RPC Mode](rpc.md#control-process) |
| `--export <input> [output]` | Export a session file to HTML and exit; derive the destination when `output` is omitted |

RPC mode rejects `@file` arguments. JSON and RPC modes reserve stdout for protocol records. See [JSON Event Stream](json.md) and [RPC Protocol](rpc.md).

<a id="model-options"></a>

## Models

```sh
nek --model sonnet:high
```

See [Choose a Model](models.md) for model selection and [Provider Authentication](providers.md) for credentials.

- `--provider <name>`<br>
  Restricts `--model` lookup to one provider.
- `--model <pattern>`<br>
  Selects by exact ID or fuzzy ID/name match. It accepts `provider/id` and an optional `:<thinking>` suffix. If several providers match, Pi prefers the one with credentials, otherwise it asks for `--provider`.
- `--api-key <key>`<br>
  Uses a non-persistent API-key override. It requires a model selected through `--model` or `--models`. It does not choose between providers that offer the same model.
- `--thinking <level>`<br>
  Sets `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. It overrides a `--model` suffix and is clamped to the model's capabilities.
- `--models <patterns>`<br>
  Sets a comma-separated scope for startup and cycling. It accepts exact IDs, fuzzy matches, case-insensitive globs, and optional `:<thinking>` suffixes. A model offered by several providers is added for each, with a warning.
- `--list-models [search]`<br>
  Lists available models, optionally filtered by a fuzzy search, then exits.

<a id="session-options"></a>

## Sessions

```sh
nek --continue
```

See [Sessions and Context](sessions.md) for resuming, forking, naming, and storing sessions.

- `-c`, `--continue`<br>
  Continues the most recent session for the current project.
- `-r`, `--resume`<br>
  Opens the session selector.
- `--session <path|id>`<br>
  Opens by file path, exact ID, or partial ID. nekcode searches the current project first and offers to fork a cross-project match.
- `--session-id <id>`<br>
  Opens the exact project session ID or creates it if absent. IDs accept letters, numbers, `.`, `_`, and `-`.
- `--fork <path|id>`<br>
  Forks an existing session into a new session for the current project.
- `--session-dir <dir>`<br>
  Overrides storage and lookup. It takes precedence over `NEK_CODING_AGENT_SESSION_DIR` and the `sessionDir` setting.
- `--no-session`<br>
  Uses an in-memory session that is not persisted.
- `-n`, `--name <name>`<br>
  Sets the session display name.

Constraints:

- Session IDs must start and end with a letter or number.
- `--fork` cannot be combined with `--session`, `--continue`, `--resume`, or `--no-session`.
- `--session-id` cannot be combined with `--session`, `--continue`, or `--resume`. Combine it with `--fork` to choose the new ID.

<a id="tool-options"></a>

## Tools

```sh
nek --tools read,grep,find,ls --print "Review this project"
```

See [Settings](settings.md#tools) for configuring the default tool selection.

- `-t`, `--tools <list>`<br>
  Replaces the default selection with a comma-separated allowlist of built-in, extension, or custom tools.
- `-xt`, `--exclude-tools <list>`<br>
  Disables comma-separated tool names after all other selection options.
- `-nbt`, `--no-builtin-tools`<br>
  Disables default built-in tools while retaining extension and custom tools.
- `-nt`, `--no-tools`<br>
  Starts with all built-in, extension, and custom tools disabled.

Default enabled tools are `read`, `bash`, `edit`, and `write`, unless `defaultTools` changes them.

| Built-in | Purpose |
|---|---|
| `read` | Read text files and supported images |
| `bash` | Run shell commands |
| `powershell` | Run PowerShell commands on Windows |
| `edit` | Apply exact text replacements to an existing file |
| `write` | Create or overwrite a file |
| `grep` | Search file contents |
| `find` | Find paths using glob patterns |
| `ls` | List directory contents |

<a id="resource-options"></a>

## Resources

```sh
nek --extension ./review.ts
```

See [Configuration](configuration.md) for conventional directories and project trust, [Settings](settings.md#resources) for configured paths, and [nekcode Packages](packages.md) for package sources.

- `-e`, `--extension <path>`<br>
  Loads an extension file or directory and is repeatable.
- `-ne`, `--no-extensions`<br>
  Disables discovered and configured extensions. Explicit `-e` paths still load.
- `--skill <path>`<br>
  Loads a skill file or directory and is repeatable.
- `-ns`, `--no-skills`<br>
  Disables discovered and configured skills. Explicit `--skill` paths still load.
- `--prompt-template <path>`<br>
  Loads a prompt-template file or directory and is repeatable.
- `-np`, `--no-prompt-templates`<br>
  Disables discovered and configured templates. Explicit `--prompt-template` paths still load.
- `--theme <path>`<br>
  Loads a theme file or directory and is repeatable.
- `--use-theme <name[/name]>`<br>
  Selects the initial interactive theme for this run.
- `--no-themes`<br>
  Disables discovered and configured themes. Explicit `--theme` paths still load.
- `-nc`, `--no-context-files`<br>
  Disables `AGENTS.md` and `CLAUDE.md` discovery.

Resource paths apply only to the current process. Relative paths resolve from the current working directory.

<a id="prompt-and-display-options"></a>

## Prompts and process

```sh
nek --append-system-prompt ./instructions.md
```

See [Configuration](configuration.md) for saved configuration, [Security](security.md#understand-project-trust) for project trust, and [Environment Variables](environment-variables.md) for process controls.

- `--system-prompt <text|path>`<br>
  Replaces the default system prompt with text or the contents of an existing file. The one-sentence nekcode identity line stays in front of it.
- `--append-system-prompt <text|path>`<br>
  Appends text or an existing file to the system prompt and is repeatable.
- `--tui-mode <mode>`<br>
  Uses `regular` or `fullscreen` terminal mode. Defaults to the `tuiMode` setting, which defaults to `fullscreen`.
- `--verbose`<br>
  Shows verbose interactive startup information, overriding `quietStartup`.
- `-a`, `--approve`<br>
  Trusts project-local configuration and resources for this process.
- `-na`, `--no-approve`<br>
  Ignores trust-gated project-local configuration and resources for this process.
- `--offline`<br>
  Disables automatic network activity, including model catalog refreshes. Equivalent to `NEK_OFFLINE=1`.
- `-h`, `--help`<br>
  Shows help, including flags registered by loaded extensions, then exits.
- `-v`, `--version`<br>
  Shows the nekcode version, then exits.

Extensions may register additional long-form options. Unknown short options are rejected.

## Extension loading

nekcode does not install, update, or discover extension packages from settings. Load an explicit extension for one invocation with `-e` or `--extension`:

```sh
nek -e ./review.ts
nek -e ./review-extension/
```

See [Extensions](extensions.md) for the extension API and [packages.md](packages.md) for the intentionally limited explicit-directory format.

## Updates

```sh
nek --version                       # nek 0.1.0 (pi 1.0.2)
nek update --check
nek update --channel dev --check
nek update
```

`nek update` operates on the git checkout containing the running CLI, not the current project directory. Stable chooses the highest semantic-version `nek-v*` tag; dev follows the installed `NEK_BRANCH` (default `nek`). `--channel` saves the global `updateChannel` preference when updating; `--check` never changes files or settings. A dev checkout that already contains the remote branch head (for example, one with newer local commits) is reported as up to date. No update check runs automatically at startup.

`--check` makes only `git ls-remote` requests to the checkout's `origin`, without fetching, checking out files, or calling GitHub APIs. It prints the current tag or commit, the target, and update availability. Exit codes are `0` for a successful check with no update, `1` for an error, and `2` when an update is available. No stable tags is a successful check with exit `0` and an explicit message.

Without `--check`, the command runs the checkout's Bash installer on Linux/macOS or PowerShell installer on Windows, streams output, and returns its exit code. The installer refuses tracked local changes and divergent/local commits. It moves an ordinary checkout only by fast-forward; a detached checkout exactly on a release tag may move to another release. Stable checkouts stay detached.

Installer options are `NEK_INSTALL_DIR`, `NEK_BIN_DIR`, `NEK_REPO_URL`, `NEK_BRANCH`, `NEK_CHANNEL`, `NEK_SKIP_TOOLS=1`, and `NEK_INSTALL_BUN=1`. The gitignored `.nek-install-state.json` in the install root stores `binDir`, `channel`, `branch`, `skipTools`, and `installBun`; update reuses these values. Explicit installer environment options override saved state. A missing stable release stops installation and suggests `NEK_CHANNEL=dev`.

`npm run nek:release -- patch|minor|<x.y.z>` prepares a nek release from a clean tree on branch `nek`. It changes only `nekConfig.version`, commits `Release nek v<x.y.z>`, and creates `nek-v<x.y.z>`. It never pushes and prints the push commands for review.

## GUI integration

```sh
nek gui-info --json
```

`gui-info` prints one JSON object that lets a desktop client start nek without a shell: the protocol version, `nekVersion` and `piVersion`, the Node executable and version, `launch.args` to prefix the nek arguments, the agent and session directories, and the platform and architecture. In a source checkout, `launch.args` preloads `src/experimental/source-resolver.ts` so Node's TypeScript stripping resolves the workspace aliases; a built install lists the `dist` entry instead. `installDir` is present when the CLI runs from a source install directory that holds `.nek-install-state.json`.

The `capabilities` object advertises supported GUI features. `resources: 1` enables workspace [resource listing and toggles](rpc-commands.md#list_resources); `modelScope: 1` enables [model scope resolution](rpc-commands.md#get_model_scope); `abortToolCall: 1` enables [stopping one tool call](rpc-commands.md#abort_tool_call); `removeQueuedInput: 1` enables [withdrawing one queued message](rpc-commands.md#remove_queued_input).

The client starts a session process with `nek --mode rpc` (plus session options) and, for configuration work, a control process with `nek --mode rpc --control`. The control process creates no session and loads no extensions or MCP servers, and accepts only the commands listed in [RPC Commands](rpc-commands.md#gui-commands). See [RPC Mode](rpc.md) for the protocol.

## MCP commands

Shell-level MCP commands use the built-in implementation without loading extensions. See [MCP Servers](mcp.md) for configuration, project trust, exposure, and OAuth.

| Command | Behavior |
|---|---|
| `nek mcp add <server> [options] -- <command> [args...]` | Add or replace a stdio server |
| `nek mcp add <server> [options] --url <url>` | Add or replace a Streamable HTTP server |
| `nek mcp remove <server> [--local]` | Remove a server from the selected config file |
| `nek mcp list [--json]` | Connect enabled servers and report state, tools, and errors; exit 1 on failure |
| `nek mcp login <server> [--timeout <seconds>]` | Sign in through OAuth; default browser timeout is 300 seconds |
| `nek mcp logout <server>` | Delete that server's stored OAuth credentials |

`add` and `remove` use user-level configuration by default; `-l` or `--local` selects `.nek/mcp.json`. Add options include repeatable `--env KEY=VALUE` and `--header KEY=VALUE`, `--cwd`, `--bearer-token-env-var`, OAuth client settings, `--description`, and `--exposure deferred|direct|hidden`. See `nek mcp --help` for exact options. Session-level changes are available through `/mcp`.

## Credential commands

```sh
nek auth check --provider openai --json
```

Authentication commands require `--provider <provider>` or `--model <model>`. See [Provider Authentication](providers.md) for supported methods.

| Command | Description |
|---|---|
| `nek auth check` | Print `ready`, `not_ready`, or `invalid`; exit with status `0`, `1`, or `2`, respectively |
| `nek auth print-api-key` | Print the resolved API key |
| `nek auth print-bearer-token` | Print a resolved OAuth bearer token |

| Option | Applies to | Description |
|---|---|---|
| `--provider <provider>` | All | Resolve credentials for a provider |
| `--model <model>` | All | Resolve credentials from a model; may be combined with `--provider` |
| `--json` | `auth check` | Write the structured result as JSON |
| `--credentials` | `auth check` | Emit the resolved credential when ready |
| `--no-refresh` | `auth check` | Do not refresh expired OAuth credentials; refresh is the default |
| `--min-expiry <duration>` | `print-bearer-token` | Require remaining token lifetime using `ms`, `s`, `m`, or `h`, such as `30m` |

Credential-printing commands write secrets to stdout.
