"""Flaky-test analytics over ingested Playwright JSON reporter output.

Reports (``playwright test --reporter=json``) are parsed into per-test
rows in the ``test_results`` SQLite table (same database as
:mod:`app.storage`). Failure rows are categorised with the existing
failure-analysis classification, so clusters line up with the
``failure_analysis`` / ``playwright_healer`` skills. Gated by
``FEATURE_ANALYTICS`` in ``app/main.py`` (ADR-0013).
"""

from __future__ import annotations

import os
import sqlite3
from collections import defaultdict
from uuid import uuid4

from . import storage
from .agent.skills import _classify_failure

QUARANTINE_THRESHOLD = 50  # flakiness score (0-100) at/above which to quarantine

_SCHEMA = """
CREATE TABLE IF NOT EXISTS test_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    test_id TEXT NOT NULL,
    title TEXT NOT NULL,
    file TEXT NOT NULL DEFAULT '',
    project TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    retries INTEGER NOT NULL DEFAULT 0,
    error_category TEXT NOT NULL DEFAULT '',
    error_message TEXT NOT NULL DEFAULT '',
    run_label TEXT NOT NULL DEFAULT '',
    ingested_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_results_test ON test_results(test_id);
CREATE INDEX IF NOT EXISTS idx_results_ingested ON test_results(ingested_at);
"""


def _iter_specs(suites: list, file_hint: str = ""):
    for suite in suites or []:
        if not isinstance(suite, dict):
            continue
        file_name = suite.get("file") or file_hint
        for spec in suite.get("specs") or []:
            if isinstance(spec, dict):
                yield file_name, spec
        yield from _iter_specs(suite.get("suites") or [], file_name)


def _error_text(result: dict) -> str:
    messages = []
    error = result.get("error")
    if isinstance(error, dict) and error.get("message"):
        messages.append(str(error["message"]))
    for item in result.get("errors") or []:
        if isinstance(item, dict) and item.get("message"):
            messages.append(str(item["message"]))
    return "\n".join(messages)


def parse_report(report: dict) -> list[dict]:
    """Flatten a Playwright JSON report into per-test result rows."""
    if not isinstance(report, dict) or not isinstance(report.get("suites"), list):
        raise ValueError(
            "Expected a Playwright JSON reporter object with a 'suites' array "
            "(playwright test --reporter=json).")
    rows = []
    for file_name, spec in _iter_specs(report["suites"]):
        title = str(spec.get("title") or "untitled")
        spec_file = str(spec.get("file") or file_name or "")
        for test in spec.get("tests") or []:
            if not isinstance(test, dict):
                continue
            project = str(test.get("projectName") or test.get("projectId") or "")
            results = [r for r in test.get("results") or [] if isinstance(r, dict)]
            result_statuses = [str(r.get("status") or "") for r in results]
            declared = str(test.get("status") or "")
            if declared == "flaky" or (
                    "passed" in result_statuses
                    and any(s in ("failed", "timedOut", "interrupted")
                            for s in result_statuses)):
                status = "flaky"
            elif declared == "skipped" or (
                    result_statuses and all(s == "skipped" for s in result_statuses)):
                status = "skipped"
            elif declared == "unexpected" or any(
                    s in ("failed", "timedOut", "interrupted")
                    for s in result_statuses):
                status = "failed"
            else:
                status = "passed"
            error_message = "\n".join(
                text for text in (_error_text(r) for r in results) if text)
            category = ""
            if status in ("failed", "flaky") and error_message:
                classifications = _classify_failure(error_message)
                category = classifications[0]["category"] if classifications else "unknown"
            rows.append({
                "test_id": str(spec.get("id")
                               or f"{spec_file}::{title}::{project}"),
                "title": title,
                "file": spec_file,
                "project": project,
                "status": status,
                "duration_ms": int(sum(r.get("duration") or 0 for r in results)),
                "retries": max([int(r.get("retry") or 0) for r in results]
                               or [max(len(results) - 1, 0)]),
                "error_category": category,
                "error_message": error_message[:2000],
            })
    return rows


def _run_limit() -> int:
    try:
        limit = int(os.getenv("QA_AGENT_ANALYTICS_MAX_RUNS", "100"))
    except ValueError:
        return 100
    return limit if 0 < limit <= 2**63 - 1 else 100


def _ensure_run_ids(connection: sqlite3.Connection) -> None:
    """Upgrade older databases while holding the ingest write lock."""
    columns = connection.execute("PRAGMA table_info(test_results)")
    if not any(column["name"] == "run_id" for column in columns):
        connection.execute("ALTER TABLE test_results ADD COLUMN run_id TEXT")
        # Before run IDs, only the timestamp and label identified a report.
        connection.execute(
            "UPDATE test_results SET run_id = ingested_at || ':' || run_label")
        connection.execute(
            "CREATE INDEX idx_results_project_run ON test_results(project, run_id)")


