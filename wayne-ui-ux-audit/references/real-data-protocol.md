# Real-data protocol

Read at steps A-C of `wayne-ui-ux-audit`. A UI passes only when it works with the data its users have, so the fixture comes first.

## Fixture set

Use real data when it exists. Use a stress set when it does not, and add it to real data when real data is too clean to show the failures.

| Case | What to create | What it exercises |
| --- | --- | --- |
| Long identifiers | a 40+ character SHA, a UUID, a 200-character path with no spaces | truncation, wrapping, row width |
| Long titles | a title of 200+ characters with spaces and punctuation | two-line clamp, tooltip or detail access |
| Dense table | 1000+ rows, or the largest page the product returns | scroll, sticky header, performance |
| Concurrent errors | two or three failures from different sources in one view | error grouping, retry scope |
| Empty | a resource with zero items | empty copy and the first action |
| Filtered-empty | a filter that matches zero items on a non-empty resource | filtered-empty copy and clear-filter path |
| Stale write | the same object changed by a second session before save | 409 conflict handling |
| Dark mode | the same data in the dark theme | contrast, status colors, chart colors |
| Viewports | 1280 px and 1440 px wide; add mobile only when the product claims it | column budget, collapse behavior |

Record the fixture's source in the report: the database snapshot, the seed script path, or the stress file path. A fixture you cannot name cannot be reproduced.

## Journeys

Write each journey before you walk it: goal, entry point, steps, expected end state, and the failure branch. Walk the journey in headless Chromium with real clicks, real keyboard input, and real waits for network responses. Do not replace a click with a script that sets application state.

Capture one screenshot per step, at the audited viewport and theme. Capture console errors and failed network requests for the whole journey.

Walk the reversible and destructive actions both ways: perform the action, then perform its undo or reopen path. A journey that ends at the first success message is not walked.

## Browser method

Use the headless Chromium that the repository's browser tooling provides, such as the Playwright setup in the project or the `agent-browser` recipes in `wayne-frontend-design`. Take numbers with the browser, not from the screenshot:

- Contrast: read foreground and background colors from computed styles and compute the ratio. Mark the result `[measured]`.
- Overflow: compare `scrollWidth` with `clientWidth` on the table, the row, and the page. A horizontal scrollbar on the primary view is a finding.
- Focus order: press Tab through the primary view and record the order and whether each focused element is visible.
- Accessible names: read the accessibility tree for each icon-only control.

## Unexercised limits

Name every limit in the report, with its reason. Common limits are a dummy or stubbed LLM response, a missing context repository, a third-party sign-in that cannot run headless, or a destructive path blocked by the test environment.

A limit ends the claim it blocks. Write "the sync-failure journey was not walked past step 3 because the context repository is absent" and do not write "the journey works".
