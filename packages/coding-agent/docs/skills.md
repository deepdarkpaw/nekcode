# Skills

Skills give nekcode specialized instructions and supporting files for a particular kind of work. nekcode advertises each available skill by name and description, then loads its full instructions only when the task calls for them.

Use a skill when a workflow needs more context than a prompt template but does not need a new executable integration point. Skills can bundle scripts, references, and assets alongside their instructions.

nekcode implements the [Agent Skills specification](https://agentskills.io/specification). Most invalid fields produce warnings rather than stopping startup.

## Create a skill

A skill is a directory containing `SKILL.md`:

```text
pdf-tools/
├── SKILL.md
├── scripts/
│   └── extract.sh
├── references/
│   └── formats.md
└── assets/
    └── template.json
```

Start `SKILL.md` with frontmatter followed by direct instructions:

```markdown
---
name: pdf-tools
description: Extract text and tables from PDF files. Use when reading, converting, or inspecting PDFs.
---

# PDF tools

Read `references/formats.md` before converting a document. Run scripts relative to this skill directory.
```

The description determines when the model considers loading the skill. State both what the skill does and when it applies. Avoid descriptions such as “Helps with PDFs,” which do not provide enough routing information.

Use relative paths from the skill directory when referring to bundled files. nekcode tells the model where the skill lives so it can resolve those paths.

## Understand how skills load

At startup, nekcode scans configured skill locations and adds each skill’s name, description, and path to the system prompt. It does not add the full instructions.

When a task matches, the model reads `SKILL.md` and follows its instructions. This keeps detailed guidance out of context until it is needed. A model might fail to load a relevant skill, so use `/skill:name` when you need to force it.

Arguments after `/skill:name` are appended to the loaded instructions as a user request:

```text
/skill:pdf-tools extract report.pdf
```

Set `disable-model-invocation: true` in frontmatter when a skill should be available only through its explicit command. The `enableSkillCommands` [setting](settings.md) controls whether skill commands appear in interactive command discovery; manually entered `/skill:name` commands still work.

<a id="choose-where-it-loads"></a>

## Add it to nekcode

If a checkout already contains `.claude/skills/review/SKILL.md`, start `nek` from the project root and [trust the project](security.md#understand-project-trust). You can use `/skill:review` without copying or registering the skill.

Automatic discovery searches these directories in order:

1. Trusted working directory: `.nek/skills/`, `.claude/skills/` (Claude Code), `.codex/skills/`, then `.agents/skills/` (Codex and other Agent Skills tools).
2. User: `<agentDir>/skills/` (default `~/.nek/agent/skills/`).

Discovery stops descending when it finds `SKILL.md`. Only native nek directories also accept standalone Markdown files at the top level. Other agents' settings, commands, hooks, and permissions are not imported.

- Under `.claude/skills/`, a missing `name` defaults to the directory name and an omitted `description` uses the first paragraph of the body.
- Under `.codex/skills/` and `.agents/skills/`, `policy.allow_implicit_invocation: false` in a skill's `agents/openai.yaml` makes it explicit-only, like `disable-model-invocation: true`.

nekcode does not search ancestors or other agents' user directories. For other locations, add paths in [settings](settings.md#resources), use a [package](packages.md), or pass `--skill <path>` for the current run. `--no-skills` skips configured and automatically discovered skills but still honors `--skill`. Extensions can also provide skills.

Project skills can instruct the model to run scripts or modify files. Review unfamiliar skills and their supporting files before granting project trust.

## Write portable frontmatter

The Agent Skills specification defines these fields:

| Field | Purpose |
|---|---|
| `name` | Command and display name |
| `description` | Routing description shown to the model |
| `license` | License name or bundled license file |
| `compatibility` | Environment requirements |
| `metadata` | Additional key-value metadata |
| `allowed-tools` | Experimental pre-approved tool list |
| `disable-model-invocation` | Hide the skill from automatic model selection |

Names use lowercase letters, numbers, and hyphens, with no leading, trailing, or consecutive hyphens. They can contain at most 64 characters; descriptions can contain at most 1024.

nekcode neither requires nor warns when the declared name differs from the parent directory. Other Agent Skills implementations may enforce that requirement, so matching names remain the portable choice.

Skills with invalid YAML or no usable description are not loaded. Name collisions keep the first discovered skill and produce a warning. Symlinks to the same file are deduplicated.

## Validate and share a skill

Run nekcode from a location where the skill is discoverable, then inspect the startup diagnostics and `/skill:name` command. Run `/reload` after editing a skill during an active session.

Use a [nekcode package](packages.md) to distribute one or more skills through npm or git. Keep environment setup inside the skill and declare any required runtime dependencies in the package.

For examples, see the [Anthropic skills collection](https://github.com/anthropics/skills) and [upstream pi skills collection](https://github.com/badlogic/pi-skills).
