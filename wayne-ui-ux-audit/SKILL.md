---
name: wayne-ui-ux-audit
description: Audits a running web app or ops console under real or stress data in a real browser, not static mocks. Checks journeys, screen states, interaction semantics, component bypass, dark-mode contrast, and accessibility, then reports tagged P0/P1/P2 findings. Use for "UI/UX audit", "audit the console", "real-data review", "why does this look ugly with real data", "UI 审计", or "ux review".
---

# Wayne UI/UX Audit

Review a UI as it behaves with real data, in a real browser, on the journeys its users take. Clean mock data and static component checks miss the failures users hit: long identifiers, concurrent errors, filtered-empty lists, reversed actions, and dark mode with content in it.

## Boundary

Audit an existing, running UI or a build served locally. Designing new UI belongs to `wayne-frontend-design`. Checking a feature's E2E contract belongs to `wayne-verify`. Fixing findings belongs to `wayne-work`.

Never edit product code during an audit. Write the report only. Resolve screenshot and report paths under the run's state directory, never the repository.

## Reference Files

Read each file at the step that names it. Do not preload the set.

| Reference | Read at | Owns |
| --- | --- | --- |
| `references/real-data-protocol.md` | A, C | fixture set, journeys, browser method, unexercised limits |
| `references/statechart.md` | E | user-visible statechart format and redlines |
| `references/component-bypass.md` | F | visible hand-rolled controls versus valid hidden primitives |
| `references/hig-web-lens.md` | G | eight principles and pattern checklists adapted for the web |
| `references/findings.md` | I, J | evidence tags, severity, report shape, optional second voice |

## Flow

```mermaid
flowchart TB
    A["Scope the audit and its journeys"]
    B{"Real or stress data available?"}
    X(["Stop: ask the owner for a fixture"])
    C["Walk each journey in headless Chromium"]
    D{"Journey has branching states?"}
    E["Draw the user-visible statechart"]
    F["Check component semantics and bypass"]
    G["Apply the web HIG lens"]
    H{"Second voice requested?"}
    I["Run the blind screenshot review"]
    J["Merge findings and write the report"]
    Z(["Hand off with P0-P2 and unexercised limits"])

    A --> B
    B -->|"no"| X
    B -->|"yes"| C
    C --> D
    D -->|"yes"| E
    D -->|"no"| F
    E --> F
    F --> G
    G --> H
    H -->|"yes"| I
    H -->|"no"| J
    I --> J
    J --> Z
```

## Process

### A. Scope the audit and its journeys

Record the surface, the user roles, and the primary task of each journey. Name the journeys in the report, one line each, with the entry point and the expected end state. A journey you do not walk goes into the limits list in step J, not silently out of scope.

Read [the real-data protocol](references/real-data-protocol.md) and build the fixture set it lists. Use real data when it exists. Add a stress set when it does not, or in addition to it. If neither exists and the owner cannot supply one, stop at B. Never audit from short clean mock data alone.

### C. Walk each journey in headless Chromium

For each journey, drive the real UI in headless Chromium: real clicks, real keyboard, real waits. Capture a screenshot at each step and the console errors of the run. Take the browser method and the limit rules from the protocol. Do not run static component checks in place of a walk.

### E. Draw the user-visible statechart

For each journey with branching states, read [the statechart reference](references/statechart.md) and draw the user-visible statechart. Add a `%% never` redline for each behavior the user would count as a defect, such as a refresh that clears the selection. Skip this node for a linear journey.

### F. Check component semantics and bypass

Read [the component-bypass reference](references/component-bypass.md). Sort every hand-rolled control you see into a finding or a valid hidden primitive. Check the semantics of each control against the design system the repository already uses.

### G. Apply the web HIG lens

Read [the web HIG lens](references/hig-web-lens.md). Walk its three classes against the journeys: Apple HIG rules, non-overridable project and WCAG contracts, and overridable web-console heuristics. Open the linked Apple HIG page before citing an Apple rule. Cite a contract as a defect, and cite a heuristic as overridable, never as Apple HIG. Skip checklists that the journeys never touch, and list them as not applicable.

### I. Run the blind screenshot review

If the owner asks for a second opinion, or the first pass finds an ambiguous interaction, run the blind screenshot review in [the findings reference](references/findings.md). Otherwise skip this node. The second voice reads screenshots and the journey names only; never send it code, the statechart, or your findings.

### J. Merge findings and write the report

Apply the evidence tags and severity from [the findings reference](references/findings.md). Adjudicate each second-voice point: adopt it with the screenshot as its evidence, or reject it with a reason. Merge duplicates into one finding. Put the unexercised journeys and checklists in the Limits section, each with its reason. Give the summary verdict only after the Limits are written.

Return the report path and the P0 count in one Chinese summary. Route each finding to its owner: visual and token changes to `wayne-frontend-design`, behavior to `wayne-work`. Do not fix anything in this skill.

## Red lines

- Do not claim full journey coverage. A walk that stopped at a dummy LLM response or a missing context repository is a limit, and the report says so.
- Do not treat a screenshot as a measurement. Contrast, overflow, and focus order need browser numbers, and only those numbers earn `[measured]`.
- Do not report a hidden native primitive (`sr-only`, `type="file"`) itself as bypass; report a visible hand-rolled control when either `[seen]` visual divergence from the design system or `[measured]` missing interaction/a11y semantics is observed.
- Do not change the product, the data, or the design system during the audit.
- Do not send internal code names, prompts, or implementation terms to the second voice.

## Lineage

- `dickwu/apple-design-skill`: the eight principles and the HIG pattern checklists, adapted to the web. Native Apple platform material is excluded.
- Journey statecharts, `%% never` redlines, throwaway interactive prototypes, and encoding recurring UI mistakes in types and lint: adapted from the statechart and correction practice used on TRACE.
- TRACE UI audit: the real-data and real-browser method.
