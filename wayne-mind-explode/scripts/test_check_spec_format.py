"""Tests for the `## Coupling impact` check in check_spec_format.py.

Functions are called directly; the CLI runs through `uv run` so the acceptance
pair and the INFO line that says which mode was chosen are exercised as shipped.
"""

from __future__ import annotations

import importlib.util
import subprocess
from pathlib import Path

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

SCRIPT = Path(__file__).with_name("check_spec_format.py")
TEMPLATE = Path(__file__).parent.parent / "templates" / "spec.md"

_loader_spec = importlib.util.spec_from_file_location("check_spec_format", SCRIPT)
checker = importlib.util.module_from_spec(_loader_spec)
_loader_spec.loader.exec_module(checker)

COLUMNS = (
    "Sites and DPs touched",
    "New FR×DP cells and connascence",
    "Tables written and owner",
    "Hot-deploy overlap",
)

FRONT = """---
type: Design Spec
title: Fixture
description: Fixture spec for the coupling check.
tags: [fixture]
status: stable
generated: { by: test, at: 2026-11-27T00:00:00Z }
---

# Fixture design

## Abstract

This fixture specifies one store that keeps one value in memory. The trade-off is that a restart loses it.

## Background

The current module keeps no state between calls.

## Problem statement

Callers need a value they can read back after writing it.

## Goals

- A caller reads back the value it wrote.

## Non-goals

- Durability across restarts. Not now.

## Architecture

The outermost level has one caller and one store.

### System context

A caller writes one value and reads it back. The store is the only boundary.

### Store

The store owns the value. It refuses an empty write and reports the refusal to the caller.

## Interfaces

### Store

```python
class Store(Protocol):
    def put(self, value: str) -> None: ...
```

## Flows

### Write

1. The caller writes a value and the store keeps it.

## Failure and concurrency

An empty write is refused. The caller sees the refusal and the stored value is unchanged.

## Rollback

Revert the commit that adds the store.
"""

VALID_COUPLING = """
## Coupling impact

| Sites and DPs touched | New FR×DP cells and connascence | Tables written and owner | Hot-deploy overlap |
| --- | --- | --- | --- |
| Store.put, DP-1 | none | `store` table, store owner | none |

"""

TAIL = """
---

# Appendices

## Requirements

### R1 — The store returns what was written

- **Current** — The store does not exist.
- **Target** — The store returns the last value written.
- **Acceptance** — A test writes a value and reads it back unchanged.

## Verification

| Requirement | Scenario | Proof |
| --- | --- | --- |
| R1 | write then read | [test](../tests/test_store.py) |

## Decisions

### D1 — Keep the value in memory

The value stays in process memory because no caller needs it past a restart. A file was rejected for its cost.

- **Governs** — `R1`
- **Consequences** — A restart loses the value.
- **Decided** — 2026-11-27, user

## Technology and frameworks

| Choice | Origin | Role | Why | Constraint / trade-off |
| --- | --- | --- | --- | --- |
| Python | inherited | Runtime | Already in use | 3.11 or later |
"""


def spec_text(coupling: str | None = VALID_COUPLING) -> str:
    return FRONT + (coupling or "") + TAIL


def matrix_repo(root: Path) -> Path:
    (root / "docs" / "current_status" / "coupling").mkdir(parents=True)
    (root / "docs" / "current_status" / "coupling" / "core.matrix.json").write_text("{}", encoding="utf-8")
    return root


def run_cli(spec: Path, cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["uv", "run", str(SCRIPT), str(spec)],
        cwd=cwd,
        capture_output=True,
        text=True,
        timeout=120,
    )


# --- CLI: acceptance pair and mode line ----------------------------------------------


def test_acceptance_pair_reports_only_the_spec_without_the_section(tmp_path: Path) -> None:
    repo = matrix_repo(tmp_path / "repo")
    specs = repo / "docs" / "specs"
    specs.mkdir(parents=True)
    with_section = specs / "with.md"
    without_section = specs / "without.md"
    with_section.write_text(spec_text(VALID_COUPLING), encoding="utf-8")
    without_section.write_text(spec_text(None), encoding="utf-8")

    ok = run_cli(with_section, repo)
    assert ok.returncode == 0, ok.stderr
    assert "coupling impact: required (site matrices under" in ok.stderr
    assert "coupling impact: pass" in ok.stderr
    assert "finding(s)" not in ok.stderr

    bad = run_cli(without_section, repo)
    assert bad.returncode == 1, bad.stderr
    assert "coupling impact: 1 finding(s)" in bad.stderr
    assert "omits ## Coupling impact" in bad.stderr
    assert bad.stderr.count("finding(s)") == 1


