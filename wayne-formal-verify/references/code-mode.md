# Code mode and resync

Load this for the code and resync modes. It owns target choice, the in-repository layout, the coverage record, the resync pass, and the outcomes.

## Choose the target from the code

If the user named an area or a bug, start there. Otherwise choose the strongest target in the repository, not the easiest one: a promise the code makes, where a break harms users and tests rarely reach the case that breaks it. Typical targets are a lock or lease protocol, a state machine with crash and restart paths, a hot-deploy handoff between an old and a new process, a migration that must not lose or duplicate rows, and an idempotent retry. Ask the user only for what the code cannot show.

## Layout in the repository

```text
formal/<area>/
  lean-toolchain     installed Lean release, one line
  claims.txt         the theorems the report calls proved, one per line
  Model/             the layered model (references/modeling.md)
  MANIFEST.sha256    written by the gate
  VERIFY.md          the coverage record and the rerun recipe
  .gitignore         build.log, .lake/
```

Copy `lean_gate.sh` and `mutation_check.sh` into `formal/` once, so that the check runs without this skill installed. If the repository has a skill directory that its agents load, also write a project-local skill there that names the area and the covered paths in its frontmatter, and points to `VERIFY.md`. Otherwise, add one line to the nearest `AGENTS.md` or `CLAUDE.md`: "A change to `<covered paths>` reruns `formal/<area>/VERIFY.md`." Without that pointer the next agent never learns that the check exists.

## Coverage record

`VERIFY.md` is written for an agent that reads it cold, mid-change, and has never seen the model. It uses the real commands, paths, and names of the repository, and it holds no placeholder.

```markdown
# Formal check: <area>

<One sentence: the property. One sentence: the harm when it breaks.>

sync_commit: <full SHA at which the model was last confirmed to describe the code>
tool: Lean <release>[, Veil <tag> at <commit>]
run: bash formal/lean_gate.sh formal/<area> [--veil <prebuilt Veil path>]
able-to-fail: bash formal/mutation_check.sh formal/<area> formal/<area>/breaks/<name>.patch --property <theorem> --witness formal/<area>/breaks/<name>.lean

## Covers
| Property (theorem) | Files and functions | Bound | Obligations |
| --- | --- | --- | --- |
| <theorem name> | <path>::<function>, … | none / <instance or depth> | OBL-… |

## Does not cover
- <path or behavior left out, and why>

## When a change touches covered code
1. Run the check. A pass on an old description proves nothing; read the diff since sync_commit first.
2. If the model no longer describes the code, update the model from the code, rerun, and rerun every break in breaks/.
3. If a theorem fails, replay its counterexample against the code. A step the code cannot take is a model error. A trace the code can follow is a bug: report it, do not weaken the theorem.
4. Move sync_commit only after the model describes the code at the new commit and the check passes.
```

Keep one break patch per property in `formal/<area>/breaks/`, with its witness module beside it (Lean core only). Each patch removes or reorders one guard that the property depends on, and `mutation_check.sh` must report it as caught at that property.

## Resync pass

Use this when covered code changed without a rerun: a merge, an edit made without the check, or drift across many commits. Edit only the verification (the model, `claims.txt`, the breaks, `VERIFY.md`). Do not edit product code unless the user asks.

1. **Find the checks.** Find each `VERIFY.md`, or the project-local skill that points to one. If none exists, switch to code mode. If a record has no `sync_commit`, use the last commit that changed the verification files, and say so.
2. **Run each check as it is,** before you change anything, and record the result. A pass means only that the old description still holds.
3. **Read every change to covered code** from `sync_commit` to `HEAD`, with its commit message. Follow renames, splits, and moves. Look for new code that writes the guarded state. Classify each change:
   - **No effect**: it alters nothing the model describes. Check this against the model, not against the commit message.
   - **Shape changed**: one atomic step is now two, a branch was added or removed, a check moved, a new path reaches the guarded state, or a value has a new range. The model must change.
   - **Promise changed on purpose**: a doc comment, a test, a changelog, or the commit message says the behavior is intended. The property changes, and the report cites that evidence with the old and new wording.
   - **Promise may be broken**: the code changed and no evidence says the promise changed. A failure that follows is a bug candidate.
4. **Update from the code, not from the result.** Write the update before you rerun. Keep one atomic step in the code as one step in the model. Keep the bounds unless the change makes them wrong; say so if you reduce one.
5. **Rerun and judge.** On a pass, run the break patches again, and write a new break for each new guard. On a fail, replay the counterexample against the code step by step: a step the code cannot take means the model is wrong; a trace the code can follow is a bug. Name the commit that introduced it. A cheap reproduction against the real code may go into the report as evidence; do not commit it to product code.
6. **Update the record.** Update the coverage, commands, bounds, obligations, and `sync_commit`. Do not move `sync_commit` for a blocked check. Follow `VERIFY.md` once as the next agent would.

## Outcomes

Give each check exactly one outcome per run:

- **in sync**: no change since `sync_commit` alters what the check describes, and the check passes.
- **updated**: the model now describes the new code, and the check passes. Its breaks are still caught.
- **bug**: the model describes the current code, and the code breaks the property. This is a finding about the code, not drift.
- **blocked**: the check could not be brought back in line or could not run. Say exactly why.

A check can be both `updated` and `bug`. If a check passed before the update and fails after it, say that the old pass was on a stale description. Put verification updates in a commit of their own, separate from any product fix.
