# Wayne plan contract

This file states what a plan must contain and how the author cuts its units. `SKILL.md` owns the steps that produce the plan. The three review protocols own the review criteria. `../../_shared/pipeline-id-contract.md` owns the identifier namespaces.

A fresh `wayne-work` agent and the reviewers read the plan for meaning. The reviewers decide whether information is missing, ambiguous, duplicated, or disconnected. These items never prove that a plan is correct or complete:

- headings, heading order, section counts, and table shape
- ID prefixes, keywords, substrings, regex, and scripts
- backticks, punctuation, arrow count, and sentence form
- hash ledgers and agreement with the template

The template is a starting layout. The author may combine, rename, or reorder sections if the same information stays clear and traceable. If information is absent for a valid reason, the plan states the reason. No exact wording is necessary for that statement.

If future tooling adds a real non-AI consumer of the plan, add mechanical validation only for the interface that the consumer publishes.

## Contents

1. Plan file
2. Plan-level information
3. Units
4. Test Matrix
5. Content rules
6. Blocker
7. Review record

## 1. Plan file

Write the plan in English Markdown to this path:

```text
<state>/plans/YYYY-MM-DD-NNN-<feat|fix|refactor>-<3-5-word-name>-plan.md
```

`<state>` is the directory that `SKILL.md` node S resolved. The plan is not a repository file, and its path is absolute. The filename carries a date, a sequence number, a change type, and a short lowercase name.

The frontmatter identifies the plan and its lifecycle, for example:

```yaml
title: <non-empty title>
type: <feat|fix|refactor>
status: active
date: YYYY-MM-DD
origin: <repo-relative spec path, absolute <state>/runs/<topic>/design.md path from wayne-auto-design-task, or none — converged direct request>
decisions: <absolute <state>/runs/<topic>/decision-log.jsonl path or none — no decision log exists>
```

- The filename and the frontmatter agree in meaning.
- A spec path is repository-relative. The paths of an auto-design `design.md`, a decision log, and a test matrix are absolute `<state>` paths.
- `status` is `active` while the author drafts the plan.
- `status` becomes `approved` after one valid review round is adjudicated and its revisions are applied. No further user approval is necessary.
- `wayne-work` accepts only an approved plan.
- The order of the frontmatter keys and the YAML style are not correctness requirements.

## 2. Plan-level information

Organize the plan for a fresh executor. The plan states these items:

- the problem, the approved requirements, the scope boundaries, the decisions, and the rationale
- the repository context, the constraints from active plans, the applicable lessons, and the open questions
- the implementation units in dependency order, and their unit graph
- the affected files and symbols, the cleanup, and the system-wide impact
- the risks, the dependencies, and a link to every authoritative source

Every source requirement maps to at least one unit.

## 3. Units

### 3.1 Unit size

- A unit is one behavior with its own test cycle.
- If a unit carries several behaviors, split the unit along those behaviors.
- An atomic change stays whole, for example a rename or one migration step. The unit says that the change is atomic.
- If a unit has four or more production files, look for a second behavior in the unit.

### 3.2 What each unit states

| Field | Content |
| --- | --- |
| Goal | One closed outcome. |
| Requirements | The source requirements that the unit advances. A pure cleanup unit explains why it has no source requirement. |
| Design surface | The spec component, interface, or ownership surface that the unit realizes, or a statement that the unit is cleanup with none. If the unit departs from that surface, the unit says so and gives the reason. |
| Dependencies | See 3.3. |
| Consumes, Produces | See 3.5. |
| Files | See 3.6. |
| Approach | The concrete control logic. See section 5. |
| Patterns | The existing repository surfaces to follow, when a pattern is relevant. |
| Test scenarios | The U rows that the unit owns. See section 4. |
| E rows | The E rows that the unit advances. |
| Verification | The observable evidence that the unit is complete. |
| Decision trace | Every WHAT-level decision that governs the unit. HOW-only detail needs no invented decision, but its owner and its rationale stay clear. |

