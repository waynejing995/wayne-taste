# Memory Sync Reference

Consult this reference only when the user asks `wayne-neat` to reconcile cross-session agent memory alongside `AGENTS.md` / `CLAUDE.md`. Apply the same live-code verification and Dead-Weight bar used in `SKILL.md`.

## Memory-layer reconciliation

| Situation | Handling |
| --- | --- |
| Stale fact contradicted by live code or current project instructions | Edit or delete the memory entry, and update its `description:` to match |
| Relative time ("today" / "recently") | Convert to an explicit `YYYY-MM-DD` date |
| Duplicate entries covering the same rule or fact | Merge into one entry and update the `MEMORY.md` index line |
| Completed task, superseded decision, or single-session throwaway context | Delete — agent memory is not a history archive |
| Memory body contradicts its `description:` | Align both to observed reality |
| `MEMORY.md` index line points to a deleted or renamed file | Remove or fix the index line |
| Project-specific rule stored in cross-project memory | Move it to the repository's nearest `AGENTS.md` / `CLAUDE.md` only if it passes the `ADD` bar, then remove the memory entry |

## Agent memory paths by platform

### Claude Code

| Purpose | Path |
| --- | --- |
| Cross-session memory (per project) | `~/.claude/projects/<encoded-project-path>/memory/` |
| Memory index | `~/.claude/projects/<encoded-project-path>/memory/MEMORY.md` |
| Global instructions | `~/.claude/CLAUDE.md` |
| Project instructions | Project root and subdirectory `CLAUDE.md` |
| Skills directory | `~/.claude/skills/<name>/SKILL.md` |

### OpenAI Codex

| Purpose | Path |
| --- | --- |
| Cross-session instructions (global) | `~/.codex/AGENTS.md` or `$CODEX_HOME/AGENTS.md` |
| Project instructions | Project root and subdirectory `AGENTS.md` |
| Project override | `AGENTS.override.md` (overrides same-dir `AGENTS.md`) |
| Skills directory | `~/.codex/skills/<name>/SKILL.md` or `.codex/skills/<name>/` |

Codex has no separate memory + index split — durable cross-session facts live directly in `AGENTS.md`.

### OpenCode

| Purpose | Path |
| --- | --- |
| Global config | `~/.config/opencode/` |
| Project config | `.opencode/` |
| Skills (project) | `.opencode/skills/`, `.claude/skills/`, `.codex/skills/` |
| Skills (global) | `~/.config/opencode/skills/`, `~/.claude/skills/`, `~/.codex/skills/` |

### Agent with no memory system

Skip the memory layer and audit only the repository's `AGENTS.md` / `CLAUDE.md` instruction files. Do not expand narrative prose guides under `docs/` or `README.md` unless the user explicitly names a specific file.

### Multi-agent coexistence

When a repository serves both Claude Code and Codex/omp users, keep one substantive file (`CLAUDE.md` or `AGENTS.md`) and make the sibling either a symlink or a one-line pointer shim (`@CLAUDE.md` / `@AGENTS.md`). Leave valid pointer shims untouched; flag only broken ones.
