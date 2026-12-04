# 子代理

子代理（subagent）是一个独立的子会话，用来完成一个边界清晰的任务，再把结果交回给父会话。它有自己的上下文窗口，所以大量的搜索输出、调研过程不会塞满主会话；多个子代理还可以在后台并行。

## 什么时候会用子代理

子代理由模型通过 `subagent` 工具派出。为了避免滥用，nek 的提示词约定：

- 默认由模型自己用工具完成工作；任务“大”、“多步”、“需要探索”本身不是派子代理的理由；
- 标记为 **`[autonomous]`** 的类型（内置的 `explorer`，以及 frontmatter 写了 `autonomous: true` 的自定义类型），模型可以在任务明显需要大范围代码探索时自主使用；
- 其他类型需要**你明确要求**：例如“用子代理”、“并行处理”、“派给 xxx”，或直接点名某个类型（输入 `@` 可补全 `@agent:类型`，见 [点名子代理和 Skill](/guide/usage#mentions)）。“深入一点”、“仔细调研”不算授权；
- 一两次工具调用就能完成的事不派子代理，也不会把整个请求原样转交再转述结果。

所以，想让 nek 并行工作时，直接说出来：

```text
用两个子代理并行：一个排查 src/api 下的超时问题，一个检查 src/db 的连接池配置。
```

## 内置类型 {#builtin-types}

内置两个类型（顺序同 Cursor），都不绑定任何服务商或固定模型：

| 类型 | 工具 | 说明 |
|---|---|---|
| `generalPurpose` | `read`、`bash`、`edit`、`write`、`grep`、`find`、`ls`、`ast_grep`、`todo_write`、`web_search`（可写） | 边界清晰的一般性工作，可以修改文件、执行命令。需要你明确要求才会使用 |
| `explorer`（默认，`[autonomous]`） | `read`、`grep`、`find`、`ls`、`ast_grep`、`web_search`（只读） | 代码探索和资料检索。派出时应说明范围和深度：quick、medium、very thorough |

两者都没有预设模型：默认继承父会话的模型和思考等级，调用时传 `model` 可以换成别的模型（例如“用 deepseek 起一个可写子代理”）。需要固定模型、固定工具集的类型，可以自行添加[自定义类型](#custom-types)；自定义文件属于本机配置，不随 nek 发布。

`/agents` 列出当前可用的全部类型（内置、用户、项目）及其工具、模型和思考等级。

## 子代理能做什么、不能做什么

- 在**同一个进程**里运行，共用父会话的模型凭据；
- 有自己的工具集（由类型决定）、自己的“已读文件”记录；
- 设置是**只读的**：子代理从结构上无法改写全局设置；
- **不能**再派出子代理；
- **不加载 MCP**，所以没有 MCP 工具；
- 父会话处于 **Plan 模式**时，派出的子代理一律只读；
- 子会话保存在父会话目录下的 `subagents/` 里。

## 模型和思考等级

| 情况 | 模型 | 思考等级 |
|---|---|---|
| 类型有预设模型（frontmatter 的 `model`） | 优先使用预设。调用时传入不同的 `model`（包括 `inherit`）会提醒并忽略该参数；预设未知或未配置凭据时，提醒并使用父会话模型 | 预设的 `thinking`，没有时沿用父会话 |
| 类型没有预设模型 | 省略或 `inherit` 时沿用父会话的模型；显式指定且可用时使用指定模型，否则提醒并使用父会话模型 | 预设的 `thinking`，没有时沿用父会话 |

提醒会在启动前显示，并保存在工具结果中，让父代理知道实际使用的模型；不弹确认框、不修改配置文件。如果父会话也没有可用模型或凭据，仍会报告无法启动。启动后真实发生的 API、鉴权或网络错误不会被这个规则吞掉。

修改预设文件后，重新打开（reattach）的子代理会立即使用新的预设；新建、重开和崩溃续接都遵循上面的提醒规则。

## 前台与后台

`subagent` 工具的参数：

| 参数 | 说明 |
|---|---|
| `description` | 简短标题，显示在卡片上 |
| `prompt` | 完整的任务说明。子代理看不到父会话的对话，所以需要写清目标、相关文件和发现、能否修改文件、要返回什么 |
| `subagent_type` | 新建时的类型，默认 `explorer`；`resume` 沿用原类型，忽略此参数 |
| `model` | 可选的模型；类型预设优先，参数冲突时提醒后忽略，不可用时提醒后使用父模型。`resume` 时忽略此参数 |
| `run_in_background` | `true` 时立即返回，子代理在后台运行；默认取类型的 `is_background` |
| `resume` | 子代理 ID。在保留上下文的前提下给已有子代理发送后续任务 |
| `interrupt` | 配合 `resume`：打断正在运行的子代理并立即发送新提示（只在你要求改变方向时使用） |

- **前台**：父会话等待子代理完成，拿到最终结果后继续。
- **后台**：父会话立即继续。子代理完成时会给父会话发一条完成通知，除非父会话已经用 `await` 取走了结果。

同时运行的子代理最多 6 个（`nek.yaml` 的 `subagent.maxConcurrent`）。超过时调用会报错，需要等一个完成或用 `/subagents` 取消一个。

### 等待：await {#await}

`await` 等待后台子代理完成：

- 指定 `subagent_id` 等待某一个；省略时等待任意一个先完成的；
- `block_until_ms` 是最长等待时间，默认 30 秒，最长 7,140,000 毫秒（119 分钟）；设为 0 只查询状态；
- 超时只表示“还没完成”，不代表子代理失败。
- 重开父会话或记录被内存注册表淘汰后，指定已知 ID 会返回“未接入当前进程”、原类型/模型和最后保存的状态；这是历史快照，不冒充实时状态，也不会自动启动子代理。用 `subagent` 的 `resume` 接续后，`await` 才再次查询实时状态。真正未知的 ID 仍报错。

### 你插话时会发生什么

`await` 或前台子代理等待期间，你发送一条普通的插话消息，会**结束这次等待**：

- 子代理本身不会被停止；
- 前台子代理转为后台继续运行，完成后发来通知；
- 父会话立即处理你的消息。

### 停止子代理 {#stop}

- **`Escape` 中断父会话**（或在运行中切换模式）：这一轮派出的子代理（前台和后台）一并停止；更早几轮派出、仍在后台运行的子代理不受影响。其他子代理的完成通知会等到你下一次明确发出请求时才送达，不会自己重新启动旧的子代理。
- **模型调用 `stop_subagent`**：传入 `subagent_id` 停止一个正在运行的子代理。你说“把那几个停掉”时，模型应调用它，而不是只说“不采用结果”。
- **`/subagents` → Cancel**：手动取消任意一个正在运行的子代理。

停止的子代理记为 aborted，不发完成通知。

## 在界面上查看 {#display}

子代理在对话记录里以卡片形式显示：

```text
✓ Map the cache layer  claude-sonnet-4 · explorer · ↑12k ↓3.4k · 1m 5s
```

- 状态图标、标题；
- 模型 · 类型 · 输入 token（含缓存写入，不含缓存读取）· 输出 token · 总耗时；
- 运行中时第二行显示当前活动和距上次变化的时间，例如 `bash npm test · 5s ago`；
- 按 `Ctrl+O` 展开为完整的 Markdown 结果。

运行中的后台子代理列在输入框上方，那里实时显示动画、耗时、token 和当前活动。对话记录里的后台卡片在运行期间只显示 `◌ 标题  模型 · 类型 · running in background`，不随时间变化，完成后换成完整卡片；这样卡片滚出屏幕后不会让 regular 模式反复整屏重绘。前台子代理的工具卡片、`await` 结果、完成通知使用上面的格式，并实时更新。

### /subagents

`/subagents` 列出本会话的子代理，可以：

- 查看某个子代理的结果；
- 取消一个正在运行的子代理。

保留的子代理记录最多 32 条（`subagent.maxRetained`），超出时最早完成且已查看过的记录被移除（查看结果后立即移除，已移除的子代理仍可通过续接重新打开）。结果被查看过的已完成子代理只在内存里留一条小记录，它的会话随即关闭；续接时从会话文件重新打开（沿用它原来的模型），GUI 查看它的对话记录时直接读取会话文件。不落盘的子代理（`--no-session`）无法重新打开，整个会话继续留在内存里。尚未查看的已完成结果不会被丢弃：它们占满这个数量时，新的子代理调用会报错，需要先用 `await` 取回结果。子代理返回给父会话的最终文本最多 32KB（`subagent.finalTextMaxBytes`）；超出时保留开头（按字符边界截断，单行的长 JSON 或段落也会保留开头部分），末尾附注截断前的总大小。

## 自定义类型 {#custom-types}

用 Markdown 文件定义自己的子代理类型：

- 用户级：`~/.nek/agent/agents/*.md`
- 项目级（仅受信任的项目）：`.nek/agents/*.md`

同名时项目级覆盖用户级，用户级覆盖内置类型。

```markdown
---
name: reviewer
description: Reviews a diff for correctness and style issues.
model: anthropic/claude-sonnet-4-5
readonly: true
is_background: false
autonomous: false
tools: [read, grep, ast_grep, web_search]
thinking: low
context_window: 500000
disallowed_tools: bash
---
Review the changes and report concrete issues with file and line references.
```

frontmatter 之后的正文就是子代理的指令。

| 字段 | 必填 | 说明 |
|---|---|---|
| `name` | 是 | 类型名，调用时的 `subagent_type`，区分大小写 |
| `description` | 是 | 一句话说明它做什么。会出现在给模型的类型列表里，决定模型何时选用它 |
| `model` | 否 | 优先使用的预设模型（`服务商/模型ID`）。调用参数不能覆盖它；预设不可用时提醒并使用父模型 |
| `readonly` | 否 | `true` 时总是使用只读工具集（`read`、`grep`、`find`、`ls`、`ast_grep`、`web_search`），忽略 `tools` |
| `tools` | 否 | 工具列表，`[a, b]` 或 `a, b` 均可。可写类型省略时使用 `read`、`bash`、`edit`、`write`、`grep`、`find`、`ls`、`ast_grep`、`todo_write`、`web_search` |
| `disallowed_tools` | 否 | 从工具列表中移除的工具 |
| `thinking` | 否 | 思考等级：`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` |
| `context_window` | 否 | 正整数，限制子会话自动压缩所用的上下文窗口 |
| `is_background` | 否 | `true` 时默认在后台运行 |
| `autonomous` | 否 | `true` 时模型可以不经你明确要求就使用它，列表里标记为 `[autonomous]` |

文件读取失败、YAML 无效、缺少 `name` 或 `description` 时，该文件被跳过并报告错误，不影响其他类型。

### 示例：自定义只读审查员

以下只是可选示例，不是随 nek 安装的预设。保存为 `~/.nek/agent/agents/reviewer.md` 后才会加载：

```markdown
---
name: reviewer
description: Reviews code and reports correctness issues.
readonly: true
---
Review the requested files and report concrete issues with file paths and line numbers. Do not modify files.
```

没有设置 `model` 或 `thinking`，因此沿用父会话的模型和思考等级。若要覆盖内置 `explorer`，可将文件名和 `name` 都设为 `explorer`。

## 崩溃与续接

- CLI 重开被中断的父会话时（`nek -c` 或 `/resume`），遵循 `resumeInterruptedWork: false`：恢复历史并将会话置为空闲，不会在启动时自动重跑中断的前台回合。
- 保留 `resumeInterruptedWork: true` 的 SDK 会话重开父会话时，前台子代理会接回**原来的**子会话继续跑完中断的那一轮，结果照常返回给父会话。
- 后台子代理在父会话重开后不会自动接回；`await` 只查询保存的身份与状态，不接回或启动它。显式 `resume` 才恢复原子会话，先跑完中断的那一轮再处理新提示，期间可以 `Escape` 中止，发送新消息会让前台等待转入后台；`interrupt: true` 直接放弃中断的那一轮。

见 [Durable 会话与恢复策略](/reference/durable-sessions)。

## 已知限制

- 以只读方式创建的子代理（Plan 模式下或只读类型），之后在 Agent 模式下 `resume` 也无法恢复写工具。
- 只有启用了 `todo_write` 的类型（内置 `generalPurpose` 或自定义类型）才有子会话 Todo；其列表不显示在父会话的输入框上方。内置 `explorer` 不提供该工具。

## 配置

`~/.nek/agent/nek.yaml`：

```yaml
subagent:
  maxConcurrent: 6          # 同时运行的子代理上限
  maxRetained: 32           # 保留的子代理记录上限
  awaitDefaultMs: 30000     # await 默认等待时间
  awaitMaxMs: 7140000       # await 最长等待时间
  finalTextMaxBytes: 32768  # 子代理返回的最终文本上限
```

见 [nek.yaml](/reference/nek-yaml)。