def ingest(report: dict, run_label: str = "") -> dict:
    rows = parse_report(report)
    ingested_at = storage._now()
    with storage._connect() as connection:
        connection.executescript(_SCHEMA)
        connection.execute("BEGIN IMMEDIATE")
        _ensure_run_ids(connection)
        run_id = uuid4().hex
        connection.executemany(
            "INSERT INTO test_results (test_id, title, file, project, status,"
            " duration_ms, retries, error_category, error_message, run_label,"
            " ingested_at, run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [(row["test_id"], row["title"], row["file"], row["project"],
              row["status"], row["duration_ms"], row["retries"],
              row["error_category"], row["error_message"],
              run_label.strip(), ingested_at, run_id) for row in rows],
        )
        # Row IDs preserve insertion order even for same-second uploads.
        limit = _run_limit()
        connection.executemany(
            "DELETE FROM test_results WHERE project = ? AND run_id IN ("
            " SELECT run_id FROM test_results WHERE project = ?"
            " GROUP BY run_id ORDER BY MAX(id) DESC LIMIT -1 OFFSET ?)",
            [(project, project, limit) for project in {row["project"] for row in rows}],
        )
    counts = defaultdict(int)
    for row in rows:
        counts[row["status"]] += 1
    return {"ingested": len(rows), "run_label": run_label.strip(),
            "ingested_at": ingested_at, "by_status": dict(counts)}


def _rows() -> list[dict]:
    with storage._connect() as connection:
        connection.executescript(_SCHEMA)
        return [dict(row) for row in connection.execute(
            "SELECT * FROM test_results ORDER BY ingested_at, id")]


def _pass_rate(rows: list[dict]) -> float | None:
    decided = [r for r in rows if r["status"] in ("passed", "failed", "flaky")]
    if not decided:
        return None
    passed = sum(1 for r in decided if r["status"] == "passed")
    return round(100 * passed / len(decided), 1)


def summary() -> dict:
    rows = _rows()
    counts = defaultdict(int)
    for row in rows:
        counts[row["status"]] += 1
    return {
        "total_results": len(rows),
        "distinct_tests": len({row["test_id"] for row in rows}),
        "runs": len({(row["run_label"], row["ingested_at"]) for row in rows}),
        "passed": counts["passed"], "failed": counts["failed"],
        "flaky": counts["flaky"], "skipped": counts["skipped"],
        "pass_rate": _pass_rate(rows),
        "avg_duration_ms": round(
            sum(row["duration_ms"] for row in rows) / len(rows)) if rows else 0,
        "quarantine_candidates": sum(
            1 for item in flaky()["tests"] if item["quarantine_recommended"]),
    }


def flaky(limit: int = 50) -> dict:
    """Per-test flakiness: flaky runs + pass/fail transitions, ranked."""
    by_test: dict[str, list[dict]] = defaultdict(list)
    for row in _rows():
        by_test[row["test_id"]].append(row)
    tests = []
    for test_id, rows in by_test.items():
        decided = [r for r in rows if r["status"] != "skipped"]
        if not decided:
            continue
        flaky_runs = sum(1 for r in decided if r["status"] == "flaky")
        transitions = sum(
            1 for previous, current in zip(decided, decided[1:], strict=False)
            if (previous["status"] == "passed") != (current["status"] == "passed"))
        failed_after_pass = sum(
            1 for previous, current in zip(decided, decided[1:], strict=False)
            if previous["status"] == "passed" and current["status"] != "passed")
        score = min(100, round(
            100 * (2 * flaky_runs + transitions) / (2 * len(decided))))
        if score == 0:
            continue
        latest = decided[-1]
        tests.append({
            "test_id": test_id, "title": latest["title"],
            "file": latest["file"], "project": latest["project"],
            "runs": len(decided),
            "passed": sum(1 for r in decided if r["status"] == "passed"),
            "failed": sum(1 for r in decided if r["status"] == "failed"),
            "flaky": flaky_runs, "transitions": transitions,
            "failed_after_pass": failed_after_pass,
            "flakiness_score": score,
            "quarantine_recommended": score >= QUARANTINE_THRESHOLD
            and len(decided) >= 2,
            "last_status": latest["status"],
            "last_error_category": latest["error_category"],
        })
    tests.sort(key=lambda item: (-item["flakiness_score"], -item["flaky"],
                                 item["title"]))
    return {"quarantine_threshold": QUARANTINE_THRESHOLD,
            "tests": tests[:limit]}


def failures() -> dict:
    clusters: dict[str, dict] = {}
    for row in _rows():
        if row["status"] not in ("failed", "flaky"):
            continue
        category = row["error_category"] or "unknown"
        cluster = clusters.setdefault(category, {
            "category": category, "count": 0, "tests": set(),
            "example_error": row["error_message"].splitlines()[0][:200]
            if row["error_message"] else "",
        })
        cluster["count"] += 1
        cluster["tests"].add(row["test_id"])
    result = [{**cluster, "distinct_tests": len(cluster.pop("tests"))}
              for cluster in clusters.values()]
    result.sort(key=lambda item: -item["count"])
    return {"clusters": result}


def trends() -> dict:
    by_day: dict[str, list[dict]] = defaultdict(list)
    by_label: dict[str, list[dict]] = defaultdict(list)
    for row in _rows():
        by_day[row["ingested_at"][:10]].append(row)
        by_label[row["run_label"] or "(unlabelled)"].append(row)

    def series(groups: dict[str, list[dict]], key: str) -> list[dict]:
        return [{key: name, "total": len(rows),
                 "passed": sum(1 for r in rows if r["status"] == "passed"),
                 "failed": sum(1 for r in rows if r["status"] == "failed"),
                 "flaky": sum(1 for r in rows if r["status"] == "flaky"),
                 "pass_rate": _pass_rate(rows)}
                for name, rows in sorted(groups.items())]

    return {"by_day": series(by_day, "day"),
            "by_run_label": series(by_label, "run_label")}
