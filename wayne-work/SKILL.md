---
name: wayne-work
description: "Executes an approved Wayne plan across its unit dependency DAG: validates inputs and scope, dispatches ready units in parallel, establishes requested RED evidence, verifies each unit, audits and commits each unit as it finishes, simplifies the full diff once with wayne-simplify, checks owned U rows while preserving E rows, proves the full diff, and hands off to wayne-code-review. Use for ‘build this’, ‘implement/execute the plan’, ‘start working’, ‘let's build’, or equivalent Chinese implementation requests with a durable plan."
---

# Wayne Work

Execute one approved implementation plan to verified, review-ready commits, one per plan unit.

## Boundary

This skill owns these items:

- implementation, and tests as the work proceeds
- the tracking of the plan-unit DAG
- integration
- one commit for each audited unit
- U status updates
- the single refinement pass over the full diff
- the final work handoff

This skill owns three scopes and never merges them:

1. the per-unit conformance audit, as each unit finishes
2. the single refinement pass over the combined full diff, after all units commit
3. the single workflow-level compliance gate over the full diff

Do not redesign approved behavior, write a new plan or test matrix, change E status, branch, push, open a PR, verify, or ship. Do not review code quality. That review stays with `wayne-code-review`.

The plan, the decision log, the test matrix, the repository instructions, and the dirty baseline are source contracts. Read `../_shared/pipeline-id-contract.md`. Take each ID only from the structure that defines it. Never renumber an upstream artifact.

## Flow

```mermaid
flowchart TB
    A["Check plan and capture baseline"]
    B{"Complete and consistent?"}
    X(["Return blocker"])
    C["Record unit DAG and write sets"]

    subgraph cluster_unit["ready-frontier scheduling, per-unit execution, audit, and commit"]
        D["Select ready frontier"]
        E{"Subagent isolation available?"}
        R["Dispatch ready workers; await one finished unit"]
        P{"Workers started?"}
        F["Inline fallback on recorded dispatch error"]
        N{"Apply-back conflict?"}
        G{"Unit verification passes?"}
        T["Fix observed failure"]
        H["Audit finished unit; tick U rows; commit"]
        I{"Unfinished units remain?"}
    end

    S["Simplify full diff once"]
    J["Run integrated compliance gate on full diff"]
    K{"All gates pass?"}
    M["Reopen affected unit"]
    V["Record S violation"]
    L(["Checkpoint commit range for code review"])

    A --> B
    B -->|"no"| X
    B -->|"yes"| C
    C --> D
    D --> E
    E -->|"yes / every ready unit isolated"| R
    E -->|"no / disjoint write sets only"| R
    R --> P
    P -->|"yes"| N
    P -->|"no"| F
    F --> G
    N -->|"yes / reopen on new head"| D
    N -->|"no"| G
    G -->|"no"| T
    T --> G
    G -->|"yes"| H
    H --> I
    I -->|"yes"| D
    I -->|"no"| S
    S --> J
    J --> K
    K -->|"no / implementation finding"| M
    M --> C
    K -->|"no / missing S record"| V
    V --> S
    K -->|"yes"| L
```

## Process

Every step has a scope label:

- A `[per-unit]` step reads the contract and the diff of one unit.
- A `[whole-workflow]` step handles the complete inputs or the full diff of the run. Repeat it only where the Flow requires.
- A per-unit check never replaces a whole-workflow step.
- The whole-workflow gate never runs inside the unit loop.

| Scope | Steps | Runs | Reads | Compliance agent |
| --- | --- | --- | --- | --- |
| `[whole-workflow]` setup | A | once | all source contracts and starting baseline | no |
| `[whole-workflow]` DAG scheduling | C | before execution, and again if a unit reopens | unit contracts, dependencies, write sets, current task state | no |
| `[per-unit]` dispatch and wait | D, R, F | as units become ready or retry | ready unit contracts, active worker handles, unit diff | no |
| `[per-unit]` verify | G | per finished unit or retry | that unit's contract, diff, and verification command | no |
| `[per-unit]` audit and commit | H | as each unit passes G, with commits in dependency order | that unit's contract and actual diff | optional parallel read-only audit subagents, and main commits |
| `[whole-workflow]` refinement | S | once after the last unit commit, before J | the full diff from baseline and Simplify's Work-integration contract | no |
| `[whole-workflow]` gate | J, L | once per full diff | complete spec, decision log, plan, all units, full diff | yes — one fresh read-only agent |

