#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["click>=8.1", "pyyaml>=6.0"]
# ///
"""Validate the loader-level Wayne skill contract and lint the sentence form of skill prose."""

from __future__ import annotations

import importlib.util
import json
import re
import subprocess
from pathlib import Path

import click
import yaml


NAME_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
FRONTMATTER_RE = re.compile(r"\A---\s*\n(.*?)\n---\s*\n(.*)\Z", re.DOTALL)
ALLOWED_FRONTMATTER = {"name", "description", "license", "allowed-tools", "metadata"}
# ste_lint.py reports these as hard findings. They need a reader's judgment in a Wayne
# skill: `verify` and `check`, or `modify` and `change`, name different things there.
PROSE_REVIEW_ONLY_RULES = {"synonym-rotation"}


def finding(code: str, message: str) -> dict[str, str]:
    return {"level": "error", "code": code, "message": message}


def validate(skill_dir: Path) -> tuple[list[dict[str, str]], dict[str, int]]:
    skill_path = skill_dir / "SKILL.md"
    findings: list[dict[str, str]] = []
    description_text = ""
    text = ""
    body = ""

    if not skill_path.is_file():
        findings.append(finding("skill-file", f"missing {skill_path}"))
    else:
        text = skill_path.read_text(encoding="utf-8")
        match = FRONTMATTER_RE.match(text)
        if not match:
            findings.append(finding("frontmatter", "missing or malformed YAML frontmatter"))
        else:
            body = match.group(2)
            try:
                data = yaml.safe_load(match.group(1))
            except yaml.YAMLError as exc:
                findings.append(finding("frontmatter", f"invalid YAML: {exc}"))
                data = None

            if not isinstance(data, dict):
                findings.append(finding("frontmatter", "frontmatter must be a mapping"))
            else:
                keys = set(data)
                unexpected = keys - ALLOWED_FRONTMATTER
                missing = {"name", "description"} - keys
                if unexpected or missing:
                    findings.append(
                        finding(
                            "frontmatter-keys",
                            "frontmatter requires name + description and supports only "
                            f"{sorted(ALLOWED_FRONTMATTER)}; missing={sorted(missing)}, "
                            f"unexpected={sorted(unexpected)}",
                        )
                    )
                name = data.get("name")
                if not isinstance(name, str) or not NAME_RE.fullmatch(name):
                    findings.append(finding("name", "name must be lowercase kebab-case"))
                elif name != skill_dir.name:
                    findings.append(
                        finding(
                            "name-directory",
                            f"name {name!r} does not match directory {skill_dir.name!r}",
                        )
                    )
                elif len(name) > 64:
                    findings.append(finding("name-length", "name exceeds 64 characters"))
                description = data.get("description")
                if not isinstance(description, str) or not description.strip():
                    findings.append(finding("description", "description must be a non-empty string"))
                else:
                    description_text = description.strip()
                    if "<" in description_text or ">" in description_text:
                        findings.append(
                            finding(
                                "description-markup",
                                "description must not contain angle brackets",
                            )
                        )
                    if len(description_text) > 1024:
                        findings.append(
                            finding(
                                "description-length",
                                "description exceeds 1,024 characters",
                            )
                        )
            if not body.strip():
                findings.append(finding("body", "SKILL.md body must be non-empty"))

    metrics = {
        "description_chars": len(description_text),
        "lines": len(text.splitlines()),
        "words": len(text.split()),
        "errors": len(findings),
        "warnings": 0,
    }
    return findings, metrics