The design-conformance review compares each unit with its design surface. Without that field, a plan can satisfy every requirement and build a different system.

### 3.3 Dependencies

A unit depends on another unit only if its own verification needs something that the other unit puts in the repository. That thing is one of these:

- code that the unit imports
- a type
- a generated artifact
- behavior that the tests of the unit exercise

Rules:

- Each dependency names that thing.
- A dependency points only to an earlier unit.
- A unit with no dependency says that it is independent.
- Independent units list disjoint files.
- If two independent units need the same file, remove the overlap. Make one unit depend on the other, or move the shared edit into a unit that both units depend on.

A contract unit removes a dependency that exists only for signatures and types:

- If later units need only the signatures and types of an earlier unit, split those into a contract unit.
- A contract unit contains definitions and stubs that compile. It contains no behavior.
- The implementation and its consumers then depend on the contract unit. They do not depend on each other.
- Make a contract unit only if the verification of each consumer passes against the stubs.
- If the tests of a consumer exercise the real behavior, that consumer keeps its dependency on the implementation.

### 3.4 Unit graph

- A plan with two or more units has a `## Unit Graph`. A plan with one unit has no graph.
- The dependency lines of the units own the dependencies. Derive the graph from those lines.
- The graph shows each unit, the units that it depends on, and its level.
- A unit with no dependency has level 1. Each other unit has a level one higher than its deepest dependency.
- After the table, state the number of levels and the longest chain.
- If the longest chain is longer than half of the units, state for each link what forces the order.

`wayne-work` runs in parallel only the units that the graph leaves independent.

### 3.5 Interfaces

- `Consumes` and `Produces` identify the repository-relative file, the most specific useful symbol, the owner, the input and output shape, and the role.
- What a unit consumes from an earlier unit must agree in meaning with what that earlier unit produces.
- Write each created or changed interface as its definition. The definition gives the name, the typed parameters, the return type, the error behavior, and the fields of each data shape.
- An interface definition is normative. The worker writes the body and does not redesign the interface. Every consumer reads the same definition.

### 3.6 Files and symbols

- Each file entry says create, modify, or delete, and describes the concrete work.
- Paths are repository-relative.
- Read the repository to verify each existing path and symbol.
- Identify each future symbol as an output. Do not write a future symbol as if it exists.
- Use the most specific surface, and use the same surface in every entry. A new field or method is `Type.member` in both `Produces` and `Files`, although the member does not exist yet.
- `Modify` requires the path to exist. It does not require the future symbol to exist.
- Do not widen `Type.member` to `Type`, and do not remove its owner, only to make two entries equal.

### 3.7 Identifiers

- Assign each `I<number>` and each `U<number>` once. Do not renumber it in any revision of the plan.
- If you reorder units, each unit keeps its number.
- If you split a unit, the original concept keeps the original number. The new unit gets the next unused number.
- If you delete a unit, its number stays unused.

`wayne-work` writes U status against these numbers, and `wayne-checkpoint` carries them. A renumbered plan breaks the references that were written against the old numbers. Deepening is the step most likely to renumber by accident, because a reordered list looks tidier when its numbers start at one.

## 4. Test Matrix

### 4.1 E rows

The linked test-matrix artifact owns the E contract.

- Copy the complete E rows into the plan: their meaning, IDs, columns, order, wording, and `⬜` status.
- Do not author, drop, normalize, or advance an E row.
- If the upstream owner decided that no E contract applies, keep that decision and its reason.
- The copy in the plan is a read-only aid for execution. It is not a second owner of E status. Only `wayne-verify` changes E status.
- At least one unit advances each E row, unless the source owns a decision that no E contract applies.

### 4.2 U rows

Write the U rows against real implementation units. A Markdown table is the recommended view:

```markdown
| ID | Owner | Seed | Surface | Scenario | Status |
|---|---|---|---|---|---|
```

Each U row:

- has a stable ID and exactly one owning unit, and that unit exists
- says whether it re-authors a source seed or adds coverage that planning found
- names the real repository-relative surface that it exercises
- states the concrete preconditions or inputs, the action, the branches where relevant, and the observable outcome in natural prose
- starts at `☐`, which only `wayne-work` advances
- keeps the layer of its source seed