### A. [whole-workflow] Check the plan before starting

Read the inputs in this order:

1. Resolve `<state>` with `STATE=$(bash <skill-dir>/../_shared/scripts/wayne-state-dir.sh)` before you read or write the plan or any other `<state>` artifact. If the resolver fails, report the failure and stop. Never fall back to a repo-local `.wayne/` or to `/tmp`.
2. Read the repository instructions, the approved plan, the decision log, the test matrix, and the referenced spec completely. The plan is under `<state>/plans/`, at an absolute path. H writes U status there.
3. Read `$STATE/runs/<topic>/context.md` and `$STATE/context.md` ([context model](../_shared/context-model.md)). If the task file is missing, first run `wayne-context-init` for the topic as its own stage.

Do not start implementation until all of these conditions are true:

- The plan is approved, and no other active plan conflicts with it.
- Every unit specifies its goal, dependencies, consumes/produces, files, approach or design, patterns, test scenarios, U and E ownership, and verification.
- Each required U row exists exactly once in the plan.
- Each required E row exists exactly once in the carried test matrix, and the E snapshot in the plan matches that matrix.
- Every planned file change is within the scope that the repository and the plan allow.
- No unresolved decision can change the implementation.

Deferred items:

- Assign each `Deferred to Implementation` item to one unit.
- Work may answer only a mechanical question that is directly observable in the repository or in the runtime. Record the evidence in Work state.

Missing answers:

- A missing answer can change behavior, scope, ownership, failure handling, compatibility, migration, or a public interface. If it does, stop and ask the user.
- Return the answer to Plan for revision and re-approval before you implement it.
- Do not invent missing rows, choose between conflicting sources, or choose a default.
- Do not implement partially around a protected file.

If the run is blocked, return the blocker contract of the task. Give the reason, the affected artifacts, the owner, and an explanation for the user. Shared layouts are examples for communication. Exact bytes or line counts matter only if the caller requires them explicitly.

When these checks pass, capture the run baseline: the starting HEAD, the branch, the status, the existing dirty paths, and the source artifacts.

- Keep the run baseline unchanged.
- Do not create a branch.
- If a dirty path of the baseline is in the write set of a unit, stop and ask the user. A unit commit cannot separate the edits of the user from the edits of the unit.

### C. [whole-workflow] Record unit DAG and write sets

The main agent records the unit dependency DAG in Work task state before any implementation starts:

1. Build the unit dependency graph. Use the full contract of each unit, the relevant decisions, the dependencies, the consumes/produces, and the exact write set. If the plan has a `## Unit Graph`, start from it.
2. Track the status in Work task state. No provider-specific task tool is necessary.
3. If the host has no subagent isolation, assign each path one owner.
4. Keep these items main-owned: the matrix, the checkpoint, the shared integration files, the scope state, and the full verification. Remove them from the worker write sets.
5. Record every unfinished unit in Work task state with its dependencies and its write set. Record `S`, `J`, and `L` after the units.
6. Show the DAG to the user before you go to D.

Example with three units, where I1 and I2 are independent and I3 needs both: record `I1 (deps: none, write set: …)`, `I2 (deps: none, write set: …)`, and `I3 (deps: I1, I2, write set: …)`, then `S`, `J`, `L`. Example with one unit: record `I1 (deps: none, write set: …)`, then `S`, `J`, `L`.

If J reopens a unit:

- Keep the completed work and the existing commits.
- Mark the affected unit, and each dependent unit that the reopen invalidates, as unfinished in Work task state. Do this before D dispatches again.
- Do not reset the run baseline.
- Do not dispatch a worker from C.

