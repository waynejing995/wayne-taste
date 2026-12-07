# Findings, evidence, and report

Read at steps I-J of `wayne-ui-ux-audit`.

## Evidence tags

Every finding carries one or more of these, and never none:

| Tag | What it means | How it is earned |
| --- | --- | --- |
| `[seen]` | Visible on a captured screenshot of the real UI | Path to the screenshot, with the journey, step, viewport, and theme |
| `[measured]` | A number from the running page | Contrast ratio, `scrollWidth`, tab order, computed colors, or an accessibility-tree name |
| `[source]` | A fact from code, a design-system page, or a HIG heading | File, heading, and a one-line quote |

A finding that is only reasoned about, with no tag, is a hypothesis. Drop it, or convert it by walking the journey again.

## Severity

| Rank | Use when |
| --- | --- |
| P0 | The user cannot complete the journey, or an accessibility failure, or a contrast failure on the primary path |
| P1 | The user can complete the journey, but with extra steps, lost context, hidden data, or a reversible-action treated as irreversible |
| P2 | Polish: leftover copy, unused space, inconsistent capitalization, a valid hidden primitive whose focus ring is delayed |

A P0 with no `[measured]` or `[seen]` tag is a P1 until the measurement exists. A P1 on a journey that was not walked is a limit, not a finding.

## Second voice

Use this step only when the owner asks, or when the first pass cannot decide an interaction. Send a `task` subagent on `magpie/copilot/gemini-4-neon` (the `ux-designer` role) the journey names, the screenshots, and the surface type. Send no code, no statechart, no existing findings, and no expected verdict. Ask it to list issues visible on the images, with a suggested rank, and to skip anything it cannot see.

If the second-voice call fails, skip it. Do not retry on another model. Record the skip in the limits section.

Adjudicate each of its items in the merge:

- Adopt it when you can attach `[seen]` or `[measured]` from the walk.
- Reject it when the screenshot is from a state the user never sees, or the item is already owned by another finding, or it is a decoration on an operations console. Write the reason in one line.

## Report

```text
## UI/UX audit: <product or surface>

### Summary
<two or three sentences. Verdict: Pass / Needs work / Blocked. P0 count, P1 count, P2 count. One line on the limits that bound the verdict.>

### Journeys walked
- <name> — <entry> to <end> — <theme, viewport>

### Limits
- <what was not exercised, and why>

### Findings

#### P0
- **What**: <the problem, in the user's terms>
  **Where**: <journey, step, viewport, theme>
  **Evidence**: `[seen]` <path> / `[measured]` <number> / `[source]` <file › heading>
  **Why**: <the principle or checklist>
  **Fix**: <the smallest change, naming the existing primitive>

#### P1
...

#### P2
...

### Statecharts
<one mermaid block per branching journey, or none>

### What to keep
<specific patterns that worked under the fixture>
```

Include only the sections that have content. Summary, Journeys, Limits, and Findings always appear. A run with no P0 or P1 findings is still a report, because the Limits section is the claim of coverage.
