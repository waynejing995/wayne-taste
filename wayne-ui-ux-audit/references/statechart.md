# Statechart

Read at step E of `wayne-ui-ux-audit`, for a journey with branching states. The chart shows what the user sees and does, not what the code stores.

## What a node is

Each node is a state the user can see: a label, a banner, a row state, a disabled button, an open panel. Name it in the words the screen uses. Do not use reducer names, enum values, route names, or request names as node labels.

Each edge is a user action or a system event the user can notice, such as "clicks Retry", "timer tick", or "request fails". Put the trigger on the edge label.

## Required properties

- Every error or conflict state has an exit edge that the user can take.
- Every loading state has an exit edge: a result, a failure, or a cancel. If the journey has no cancel, record that as a finding.
- Every state that hides data says what remains visible. A refresh state shows the last data.
- Every `%% never` redline names one behavior that must not happen, in the user's terms.

## Format

Use `stateDiagram-v2` in an audit report. The portable-profile rule for specs in `wayne-mind-explode` does not apply to audit reports.

```mermaid
stateDiagram-v2
    [*] --> Loading
    Loading --> Listed: rows arrive
    Loading --> ErrorRetry: request fails
    ErrorRetry --> Loading: user clicks Retry
    Listed --> Refreshing: timer tick
    Refreshing --> Listed: new rows shown
    Listed --> ConflictBanner: save rejected as stale
    ConflictBanner --> Listed: user reloads and reapplies
    %% never: clear the selected row or close the open panel while Refreshing
```

## What the chart is for

Use the chart to find a missing exit, an unreachable state, or a state the user cannot tell apart from its neighbor. Each such gap is a finding in the report. Attach the chart to the report for the journey it describes.