### D. [per-unit] Dispatch ready units

The main agent prepares and dispatches one worker agent for each ready unit. A unit is ready when all of its dependencies passed the audit and the commit in H. Dispatch ready units while other workers run. Never wait for a batch.

Before you dispatch a ready unit:

1. Read its real source and its existing tests.
2. Confirm its inputs, its outputs, and its named consumers.
3. If the code contradicts an assumption of the plan, stop and return the conflict to planning.

Build the packet of each worker from exactly what H audits:

- one fixed unit ID
- the full goal, decisions, approach, named interfaces, and consumes/produces
- the exact allowed paths
- the test scenarios of the unit
- the verification command of the unit
- the interface definitions that the unit produces and consumes, copied from the plan
- the anchors that your reading found:
  - each edit site as `path::symbol` with its current line range
  - the test file and the test names
  - the location of the pattern to follow

If you read a fact and omit it from the packet, the worker reads it again.

Give the worker the packet together with [the worker contract](references/implementation-worker.md) verbatim. That file owns the authority of the worker, the prohibitions, the evidence duty, and the return format with its four statuses. Do not paraphrase it. Do not make the worker find the plan content again.

Isolation and parallel dispatch:

- **Host with subagent isolation** (in omp, `isolated: true` on the `task` tool). Dispatch every ready unit with isolation. Units with overlapping write sets may then run in parallel. The tool creates the worktree and applies successful changes back to the parent. Never create, inspect, or manage a worktree yourself. If the tool reports an apply-back conflict, reopen that unit on the new HEAD.
- **Host with no subagent isolation** (for example codex). Run in parallel only ready units whose dependencies passed H and whose write sets are disjoint. If two ready units share a path, dispatch one fresh worker agent at a time and record the conflicting path.
- Serial execution never permits inline implementation.
- **Worker model.** Coding workers and testing workers must use only the default `task` role model or `small-model`. Never promote such a worker to Opus or `highend-nonopus`. If a worker is stuck or hits a model error, stop and ask the coordinator for help instead.

Dispatch errors:

- A worker dispatch counts as started only when the tool returns a real worker handle or a result.
- If the tool is unavailable or the dispatch fails, quote the exact error in the handoff and in the final result. Then use the inline fallback in F.
- Never claim parallel execution after a dispatch error.
- Outside that recorded fallback, the main agent does not implement units.
- The main agent owns the scope, the shared integration, U status, unit commits, and the full-diff refinement in S. It also owns the audits of actual diffs, or the dispatch of parallel read-only audits.

Handle the result of each worker as follows:

| Status | Action |
| --- | --- |
| `DONE` | The unit enters verification. |
| `DONE_WITH_CONCERNS` | The unit enters verification only if the concern is observational. A concern about correctness, scope, or ownership blocks the unit. |
| `NEEDS_CONTEXT` | You may give the worker existing context from the repository or the plan, and retry the same unit. Never give it a new decision that the main agent invented. |
| `BLOCKED` | Never retry the unit unchanged. See the rules below. |

Rules for `BLOCKED`:

- A gap in a source or in the Plan follows A: ask the user.
- You may decompose a mechanical obstacle inside the same plan unit. Record the revised steps and their dependencies in Work state before you dispatch a fresh worker agent.
- Keep the unit ID, the behavior, the write boundary, and the pre-unit HEAD baseline.
- New plan units or changed unit dependencies need a Plan revision. Do not dispatch them in place of that revision.

Context gaps:

- After you handle a result, take its `## Context gaps` lines. Append each line to `$STATE/runs/<topic>/context.md` under its layer, or under `## Unknown`, with the unit ID as the source.
- The main agent is the only writer of that file in this run. Workers report gaps and do not write the file.
- This write is a context write, not a unit edit. It never enters a unit commit.

### R. [per-unit] Dispatch ready workers and await one result

