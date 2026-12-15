# Unit audit and commit

`SKILL.md` node H loads this file before the first unit reaches H. The main agent does every step in this file.

## Audit

Inspect the actual diff of the unit against only the corresponding approved plan unit. Do not trust the summary of the worker.

- Confirm that the diff implements that unit: its goal, named interfaces, consumes/produces, allowed write set, test scenarios, and verification command.
- Confirm that the diff changes nothing that the unit does not own.
- Judge by reading the diff against the unit text. CLI output, regex, keywords, and validator status cannot replace that reading.
- A change that the unit does not cover fails the unit. Return it to Plan or to the user. Do not normalize it into the diff.

Audit scope:

- If several finished units await audit, the main agent may dispatch parallel read-only audit subagents, one for each unit. Each subagent reads only the contract and the diff of its unit.
- Do not broaden a unit audit past the unit: not to the complete spec, not to the decision log, and not to other units.
- This audit covers a decision only if the unit contract already carries the decision. Everything else belongs to J.

## Isolated units

- Before you commit the unit of an isolated worker, compare the patch that the worker reported with the applied working tree. A dropped hunk or a wrong merge must not pass silently.
- Confirm that the source repository outside the checkout is still clean.
- If the tool reports an apply-back conflict for an isolated unit, reopen that unit on the new HEAD. Do not normalize the conflict.

## Shared paths and shared integration

- A shared path does not make two units atomically coupled. Each unit keeps its own commit.
- If the paths of a unit still hold uncommitted changes of another unit, commit the unit through a separate index (see Shared-path commit).
- If the patch of that unit cannot be isolated, commit the first unit. Then reopen the later unit on the new HEAD.
- A main-owned shared integration edit or check waits until all of its producers pass audit and commit. Then do the integration edit and run the integration checks that the plan defines. Do this before you dispatch the units that depend on it.
- Reject cross-owner writes in shared-checkout mode.

## U status

Only after each real unit test passes, change the plan-owned U rows of the unit from `☐` to `☑`. Never edit the U scenario text, the E snapshot in the plan, or an authoritative E row or its `⬜` status.

## Commit

Commit the unit immediately after the U status update. Make one commit for each unit, in dependency order, one at a time.

- Name the repository paths of the unit explicitly: `git add -- <paths>`, then `git commit -s -- <paths>`. Never use `git add -A`, `git add .`, or a bare `git commit`.
- The pathspec commits only those paths. What the user staged before the run stays staged and stays out of the unit commit.
- Include a main-owned shared integration edit with the unit whose contract requires it.
- If two units are atomically coupled through one edit, commit them together and give the reason in the message.
- Never commit a `<state>` artifact.
- The message and the identity follow the global Commit Format. The title has the Jira ticket of the plan or a `feat:/` or `fix:/` prefix, and the unit ID. `[why]` comes from the unit goal. `[how]` comes from the approach.
- Record the SHA against the unit in Work state. The parent of the first unit commit is the base of the range that L gives to review.
- A reopen from J adds a new commit for that unit. Never amend, squash, or rewrite an earlier unit commit.

## Shared-path commit

If uncommitted hunks of another unit are in the same paths, the commands in Commit take those hunks too. Use a temporary index that holds only the patch of this unit, and pass no pathspec:

```bash
export GIT_INDEX_FILE=$(mktemp -u)
git read-tree HEAD
git apply --cached <unit.patch>
git commit -s
unset GIT_INDEX_FILE
git reset -q -- <paths>
```

- The last command makes the real index match the new HEAD for those paths.
- The other staged paths of the user stay untouched. The hunks of the other unit stay in the working tree.
- `<unit.patch>` is the `## Patch` block that an isolated worker returns ([worker contract](implementation-worker.md)).
- Never rebuild the patch from `git diff` of the shared tree. That diff also contains the other unit.
- If `git apply --cached` fails, the patch is not isolated. Commit the first unit and reopen this unit on the new HEAD.
