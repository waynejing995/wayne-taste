# Execution-readiness review protocol

Use this protocol for the independent execution review of a drafted plan. The [plan contract](plan-contract.md) owns the required information. The [source-fidelity protocol](source-fidelity-review.md) owns faithfulness to the upstream sources. This review asks one question: can a fresh `wayne-work` agent execute this plan from the plan and the repository, without product redesign or invented behavior?

Judge the plan as written:

- Do not repair the plan in your head.
- Do not assume that the author knows something that the plan omits.
- Do not accept a unit that sounds reasonable if its inputs, symbols, or decisions do not exist yet.

## Dependency closure

Read the units in order and simulate the execution.

- Every input that a unit consumes is already in the repository, or an earlier unit in this plan produces it. A forward reference is a failure.
- Every output that a unit produces has a named consumer, or the plan states that the output is terminal. An orphan output is dead state.
- The order follows real data dependencies and control dependencies, not the order of the narrative. If unit N reads what unit N+2 writes, the order fails.

## Unit shape

Read [the plan contract](plan-contract.md) section 3 and check every unit against it:

- the size of the unit (3.1)
- what the unit names as a dependency, and whether two independent units share a file (3.3)
- how the unit defines each interface that it creates or changes (3.5)

Compute the `## Unit Graph` again from the dependency lines of the units (3.4). A graph that disagrees with those lines fails.

## Real files and symbols

- Every `path::symbol` resolves in the repository at the reviewed revision, or the plan states that the unit creates it and where.
- A surface that was renamed, moved, or deleted, and that the plan cites as if it exists, fails.
- An interface change names its callers and its external consumers. If the repository shows a caller that the plan does not list, that is a failure, not a detail.

## Closed control logic

- Each unit states concrete behavior: the branch conditions, the error paths, the failure paths, and the ordering or state timing that matters. Each unit also states what is out of scope on purpose.
- Vague direction is not executable. "Handle errors appropriately", "update the relevant callers", "refactor as needed", and "wire it up" are failures. Two implementers would build different systems from those words.
- The plan can silently select a product behavior that no approved source decided. That is an upstream gap, not a plan detail. Report it as a decision that the plan may not make.

## Ownership and coverage

- Every unit owns its test work explicitly.
- Every U scenario in the plan binds to exactly one unit. A scenario with no unit fails, and a scenario shared by two units fails.
- The E block is a read-only snapshot. A plan that advances, edits, or re-owns E status fails.
- At least one unit advances each E row, unless the source owns a decision that no E contract applies.
- The verification of each unit is observable. The reader can tell what to run or inspect, and which result means done.

## Cleanup and placeholders

- The plan classifies each replaced function, route, job, configuration, and public interface as dead, legacy, or shared. The repository must support the classification. An assertion is not sufficient.
- No placeholder remains: no `TBD`, no unnamed file, no unresolved alternative, and no "decide during implementation".

## Scope evidence

Compare the git state at freeze time with the declared allowed mutation paths. An authored change to the repository is a scope failure. The plan is under `<state>/plans/`, outside the object store. Git evidence is sufficient. Do not scan unrelated files.

## Non-oracles

These items are never evidence of readiness: headings, section order, table shape, ID prefixes, keyword or substring matches, regex, scripts, and agreement with the template. A plan can have every heading and still be unexecutable. A plan can reorder or merge sections and still be complete. Read for meaning.

## Reporting

Report each defect at the smallest surface that owns it: an upstream gap, plan content, template guidance, or a transcription error in the coverage map. Severity follows the harness definitions. A unit that a fresh agent cannot execute as written is a BLOCKER. Return the JSON object that the harness provides, with no prose around it.
