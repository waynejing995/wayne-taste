---
name: wayne-no-comments
description: 'Sweeps code comments in a scope against the effective comment rule (project, else global CLAUDE.md). A fresh-context sweeper deletes noise and reports the rest; the main agent audits it, then moves each fact into a fix, an issue, a decision record, or an enforced check. Use for "/no-comments", "no comments", "remove comments", "comment sweep", "清理注释", "删注释". Not for docs or AGENTS.md (wayne-neat).'
---

# Wayne No Comments

Leave a scope with only the comments that the effective comment rule allows, and lose no fact that a deleted comment carried.

## Boundary

The effective comment rule owns which comments stay and where each other fact goes. It is the comment rule of the nearest project instruction file, else the global `CLAUDE.md` Comments section. This skill owns the sweep procedure and does not restate that rule. `wayne-neat` aligns instruction files, not code comments. `wayne-simplify` refines a settled new diff, while this skill also sweeps old code.

## Flow

```mermaid
flowchart TB
    A["Fix the scope and baseline"]
    B["Run the sweeper"]
    C{"Sweeper result passes audit?"}
    D{"First rejection?"}
    X(["Stop: sweep failed"])
    E["Route each fact-bearing finding"]
    F{"Route needs approval?"}
    G["Ask the user"]
    H["Apply the routed changes"]
    I{"Checks match the baseline?"}
    J["Revert the failing change"]
    K["Offer a ratchet gate"]
    L(["Report"])
    A --> B
    B --> C
    C -->|"no"| D
    D -->|"yes"| B
    D -->|"no"| X
    C -->|"yes"| E
    E --> F
    F -->|"yes"| G
    G --> H
    F -->|"no"| H
    H --> I
    I -->|"no"| J
    J --> I
    I -->|"yes"| K
    K --> L
```

## Process

### A. Fix the scope and baseline

- Use the files or directories that the user names. If the user names none, use the branch diff against the base branch, plus uncommitted and untracked files.
- Exclude generated files, vendored code, lockfiles, and Markdown docs.
- For each file, find the effective comment rule. A project rule wins over the global rule because the project rule is closer to the code.
- If files in the scope have different effective rules, split the scope by rule.
- Run the project lint, typecheck, and the tests that cover the scope. Record each command and its result. A later failure counts only if the baseline did not have it.
- Output: the scope file list, the effective rule text for each slice, the base revision, and the baseline results.

### B. Run the sweeper

- Spawn one subagent in a fresh context. The agent that wrote a comment tends to defend it, so the main agent does not classify.
- Give the subagent the brief in [the sweeper brief](references/sweeper.md), the slice, and the effective rule text of that slice verbatim. The subagent cannot see a project rule that the main agent does not pass.
- If one context cannot hold a slice, split the slice by directory. Run one sweeper for each slice in parallel.
- Output: a comment-only diff and one report row for each comment that the sweeper kept, left, or deleted as `stale`.

### C. Audit the sweeper result

Audit each slice against the same effective rule text that the sweeper received, and rerun the baseline commands from A on the comment-only diff. Reject the result if one of these conditions is true:

- The diff changes a line that is not a comment.
- The diff or a report row points outside the scope.
- The diff causes a new failure in the baseline commands from A.
- The diff deletes a comment that an allowed clause covers, and the report gives no proof against the clause.
- A keep names no clause, or its proof fails when you trace the named symbol.
- A report row misstates what the comment or the code says.

For each `IMPORTANT`, `do not remove`, or `must` comment, trace the named symbol before you accept the row. If the claim is still in doubt after the trace, reclassify the comment as `constraint`. A doubtful keep then gets an enforcement or an issue, and the fact is not lost.

### D. Rerun once

Revert the rejected diff. Run the sweeper again with the failure named in the brief. If the second result also fails the audit, stop and report the sweep as failed. A third run has no new information to act on.

### E. Route each fact-bearing finding

| Class | Route | Approval |
| --- | --- | --- |
| `excuse` | Make the smallest root-cause fix inside the scope. If the root cause is outside the scope, draft an issue. | An issue needs approval. |
| `decision` | Move the decision and its reason to the project decision record. | If the project has no decision record, ask where it goes. |
| `constraint` | Encode the rule as the cheapest type, assertion, test, or lint inside the scope. | Encoding needs approval. If the user declines, draft an issue. |
| `reshape` | Rename, extract, or retype the named symbol until the behavior is obvious. | None. |
| `suppression` | Fix the code that the directive hides, then remove the directive. | None. |

Delete a fact-bearing comment only after its fact has a new home: a fix, a record, an enforcement, or a created issue. This gate keeps the sweep from losing information.

### F–G. Get approval

Collect every route that needs approval into one question. An issue is an external write that other people read, so create it only after the user approves it. If the user does not answer, keep the draft issues in the report and leave those comments in place.

### H. Apply the routed changes

Apply one finding at a time, so a failure names its own cause. Delete each comment in the same change that gives its fact a new home.

### I–J. Verify

Rerun the commands from A. Compare each result with the baseline. If a change causes a new failure, revert that change. Report its finding as open, with the failure.

### K. Offer a ratchet gate

If the project has no gate against new comments, offer one. First offer a rule that the toolchain already has, for example ruff `ERA001` for commented-out Python code. Next, offer a comment-count baseline that may only fall. Add a gate only after the user approves it.

### L. Report

- The scope, the base revision, and the number of sweeper runs.
- Deleted comments by class, with counts.
- Slices rejected and rerun at audit, and comments reclassified at audit, with the reason for each.
- Code changes, with their check results.
- Decisions moved, with the destination paths.
- Issues created, or draft issues with their text.
- Constraints encoded, and constraints left open.
- The gate offer and the decision of the user.
