---
name: wayne-neat
description: Audits, prunes, and re-aligns repository AGENTS.md and CLAUDE.md files against live code. Runs deterministic path/symbol checks, applies the Dead-Weight Test to cut stale prose and implementation narration, surfaces missing load-bearing invariants, and reports a diff plan before editing. Triggers on "neat", "/neat", "align agents.md", "audit claude.md", "prune claude.md", "整理文档", "同步一下", "清理 AGENTS.md", or "重新对齐 agentmd".
---

# Wayne Neat

Align `AGENTS.md` and `CLAUDE.md` files with what the repository code actually does today. Treat each instruction file as a minimal execution contract — not a changelog, architecture essay, or route inventory.

## Control flow

```mermaid
flowchart TB
    A["Inventory instruction files"]
    B["Verify references mechanically"]
    C["Run Dead-Weight and invariant audit"]
    D["Emit report-first diff plan"]
    E{"Edits approved or explicitly requested?"}
    S(["Stop after report"])
    F["Apply surgical edits and verify"]
    A --> B
    B --> C
    C --> D
    D --> E
    E -->|"no"| S
    E -->|"yes"| F
```

## Process

### A. Inventory instruction files

Find every `AGENTS.md` and `CLAUDE.md` file in the requested scope (default: the repository root and touched subdirectories). Separate one-line pointer shims (such as `@AGENTS.md` or `@CLAUDE.md`) from substantive files. Leave valid pointer shims untouched; flag only broken pointers.

If the user also asks to reconcile agent memory, inspect only the platform memory path listed in [sync-matrix](references/sync-matrix.md) and apply the same verification bar. Do not touch prose guides under `docs/` or `README.md` unless the user explicitly names a specific file.

### B. Verify references mechanically

Check every concrete claim in each substantive instruction file against the live working tree (or named git ref) before making any judgment:

- Verify every cited file path and directory exists.
- Verify every cited symbol, table, env var, and script name exists in live code.
- Verify every listed CLI command, Make target, or test invocation matches the repository manifest and scripts.
- Check `git log` for the touched area to catch renamed boundaries, retired paths, or deleted components.

Mark each broken reference as `STALE` with the observed live state.

### C. Run Dead-Weight and invariant audit

The agent that writes the report and edits MUST read each target instruction file and the relevant implementing source code directly. Never delegate code reading to subagents that return compressed prose summaries for a blind editor to rewrite from.

Apply the **Dead-Weight Test** to every remaining line or section: _"If this line is deleted, will a strong coding model make a concrete mistake in this repository?"_

Classify every candidate change into exactly one bucket:

- **DELETE**: dead or stale references, dated changelog entries, historical narratives, symbol/route/table inventories already visible in code, boot-order or call-chain walkthroughs, style rules already enforced by a linter, and generic advice ("read first", "write tests").
- **FIX**: an existing rule, command, path, or boundary whose implementation changed in live code.
- **ADD (strict bar)**: add a line only when live code proves a non-obvious architectural invariant, single-write-path or ownership rule, hot-deploy or safety boundary, or repeatable footgun whose omission causes agents to build the wrong design. Cite the exact implementing file for every proposed addition.

Respect repository size budgets (for example, `<= 60` lines per `CLAUDE.md` where defined). Subtract before adding; a healthy run usually ends with a negative line delta.

### D. Emit report-first diff plan

Default to **report-first**: present the audit before modifying any file. Output one compact table sorted worst-first:

| File | Current lines | Action (`DELETE` / `FIX` / `ADD`) | Target line or rule | Live-code evidence |
| --- | --: | --- | --- | --- |

Include the total net line delta and name any missing load-bearing invariants discovered in live code. If every instruction file is clean, report an empty change table and stop.

### E. Gate edits

Stop after Step D unless the user approves the Step D table or explicitly requested direct edits without preview (for example, "apply" or "直接改"). Generic triggers such as "neat", "sync", "align", or "整理" do not waive the Step D report gate. If a finding is actually a code-structure defect or a session retro candidate, route it to `wayne-arch-sweep` or `wayne-compress` instead of absorbing it here; handle greenfield rule generation for an undocumented repository as a separate authoring task rather than an alignment audit.

### F. Apply surgical edits and verify

Apply only the approved deletions, fixes, and additions using direct file edits. Keep every surviving instruction concise, active-voice, and anchored to real paths or stable symbol names rather than volatile line numbers.

After the last edit, run the mechanical checks that cover the changed files:

- Re-verify that every path, symbol, and command kept or added exists in the repository.
- Run the repository's own doc/convention linter or formatter if one exists (for example, `lint_repo_conventions` or `prettier --check`).

Do not commit or push; hand off to `wayne-ship` when the user wants a commit.

## Red lines

- Never edit an instruction file from a compressed subagent summary without reading the target file and relevant source code directly.
- Never invent or expand narrative documentation (`docs/integration-guide.md`, `docs/operator-guide.md`, `docs/ARCHITECTURE.md`, `CHANGELOG.md`, or "one guide per deploy script").
- Never append dated session logs, PR journals, or "what changed today" blurbs to `AGENTS.md` or `CLAUDE.md`.
- Never auto-create new `AGENTS.md` or `CLAUDE.md` files in directories that do not have them unless explicitly asked.
- Never claim a file is aligned without running the mechanical existence check against live code.