def test_ungoverned_spec_without_section_is_not_required(tmp_path: Path) -> None:
    spec = tmp_path / "loose" / "spec.md"
    spec.parent.mkdir()
    spec.write_text(spec_text(None), encoding="utf-8")
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()

    result = run_cli(spec, elsewhere)

    assert result.returncode == 0, result.stderr
    assert "coupling impact: not required (no docs/current_status/coupling/*.matrix.json above" in result.stderr
    assert "coupling impact: pass" not in result.stderr
    assert "finding(s)" not in result.stderr


def test_spec_outside_repo_is_governed_via_cwd(tmp_path: Path) -> None:
    repo = matrix_repo(tmp_path / "repo")
    spec = tmp_path / "elsewhere" / "spec.md"
    spec.parent.mkdir()
    spec.write_text(spec_text(None), encoding="utf-8")

    result = run_cli(spec, repo)

    assert result.returncode == 1, result.stderr
    assert f"coupling impact: required (site matrices under {repo.resolve()})" in result.stderr
    assert "coupling impact: 1 finding(s)" in result.stderr


# --- governed() ------------------------------------------------------------------------


def test_governed_finds_matrices_above_the_spec(tmp_path: Path) -> None:
    repo = matrix_repo(tmp_path / "repo")
    spec = repo / "docs" / "specs" / "x.md"
    assert checker.governed(spec, tmp_path) == repo.resolve()


def test_governed_finds_matrices_above_the_cwd(tmp_path: Path) -> None:
    repo = matrix_repo(tmp_path / "repo")
    spec = tmp_path / "elsewhere" / "x.md"
    assert checker.governed(spec, repo / "sub") == repo.resolve()


def test_governed_ignores_matrices_in_a_sibling(tmp_path: Path) -> None:
    matrix_repo(tmp_path / "sibling")
    assert checker.governed(tmp_path / "other" / "x.md", tmp_path / "other") is None


def test_governed_needs_a_matrix_file_not_just_the_directory(tmp_path: Path) -> None:
    (tmp_path / "docs" / "current_status" / "coupling").mkdir(parents=True)
    (tmp_path / "docs" / "current_status" / "coupling" / "notes.md").write_text("x", encoding="utf-8")
    assert checker.governed(tmp_path / "x.md", tmp_path) is None


# --- check_coupling_impact(): valid and invalid shapes ---------------------------------


def test_valid_section_has_no_finding() -> None:
    assert checker.check_coupling_impact(spec_text(VALID_COUPLING)) == []


def test_spec_without_section_gets_exactly_the_omission_finding() -> None:
    assert checker.check_coupling_impact(spec_text(None)) == ["omits ## Coupling impact"]


@pytest.mark.parametrize(
    ("label", "section", "needle"),
    [
        (
            "header only",
            "## Coupling impact\n\n| Sites and DPs touched | New FR×DP cells and connascence | "
            "Tables written and owner | Hot-deploy overlap |\n| --- | --- | --- | --- |\n",
            "no data row",
        ),
        (
            "no delimiter",
            "## Coupling impact\n\n| Sites and DPs touched | New FR×DP cells and connascence | "
            "Tables written and owner | Hot-deploy overlap |\n| Store.put | none | store | none |\n",
            "delimiter",
        ),
        (
            "missing column",
            "## Coupling impact\n\n| Sites and DPs touched | New FR×DP cells and connascence | "
            "Hot-deploy overlap |\n| --- | --- | --- |\n| Store.put | none | none | none |\n",
            "header",
        ),
        (
            "lookalike line",
            "## Coupling impact\n\nSites | New | Tables | Hot-deploy\n",
            "no markdown table",
        ),
    ],
)
def test_malformed_section_is_one_finding(label: str, section: str, needle: str) -> None:
    findings = checker.check_coupling_impact(spec_text(section))
    assert len(findings) == 1, (label, findings)
    assert needle in findings[0], (label, findings)


def test_section_below_divider_is_a_finding() -> None:
    text = spec_text(None) + VALID_COUPLING
    findings = checker.check_coupling_impact(text)
    assert findings == ["## Coupling impact sits below the divider"]


