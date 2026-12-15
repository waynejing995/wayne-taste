---
title: <Plan title>
type: <feat|fix|refactor>
status: active
date: YYYY-MM-DD
origin: <repo-relative spec path, absolute <state>/runs/<topic>/design.md path from wayne-auto-design-task, or none — converged direct request>
decisions: <absolute <state>/runs/<topic>/decision-log.jsonl path or none — no decision log exists>
---

# <Plan title>

## Overview

<What changes and why, in two or three sentences.>

## Problem Frame

<The approved user or business problem and its source.>

## Requirements Trace

| Requirement | Owning units |
| ----------- | ------------ |
| R1          | I1           |

## Scope Boundaries

- <Explicit inclusion or exclusion.>

## Context

### Relevant Code and Patterns

- `path/to/file::symbol` — <current behavior or pattern.>

### Constraints from Existing Plans

- <Active-plan constraint, or `none — no active plan constrains this work`.>

### Applicable Lessons

- <Project or Wayne lesson and concrete mitigation, or `none — <reason>`.>

## Key Technical Decisions

- D1 — <Decision and rationale carried from the source.>

## Open Questions

### Resolved During Planning

- <Question — resolution and evidence.>

### Deferred to Implementation

- <Execution-time question — why it does not change approved behavior.>

## File Structure

- `path/to/file` — <responsibility and planned change.>

## PR Stack Plan

<!-- Default to `none — single vertical PR` for one cohesive feature. Split into stacked PRs ONLY for a genuine natural boundary: (1) hot-deploy expand/contract seam where phase 1 must run in production before phase 2, (2) cross-repo boundary, or (3) genuinely independent vertical capabilities that each work end-to-end on their own. Never slice by LOC quota or horizontal layers. -->

| Slice | Branch | Base | Units | Independent vertical capability / seam | Hot-deploy safety |
| --- | --- | --- | --- | --- | --- |
| PR 1 | `<branch-1>` | `main` | `I1, I2` | `<complete vertical capability or phase-1 expand seam>` | `<backward-compatible>` |
| PR 2 | `<branch-2>` | `<branch-1>` | `I3, I4` | `<independent vertical capability or phase-2 cutover>` | `<safe on top of PR 1>` |

## Unit Graph

| Unit | Depends on | Level |
| ---- | ---------- | ----- |
| I1   | none       | 1     |

Levels: <count>. Longest chain: <I1 → I3 → …>.

<One line per link when the longest chain is longer than half the units.>

## Implementation Units

### Unit I1 — <Dependency-ordered unit name>

#### Goal

<One closed outcome.>

#### Requirements

- R1

#### Design surface

- Realizes: <spec component / interface / ownership surface, or `cleanup — none`>
- Deviation: <none | what departs from that surface and why>

#### Dependencies

<`I<number>` — what this unit's verification needs from it; or `none — independent`>

#### Consumes

- `path/to/existing.py::ExistingSymbol` from repository — <role>

#### Produces

- `path/to/new.py::new_symbol` — <its definition and role>

#### Files

- Create `path/to/new.py::new_symbol` — <specific work>
- Modify `path/to/existing.py::ExistingSymbol` — <specific work>
- Create `tests/test_new.py::test_new_symbol` — <specific coverage>

#### Approach

- <Concrete inputs, branches, data flow, failure behavior, and boundaries.>

#### Technical design

none — control flow is fully specified by the approach

#### Patterns

- `path/to/existing.py::ExistingSymbol` — <pattern to preserve>

#### Test scenarios

- U1 — <what the scenario proves>

#### E rows

- E1 — <part of the user path this unit advances>

#### Verification

- <Observable unit-completion evidence.>

#### Decision trace

- D1 — <WHAT-level scope carried by this unit>

## Test Matrix

<!-- Replace this comment with the complete source E table or source E2E-none line, byte-for-byte. -->

| ID | Owner | Seed | Surface | Scenario | Status |
| --- | --- | --- | --- | --- | --- |
| U1 | I1 | <exact source seed identifier> | path/to/new.py::new_symbol | <concrete input/precondition, action, branches, and observable result> | ☐ |

### Dropped Seeds

| Seed | Reason |
| ---- | ------ |

## Dead Code / Legacy Cleanup

- <Dead, legacy, or shared `path::symbol`; caller evidence; approved action.>

## System-Wide Impact

- **Interaction graph:** <Affected callbacks, middleware, events, or consumers.>
- **Error propagation:** <How failures cross boundaries.>
- **State lifecycle:** <Partial-write, cache, retry, or duplicate risks.>
- **Unchanged invariants:** <Behavior that remains unchanged.>

## Risks & Dependencies

| Risk or dependency | Mitigation or owner   |
| ------------------ | --------------------- |
| <Concrete risk>    | <Concrete mitigation> |

## Review Adjudication

<Delete this section only when no review finding was raised.>

| Finding | Disposition | Decision | Evidence | Action | User outcome |
| --- | --- | --- | --- | --- | --- |
| F1 (execution-readiness) | CARRIER_LOSS | D12 | <the bytes the classification rests on> | <revision made> | n/a |
| F2 (design-conformance) | CHALLENGES_DECISION | D7 | <what the reviewer had that D7 did not> | none — non-blocking | stands |

## Sources & References

- **Origin:** `docs/specs/<topic>.md`
- **Decision log:** `<state>/runs/<topic>/decision-log.jsonl`
- **Test matrix:** `<state>/runs/<topic>/test-matrix.md`
- **Repository evidence:** `path/to/file::symbol`