The layer rule: a `property` seed keeps its invariant and its generator tool (`Hypothesis` or `fast-check`). A `differential` seed keeps its oracle. Do not downgrade a `property` seed to one example-based unit test unless a drop reason with evidence supports the change.

Every feature-bearing unit owns useful U coverage. A unit that bears no feature explains why no U row applies.

### 4.3 Source seeds

- Account for every source seed once. Map the seed to a U row, or record a drop reason with evidence. Never do both.
- When you re-author a seed, you may change the unit surface and the wording.
- A re-authored seed keeps every obligation of the source seed. The obligations are the accepted and rejected behavior sets, boundary classes, ordering, state timing, quantities, modality, negation, and every other qualifier.
- Do not narrow, widen, normalize, or omit those obligations.
- A drop reason shows, from approved sources and repository evidence, why no U row is necessary. A drop reason must not discard or weaken the behavior of the seed.

A small table is the recommended view for dropped seeds:

```markdown
### Dropped Seeds

| Seed | Reason |
|---|---|
```

The source-fidelity review compares each original seed, in its context, with its U row or its drop reason. A changed obligation fails the review, and the plan returns to revision.

## 5. Content rules

- Name the actual branches, failures, inputs, actions, and expected results.
- The execution-readiness review decides, in context, whether the wording is specific enough.
- Pseudocode and diagrams give direction only. They are not implementation written in advance. Interface definitions are the exception (3.5).
- Do not put implementation commands, commit recipes, or unrelated changes into the plan.
- Do not claim that an execution-time unknown is resolved. Defer it with a reason, and only if it cannot change approved WHAT-level behavior.
- Implementation can require a choice that neither the source nor the plan covers. Such a choice concerns behavior, compatibility, migration, ownership, failure, or a public interface. The plan is then incomplete, and it returns to the user.

## 6. Blocker

If an active conflict exists, or no owner holds the E contract, do not create a plan. Return a compact blocker with these facts:

```text
STATUS: BLOCKED
REASON: PLAN_CONFLICT or MISSING_E2E
ARTIFACTS: <semicolon-separated artifact paths>
OWNER: product-design or test-design
<one concise Chinese explanation>
```

- `PLAN_CONFLICT` belongs to product design. `MISSING_E2E` belongs to test design.
- Name the real source artifacts.
- Explain the blocking gap in concise Chinese.

The example is a shared convention for communication. Its line count and its exact form are not requirements.

## 7. Review record

### 7.1 Design conformance

The design-conformance voice needs a living spec or a `wayne-auto-design-task` `design.md`. If the origin has neither, the plan records this line, and two voices run:

```text
Design conformance: none — <reason>
```

A declared voice that does not apply is not a downgrade. A voice that is silently omitted is.

### 7.2 Review Adjudication

The plan owns one `## Review Adjudication` section. The section records how each review finding was classified and what happened to it. `../../_shared/finding-adjudication.md` owns the dispositions and the gate. Do not create a separate artifact for this record.

Write one row for each finding:

| Field | Content |
| --- | --- |
| Finding | `F<number>` and the reviewer voice that raised it |
| Disposition | `CARRIER_LOSS` / `REAL_DEFECT` / `CHALLENGES_DECISION` / `UPSTREAM_GAP` |
| Decision | the `D<number>` it rests on, or `none` |
| Evidence | the bytes the classification rests on |
| Action | the revision made, the route taken, or `none — non-blocking` |
| User outcome | `stands` or `reopened` for `CHALLENGES_DECISION`, and `n/a` for every other disposition |

- A finding recorded `stands` is permanently non-blocking for this plan.
- `reopened` ends the plan. The reversal is an upstream decision record, so the plan returns `PLAN_CONFLICT`.
- After the single review round, the main agent checks each revision. The revision must close its finding and change nothing outside that finding. Record that check in the row of the finding.