- Follow the dispatch policy and the isolation policy in D.
- Dispatch every ready unit that is not started and that the isolation rule of the host allows. Do not wait for workers that already run. Then collect one finished worker result.
- If no new unit is ready because the remaining units depend on running workers, await one active worker. Do not dispatch a running unit again.
- When a finished unit completes H and makes a dependent unit ready, return to D immediately. Dispatch the new ready unit while the sibling workers run.

The worker agent follows the execution note of the unit. For test-first work:

- The worker runs the exact unit command before implementation and keeps the non-zero result.
- RED must fail because the behavior is missing, not because of the environment or the tooling.
- The worker diagnoses an unexpected failure before it writes code.
- Never edit, delete, skip, or weaken a locked test to produce GREEN.

### F. [per-unit] Implement the unit

- Change only plan-owned files, and implement the named interfaces exactly.
- Keep the decision semantics, the state ownership, the error behavior, and the existing repository patterns.
- Add tests only if the plan assigns test authorship to this stage. If the tests are locked, they are immutable acceptance inputs.
- Do not add adjacent cleanup, defensive behavior, fallback paths, generalized abstractions, or compatibility work only because they seem useful.
- If such a change is necessary for correctness, the Plan is incomplete. Stop and follow the boundary process in A. Do not expand the unit.

Inline execution is a fallback, not a choice. Use it only after an observable native-dispatch failure whose exact tool error is recorded and quoted.

Every implementer reports the actual paths that it changed and the commands that it ran. No worker commits, and no worker updates the matrix or E ownership. The main agent commits each unit in H.

### G. [per-unit] Verify and repair from evidence

- Run the exact verification command of the unit.
- If the command fails, connect the failure to the smallest source correction. Apply the correction and run the same command again.
- Do not broaden the scope, add a speculative fallback, or use an easier check.
- A provider failure or a tool failure is not a behavioral test result.

### H. [per-unit] Audit finished unit, update U status, and commit

Read [unit audit and commit](references/unit-audit-commit.md) before the first unit reaches H. That file owns the audit rules, the rules for isolated units and shared paths, and the commit commands.

When a unit passes G, the main agent does these steps in order:

1. Audit the actual diff of the unit against only its approved plan unit.
2. Change the plan-owned U rows of the unit from `☐` to `☑`.
3. Commit the unit: one commit for each unit, with explicit pathspecs.

### S. [whole-workflow] Simplify the full diff once

- Run [wayne-simplify](../wayne-simplify/SKILL.md) once over the full diff (`<base>..<last unit commit>`). Run it in the main agent, after H commits the last unit of the DAG and before J. Follow its `## Inside wayne-work` contract.
- Do not run it between units.
- Only a plan that contains a single trivial unit may skip this pass.
- Before J, record the refinement outcome in Work state: the applied and skipped edits and the verification results before and after, or the skip reason.
- If `wayne-simplify` changes code, commit those edits in their own commit with explicit pathspecs: `git add -- <paths>`, then `git commit -s -- <paths>`. Record that SHA in Work state.
- Never amend or squash an earlier unit commit. J then proves the full diff again, with this commit included.

### J. [whole-workflow] Run the integrated compliance gate

Run this gate after all units finish H and after S finishes or records a permitted skip.

1. Run the full verification commands and the lint commands of the plan.
2. Dispatch one fresh read-only spec-compliance agent with the complete decision log, the spec, the plan, all units, and the full diff.
3. The agent flags missing, changed, and extra behavior or files. It reads in context. CLI output, regex, keywords, headings, and validator status cannot replace that reading.

This gate judges conformance to the spec, the decisions, the plan, the scope, and across units. It does not judge general code quality, which stays with `wayne-code-review`.

If the run merged or committed two or more parallel slices, test the integrated HEAD. It must pass the full test suite of the affected units before handoff or push. Targeted per-unit runs never replace a test of the integrated HEAD.

The receipt of the gate covers only the diff that the gate received. That diff goes from the base recorded in A to the last unit commit or simplify commit.

