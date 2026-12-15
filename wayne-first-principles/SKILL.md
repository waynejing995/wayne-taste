---
name: wayne-first-principles
description: "Code-grounded first-principles alignment: inspect the real code first, deconstruct a pain point down to its hidden legacy assumption, irreducible invariant, and concrete code Impact, align with Wayne in one compact Chinese card, then carry the aligned Invariant into _shared/task-prompt.md before dispatching. Use for first principle, fp, FP alignment, 剖析真问题, or before delegating any new feature, pain point, product-behavior fix, or policy/architecture fork."
---

# Wayne First Principles Alignment

Turn a brief remark or pain point into the **real underlying problem and invariant** — never a patch inside an outdated assumption — and align with Wayne in one round **before** writing a task brief or delegating work.

## When to run (hard boundary)

**MUST run before drafting a brief or dispatching** when the request is:

- A new feature, workflow, or capability;
- A user-reported or Wayne-reported pain point / product-behavior bug;
- A design, policy, permission, or architecture fork;
- Any short, ambiguous, or symptom-framed remark ("can't delete project", "moving into subfolder loses page", "connected services missing").

**Skip (do NOT add ceremony)** when the request is:

- Pure read-only lookup, log/DB check, status catch-up, or `ping`;
- Merging an already-approved PR, rebasing, restarting/reloading a session, or inbox bookkeeping;
- A concrete instruction where Wayne already stated both the exact invariant and exact fix.
- Explicit no-questions requests where Wayne asked not to be questioned (e.g. `别问我直接` / `你自己设计` / `wayne-auto-design-task` no-questions triggers).

## Process

### 1. Ground in real code first (HARD PREREQUISITE)

**MUST read the relevant repository code before writing the Align card** — never reason from memory, chat summaries, or specs alone:

- For a Teams/inbox item, read the source thread/chat (and screenshots, if any).
- Inspect the actual implementing code (routes, stores, workers, UI components, schema/migrations, CLI callers) to verify:
  1. **What the system actually assumes today** (exact files/paths that enforce the legacy constraint);
  2. **What plumbing already exists to reuse** (so you do not misclassify a small bug fix as a greenfield redesign);
  3. **The real blast radius (Impact)** across backend, DB schema/hot-deploy, frontend/UI, CLI/callers, and existing persisted data.

### 2. Deconstruct to First Principles

Separate four things explicitly:

1. **Surface symptom / ask**: what Wayne or the user observed verbatim.
2. **Hidden legacy assumption**: what existing rule, path coupling, permission model, or UI habit makes the current behavior seem "stuck" (leaving it intact forces a brittle patch).
3. **Irreducible invariant (First Principle)**: what MUST hold true from the domain's essence, independent of legacy layout or workarounds.
4. **Bounded scope & non-goals**: the smallest clean change that upholds the invariant, plus what we explicitly do **not** add (Occam's Razor).

Examples:

- _Symptom:_ "Moving a top-level `.md` into a subfolder breaks its published page — refuse move or archive the old page?"
  - _Hidden legacy assumption:_ Only a depth-1 path (`docs/<top>/<name>.md`) counts as a published page.
  - _First-principles invariant:_ A published page's identity is decoupled from its folder path anywhere in the project; moving it anywhere preserves the same page ID, history, comments, and share link.
- _Symptom:_ "A project lead created a practice project and can't delete it."
  - _Hidden legacy assumption:_ Removing a project from a lead's view means hard-deleting its data (`DELETE`), which is too risky for non-admins.
  - _First-principles invariant:_ Lead cleanup is soft-archive (hide from normal users, preserve data); admins can view archived projects and remain the sole owners of hard delete.

### 3. One-round compact Chinese Align card (HARD GATE)

Send **one** short, phone-readable Chinese alignment card to Wayne in the originating thread/chat and **wait for his confirmation** before writing `brief.md` or calling `wb dispatch`:

```text
🧭 **First-Principles Align（对齐后再派单）**
- **原话 / 痛点**：<1 line verbatim or grounded symptom>
- **要破除的旧假设**：<1 line — grounded in real code, what turns into a patch if left unbroken>
- **第一性不变量（真问题）**：<1–2 lines — the essential rule that must hold>
- **影响面（Impact）**：<1–2 lines — code-grounded blast radius: touched layers (backend/DB/UI/CLI/existing data), reusable plumbing already in repo, and real scale (small bug fix vs medium/large feature)>
- **对齐后派单范围**：<1 line — what will be built, right-sized skill lane, + explicit non-goals>
```

- `影响面（Impact）` MUST come from the real code read in Step 1 (never guessed), so Wayne can immediately judge blast radius and whether a lightweight bug-fix lane (`wayne-plan + wayne-work`) beats a heavy design lane (`wayne-auto-design-task`).
- If two genuinely distinct invariants or scopes are viable (e.g., soft-archive vs hard-delete, or new uploads only vs reconciling existing data), list the 2 options concisely under the card with your recommendation marked.
- Never pad with step-by-step implementation plans, raw diffs, or long prose.
- If Wayne replies with a one-line correction (e.g., `"不对，它随便在哪都是 artifact"`), adopt his correction immediately — only re-align if a new ambiguity remains; otherwise proceed directly to step 4.

### 4. Carry the aligned `Invariant:` into `_shared/task-prompt.md`

Once Wayne confirms:

1. Copy the agreed first-principles invariant and rejected legacy assumption verbatim into the `Invariant:` section of the task brief (right after `Skill:`, per `../_shared/task-prompt.md`).
2. Dispatch through the standard path (`wb dispatch` → `wayne-auto-design-task` / `wayne-plan` + `wayne-work`). Downstream design and implementation MUST treat `Invariant:` as a hard non-negotiable constraint and never regress into patching inside the rejected assumption.

## Red lines

- Never delegate or start coding a non-mechanical pain point before Wayne confirms the Align card, unless a Skip case above applies.
- Never run this ceremony on Skip cases (mechanical commands, already-exact fixes, or explicit no-questions requests).
- Never write an Align card or estimate `Impact` without reading the real implementing code first.