def test_fenced_table_does_not_count() -> None:
    table = "| Sites and DPs touched | New FR×DP cells and connascence | Tables written and owner | Hot-deploy overlap |\n| --- | --- | --- | --- |\n| Store.put | none | store | none |"
    fenced = "## Coupling impact\n\n```\n" + table + "\n```\n"
    assert checker.check_coupling_impact(spec_text(fenced)) == ["## Coupling impact has no markdown table"]

def test_fenced_heading_and_table_do_not_count() -> None:
    fenced = "```markdown\n" + VALID_COUPLING + "```\n"
    assert checker.check_coupling_impact(FRONT + fenced + TAIL) == ["omits ## Coupling impact"]


# --- property tests ---------------------------------------------------------------------

PAD = st.text(alphabet=" \t", max_size=3)
CELL = st.text(alphabet=st.characters(whitelist_categories=("L", "N"), whitelist_characters=" -_.,:()/"), max_size=20)


def _case(text: str, flips: list[bool]) -> str:
    return "".join(c.upper() if f else c.lower() for c, f in zip(text, flips * len(text)))


@settings(max_examples=200, deadline=None)
@given(
    lead=st.lists(PAD, min_size=4, max_size=4),
    trail=st.lists(PAD, min_size=4, max_size=4),
    flips=st.lists(st.booleans(), min_size=1, max_size=8),
    x_spelling=st.lists(st.booleans(), min_size=4, max_size=4),
    extra_rows=st.lists(
        st.tuples(st.lists(CELL, min_size=4, max_size=4), st.lists(PAD, min_size=4, max_size=4)),
        max_size=3,
    ),
)
def test_valid_table_survives_padding_case_and_extra_rows(
    lead, trail, flips, x_spelling, extra_rows
) -> None:
    headers = []
    for i, name in enumerate(COLUMNS):
        label = name.replace("×", "x") if x_spelling[i] else name
        headers.append(f"{lead[i]}{_case(label, flips)}{trail[i]}")
    header = "|" + "|".join(headers) + "|"
    delim = "|" + "|".join(" --- " for _ in COLUMNS) + "|"
    rows = [
        "|" + "|".join(f"{pad}{cell}{pad}" for cell, pad in zip(row, pads)) + "|"
        for row, pads in extra_rows
    ]
    rows.insert(0, "| a | b | c | d |")
    section = "## Coupling impact\n\n" + "\n".join([header, delim, *rows]) + "\n"
    assert checker.check_coupling_impact(spec_text(section)) == []


@settings(max_examples=100, deadline=None)
@given(drop=st.integers(min_value=0, max_value=3), flips=st.lists(st.booleans(), min_size=1, max_size=8))
def test_dropping_any_header_column_is_a_finding(drop: int, flips: list[bool]) -> None:
    kept = [_case(name, flips) for i, name in enumerate(COLUMNS) if i != drop]
    section = (
        "## Coupling impact\n\n"
        + "|" + "|".join(kept) + "|\n"
        + "|" + "|".join(" --- " for _ in kept) + "|\n"
        + "| a | b | c | d |\n"
    )
    findings = checker.check_coupling_impact(spec_text(section))
    assert len(findings) >= 1


# --- template carries the section ------------------------------------------------------


def test_template_carries_a_passing_coupling_section() -> None:
    template = TEMPLATE.read_text(encoding="utf-8")
    assert "## Coupling impact" in template
    assert template.index("## Rollback") < template.index("## Coupling impact") < template.index("\n# Appendices")
    assert checker.check_coupling_impact(template) == []
    assert "## UI Semantics & State Contract" in template
    assert (
        template.index("## Flows")
        < template.index("## UI Semantics & State Contract")
        < template.index("## Failure and concurrency")
        < template.index("\n# Appendices")
    )
    body = template.split("\n# Appendices", 1)[1]
    assert "## UI Semantics & State Contract" not in body


def test_ui_semantics_section_below_divider_is_flagged() -> None:
    spec = spec_text(None) + "\n## UI Semantics & State Contract\n\nSome content.\n"
    findings, _, _ = checker.check_split(spec)
    assert "## UI Semantics & State Contract sits below the divider" in findings


def test_ui_semantics_section_above_divider_passes() -> None:
    spec = spec_text(None).replace(
        "## Failure and concurrency",
        "## UI Semantics & State Contract\n\nSome content.\n\n## Failure and concurrency",
    )
    findings, _, _ = checker.check_split(spec)
    assert findings == []