def _load_ste_lint():
    """Import the vendored linter by path, so that importing this module needs no sys.path setup."""

    spec = importlib.util.spec_from_file_location("ste_lint", Path(__file__).with_name("ste_lint.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _prose_files(skill_dir: Path) -> list[Path]:
    """SKILL.md and every reference. Templates and examples show output shapes, so they stay unlinted."""

    files = [skill_dir / "SKILL.md"] if (skill_dir / "SKILL.md").is_file() else []
    references = skill_dir / "references"
    if references.is_dir():
        files += sorted(references.rglob("*.md"))
    return files


def _gated(ste_lint, text: str, name: str) -> list[dict]:
    # The frontmatter holds quoted trigger phrases. Blank it and keep the line numbers.
    match = FRONTMATTER_RE.match(text)
    if match:
        body_start = len(text) - len(match.group(2))
        text = "\n" * text[:body_start].count("\n") + text[body_start:]
    found, _ = ste_lint.lint(text, filename=name)
    return [
        item
        for item in found
        if item["level"] == "advisory-free" and item["rule"] not in PROSE_REVIEW_ONLY_RULES
    ]


def _text_at(path: Path, revision: str) -> str | None:
    """The file content at REVISION, or None when the file is new or not in a git repository."""

    def git(*args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(["git", "-C", str(path.parent), *args], capture_output=True, text=True)

    prefix = git("rev-parse", "--show-prefix")
    if prefix.returncode != 0:
        return None
    shown = git("show", f"{revision}:{prefix.stdout.strip()}{path.name}")
    return shown.stdout if shown.returncode == 0 else None


def lint_prose(skill_dir: Path, base: str) -> list[dict]:
    """Lint sentence form. One row per file: its findings now and its finding count at BASE.

    A file fails when it has more findings than at BASE. A new file has a base count of 0.
    """

    ste_lint = _load_ste_lint()
    rows = []
    for path in _prose_files(skill_dir):
        name = path.relative_to(skill_dir).as_posix()
        findings = _gated(ste_lint, path.read_text(encoding="utf-8"), name)
        base_text = _text_at(path, base)
        base_count = 0 if base_text is None else len(_gated(ste_lint, base_text, name))
        rows.append(
            {
                "file": name,
                "findings": findings,
                "base_count": base_count,
                "failed": len(findings) > base_count,
            }
        )
    return rows


@click.command()
@click.argument("skill_directory", type=click.Path(path_type=Path, exists=True, file_okay=False))
@click.option("--json-output", is_flag=True, help="Emit machine-readable JSON.")
@click.option(
    "--prose-base",
    default="HEAD",
    show_default=True,
    help="Git revision that a file must not exceed in prose findings.",
)
@click.option("--all-prose", is_flag=True, help="Also list prose findings in files that pass.")
def main(skill_directory: Path, json_output: bool, prose_base: str, all_prose: bool) -> None:
    """Validate SKILL_DIRECTORY loader metadata, and lint SKILL.md and references/ prose."""

    skill_dir = skill_directory.resolve()
    findings, metrics = validate(skill_dir)
    prose = lint_prose(skill_dir, prose_base)
    failed = [row for row in prose if row["failed"]]
    metrics["prose_findings"] = sum(len(row["findings"]) for row in prose)
    metrics["prose_files_failed"] = len(failed)
    if json_output:
        print(
            json.dumps(
                {"metrics": metrics, "findings": findings, "prose": prose},
                indent=2,
                ensure_ascii=False,
            )
        )
    else:
        print(
            f"{skill_directory}: {metrics['errors']} error(s), 0 warning(s); "
            f"{metrics['description_chars']} description chars, "
            f"{metrics['lines']} lines, {metrics['words']} words; "
            f"prose: {metrics['prose_findings']} finding(s) in {len(prose)} file(s), "
            f"{len(failed)} file(s) failed"
        )
        for item in findings:
            print(f"[ERROR] {item['code']}: {item['message']}")
        for row in prose:
            if not (row["failed"] or (all_prose and row["findings"])):
                continue
            label = "ERROR" if row["failed"] else "NOTE"
            print(
                f"[{label}] prose: {row['file']} has {len(row['findings'])} finding(s), "
                f"{row['base_count']} at {prose_base}"
            )
            for item in row["findings"]:
                print(f"  {row['file']}:{item['line']}:{item['col']} {item['rule']}: {item['message']}")
    if findings or failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