- An implementation finding reopens the affected unit under the same unit boundary. Return to C to update Work state. D dispatches a fresh worker for the unit.
- A gap in the plan or the spec returns to Plan or to the user.
- A correction invalidates the receipt. Run the gate again on the corrected full diff before you continue.

Then audit these items:

- Every unit is DONE, and its produces are consumed where the plan says.
- All requirements and decisions have implementation evidence.
- The diff contains only plan-owned source, authorized U status changes, and work state.
- The starting Git status, the write history of the agent, and the final diff show no mutation of an unrelated input or a locked input.
- Every U row is `☑`, and every E row is still `⬜`.
- An S record exists for the run, and it was recorded before J ran. The record is the refinement outcome with the verification before and after, plus its commit SHA if code changed. For a single trivial unit, the record is the permitted skip reason.
- Every unit has its own commit, or a recorded coupled commit, that contains exactly its audited paths. S has a separate commit if S changed code.
- Nothing is staged or uncommitted except the dirty paths of the baseline.
- The run introduced no branch, push, amend, or downstream action.
- Judge completeness from the code, the tests, and the plan obligations, not from a substring scan.

If the S record is missing:

1. Record the violation in Work state and in the handoff (V).
2. Run S on the current full diff. Commit S edits in their own commit.
3. Run this gate again on the corrected full diff. The second run satisfies the check. It does not erase the violation.

Do not claim completion while a command, a unit, a U row, a decision, or a scope gate is unresolved.

### L. [whole-workflow] Handoff to wayne-code-review

Run this step once for each run, after J passes. It is never a per-unit step.

- Write one packet under `$STATE/checkpoints/` through `wayne-checkpoint` return-only mode or through a canonical contract that the caller supplied. `STATE` is already resolved in A. Do not skip A because checkpoint writes the packet.
- Verify that the file exists, and report its path. If neither mechanism is available, return the shared blocker information.
- The packet includes the plan path, the matrix path, and the review range `<base>..<last commit>`.
- The packet includes the units with their commit SHAs, and the simplify commit SHA if one exists.
- The packet also includes the passing commands, the changed paths, the preserved scope, the residual risks, and `next_agent: wayne-code-review`.
- The final output repeats that literal. It never invokes `wayne-code-review`.

PR Stack plans. If the approved plan defines a `## PR Stack Plan`:

- Execute the units in slice order.
- Record the exact commit range (`<slice-base>..<slice-tip>`) of each completed slice in Work state and in the checkpoint handoff.
- `wayne-ship` can then push each slice branch and open its stacked PR (`--base <prev-branch>`) as each slice completes. Human review and auto-review start before the whole feature is finished.
- Never amend or squash committed units when you cut slice branches.

## Red lines

- Do not implement while a source contract is incomplete or conflicts with another.
- Do not implement inline without an observable, quoted native-dispatch error.
- Do not promote a coding worker or a testing worker to Opus or `highend-nonopus`. Use the `task` role or `small-model`, and ask the coordinator for help instead of a promotion.
- Do not use a provider-specific task API. Do not use a shell process as a substitute for a worker. Do not fall back to serial execution silently. Do not claim parallel success after a tool error.
- Do not run a compliance agent inside the per-unit loop. Do not let a per-unit audit replace the whole-workflow gate. Do not carry a gate receipt over a corrected diff.
- Do not weaken a test, use a hidden substitute command, leave a U row unchecked, or change an E row.
- Do not claim completion without full verification and proof from the actual scope diff.
- Do not mention a database write in a report, a RESULT, or a chat without its details. The sentence that mentions the write also gives the host, container, database name, owner, and command.
- Do not branch, push, amend a unit commit, use `git add -A`, review code quality, verify, ship, or advance to the next stage automatically.
- Do not run bare `next dev --turbopack` on `ovnfs`, and do not leave orphaned dev servers or worker descendants. Before you commit the unit or exit the worktree, follow the dev-server rules in `Before you return` of [the worker contract](references/implementation-worker.md).
