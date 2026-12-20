"""SQLite persistence for projects, generation/agent runs and test cases.

Stdlib ``sqlite3`` only - no new dependency (ADR-0011). The database
location comes from ``QA_AGENT_DB_PATH`` or ``DATABASE_URL``
(``sqlite:///...``), defaulting to ``data/ai_qa_agent.db`` under the
project root (gitignored). Everything here is gated by the
``FEATURE_PERSISTENCE`` toggle in ``app/main.py``; this module itself
just stores and retrieves.

Schema:

* ``projects``   - a named container (auto-created per feature name).
* ``runs``       - one generate/agent execution with its inputs and
  coverage/risks summary.
* ``test_cases`` - the cases a run produced, each with review state:
  ``status`` (draft/approved/rejected), ``reviewer``, ``version``
  (bumped on every edit) and timestamps.
"""

from __future__ import annotations

import json
import os
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

PROJECT_ROOT = Path(__file__).parent.parent
DEFAULT_DB_PATH = PROJECT_ROOT / "data" / "ai_qa_agent.db"
CASE_STATUSES = ("draft", "approved", "rejected")
EXECUTION_STATUSES = ("not_run", "pass", "fail", "blocked", "skipped")
_EDITABLE_CASE_FIELDS = (
    "title", "type", "priority", "preconditions", "steps",
    "test_data", "expected_result", "tags", "status", "reviewer",
    "actual_result", "execution_status", "bug_id",
    "executed_by", "executed_at", "origin",
)
# Columns added after the first release; applied migration-safely.
_MIGRATIONS = {
    "runs": {"sources": "TEXT NOT NULL DEFAULT '[]'"},
    "test_cases": {
        "sources": "TEXT NOT NULL DEFAULT '[]'",
        "actual_result": "TEXT NOT NULL DEFAULT ''",
        "execution_status": "TEXT NOT NULL DEFAULT 'not_run'",
        "bug_id": "TEXT NOT NULL DEFAULT ''",
        "executed_by": "TEXT NOT NULL DEFAULT ''",
        "executed_at": "TEXT NOT NULL DEFAULT ''",
        "origin": "TEXT NOT NULL DEFAULT ''",
    },
}

_SCHEMA = """
CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    feature TEXT NOT NULL,
    requirement TEXT NOT NULL DEFAULT '',
    acceptance_criteria TEXT NOT NULL DEFAULT '',
    goal TEXT NOT NULL DEFAULT '',
    engine TEXT NOT NULL DEFAULT '',
    coverage TEXT NOT NULL DEFAULT '{}',
    risks_and_gaps TEXT NOT NULL DEFAULT '[]',
    sources TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS test_cases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    case_key TEXT NOT NULL,
    title TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT '',
    priority TEXT NOT NULL DEFAULT '',
    preconditions TEXT NOT NULL DEFAULT '',
    steps TEXT NOT NULL DEFAULT '[]',
    test_data TEXT NOT NULL DEFAULT '',
    expected_result TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'draft',
    reviewer TEXT NOT NULL DEFAULT '',
    sources TEXT NOT NULL DEFAULT '[]',
    actual_result TEXT NOT NULL DEFAULT '',
    execution_status TEXT NOT NULL DEFAULT 'not_run',
    bug_id TEXT NOT NULL DEFAULT '',
    executed_by TEXT NOT NULL DEFAULT '',
    executed_at TEXT NOT NULL DEFAULT '',
    origin TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'QA Engineer',
    designation TEXT NOT NULL DEFAULT '',
    timezone TEXT NOT NULL DEFAULT 'UTC',
    email TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_runs_project ON runs(project_id);
CREATE INDEX IF NOT EXISTS idx_cases_run ON test_cases(run_id);
"""


def db_path() -> Path:
    """Resolve the SQLite file from the environment."""
    explicit = os.getenv("QA_AGENT_DB_PATH", "").strip()
    if explicit:
        return Path(explicit)
    database_url = os.getenv("DATABASE_URL", "").strip()
    if database_url:
        # Accept sqlite:///relative.db, sqlite:////abs.db, or a bare path.
        path = database_url
        for prefix in ("sqlite:////", "sqlite:///", "sqlite://"):
            if path.startswith(prefix):
                path = path[len(prefix):]
                if prefix == "sqlite:////":
                    path = "/" + path
                break
        return Path(path)
    return DEFAULT_DB_PATH


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")


@contextmanager
def _connect() -> Iterator[sqlite3.Connection]:
    path = db_path()
    if str(path) != ":memory:":
        path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    try:
        connection.executescript(_SCHEMA)
        _migrate(connection)
        yield connection
        connection.commit()
    finally:
        connection.close()


def _migrate(connection: sqlite3.Connection) -> None:
    """Add post-release columns to pre-existing databases (idempotent)."""
    for table, columns in _MIGRATIONS.items():
        existing = {row["name"] for row in
                    connection.execute(f"PRAGMA table_info({table})")}
        for column, definition in columns.items():
            if column not in existing:
                # Concurrent first-connect migration (parallel workers).
                with suppress(sqlite3.OperationalError):
                    connection.execute(
                        f"ALTER TABLE {table} ADD COLUMN {column} {definition}")


def _project_dict(row: sqlite3.Row) -> dict:
    return dict(row)


def _bug_url(bug_id: str) -> str:
    from .sources import bug_url

    return bug_url(bug_id or "")


def _case_dict(row: sqlite3.Row) -> dict:
    data = dict(row)
    return {
        "db_id": data["id"],
        "id": data["case_key"],
        "run_id": data["run_id"],
        "title": data["title"],
        "type": data["type"],
        "priority": data["priority"],
        "preconditions": data["preconditions"],
        "steps": json.loads(data["steps"] or "[]"),
        "test_data": data["test_data"],
        "expected_result": data["expected_result"],
        "tags": json.loads(data["tags"] or "[]"),
        "status": data["status"],
        "reviewer": data["reviewer"],
        "sources": json.loads(data.get("sources") or "[]"),
        "actual_result": data.get("actual_result", ""),
        "execution_status": data.get("execution_status", "not_run"),
        "bug_id": data.get("bug_id", ""),
        "bug_url": _bug_url(data.get("bug_id", "")),
        "executed_by": data.get("executed_by", ""),
        "executed_at": data.get("executed_at", ""),
        "origin": data.get("origin", ""),
        "version": data["version"],
        "created_at": data["created_at"],
        "updated_at": data["updated_at"],
    }


def _run_dict(row: sqlite3.Row, cases: list[dict] | None = None) -> dict:
    data = dict(row)
    run = {
        "id": data["id"],
        "project_id": data["project_id"],
        "kind": data["kind"],
        "feature": data["feature"],
        "requirement": data["requirement"],
        "acceptance_criteria": data["acceptance_criteria"],
        "goal": data["goal"],
        "engine": data["engine"],
        "coverage": json.loads(data["coverage"] or "{}"),
        "risks_and_gaps": json.loads(data["risks_and_gaps"] or "[]"),
        "sources": json.loads(data.get("sources") or "[]"),
        "created_at": data["created_at"],
    }
    if "case_count" in data:
        run["case_count"] = data["case_count"]
    if cases is not None:
        run["test_cases"] = cases
    return run


# ---------------------------------------------------------------------------
# Projects
# ---------------------------------------------------------------------------

def create_project(name: str, description: str = "") -> dict:
    now = _now()
    with _connect() as connection:
        cursor = connection.execute(
            "INSERT INTO projects (name, description, created_at, updated_at) "
            "VALUES (?, ?, ?, ?) "
            "ON CONFLICT(name) DO UPDATE SET "
            "description = excluded.description, updated_at = excluded.updated_at",
            (name.strip(), description.strip(), now, now),
        )
        project_id = cursor.lastrowid
        if not project_id:  # conflict path on some SQLite versions
            project_id = connection.execute(
                "SELECT id FROM projects WHERE name = ?", (name.strip(),)
            ).fetchone()["id"]
        row = connection.execute(
            "SELECT * FROM projects WHERE id = ?", (project_id,)
        ).fetchone()
    return _project_dict(row)


def list_projects() -> list[dict]:
    with _connect() as connection:
        rows = connection.execute(
            "SELECT p.*, COUNT(r.id) AS run_count FROM projects p "
            "LEFT JOIN runs r ON r.project_id = p.id "
            "GROUP BY p.id ORDER BY p.updated_at DESC, p.id DESC"
        ).fetchall()
    return [_project_dict(row) for row in rows]


def get_project(project_id: int) -> dict | None:
    with _connect() as connection:
        row = connection.execute(
            "SELECT p.*, COUNT(r.id) AS run_count FROM projects p "
            "LEFT JOIN runs r ON r.project_id = p.id "
            "WHERE p.id = ? GROUP BY p.id",
            (project_id,),
        ).fetchone()
    return _project_dict(row) if row else None


def delete_project(project_id: int) -> bool:
    with _connect() as connection:
        cursor = connection.execute(
            "DELETE FROM projects WHERE id = ?", (project_id,)
        )
    return cursor.rowcount > 0


def _get_or_create_project_id(connection: sqlite3.Connection, name: str) -> int:
    now = _now()
    connection.execute(
        "INSERT OR IGNORE INTO projects (name, description, created_at, updated_at) "
        "VALUES (?, '', ?, ?)",
        (name.strip(), now, now),
    )
    return connection.execute(
        "SELECT id FROM projects WHERE name = ?", (name.strip(),)
    ).fetchone()["id"]


# ---------------------------------------------------------------------------
# Runs and cases
# ---------------------------------------------------------------------------

def save_run(*, kind: str, feature: str, requirement: str = "",
             acceptance_criteria: str = "", goal: str = "", engine: str = "",
             coverage: dict | None = None, risks_and_gaps: list | None = None,
             test_cases: list[dict] | None = None,
             project_id: int | None = None,
             sources: list[dict] | None = None) -> dict:
    """Persist one generate/agent run and its cases.

    Returns ``{"project_id", "run_id", "test_cases"}`` where the cases
    are enriched with ``db_id``/``status``/``reviewer``/``version`` so
    the UI can approve/reject them immediately.
    """
    now = _now()
    with _connect() as connection:
        if project_id is None:
            project_id = _get_or_create_project_id(connection, feature)
        cursor = connection.execute(
            "INSERT INTO runs (project_id, kind, feature, requirement, "
            "acceptance_criteria, goal, engine, coverage, risks_and_gaps, sources, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (project_id, kind, feature, requirement, acceptance_criteria, goal,
             engine, json.dumps(coverage or {}),
             json.dumps(risks_and_gaps or []),
             json.dumps(sources or []), now),
        )
        run_id = cursor.lastrowid
        connection.execute(
            "UPDATE projects SET updated_at = ? WHERE id = ?", (now, project_id)
        )
        saved_cases = []
        for case in test_cases or []:
            case_cursor = connection.execute(
                "INSERT INTO test_cases (run_id, case_key, title, type, priority, "
                "preconditions, steps, test_data, expected_result, tags, status, "
                "reviewer, sources, actual_result, execution_status, bug_id, "
                "executed_by, executed_at, origin, version, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', '', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
                (run_id, str(case.get("id", "")), str(case.get("title", "")),
                 str(case.get("type", "")), str(case.get("priority", "")),
                 str(case.get("preconditions", "")),
                 json.dumps(case.get("steps", [])),
                 str(case.get("test_data", "")),
                 str(case.get("expected_result", "")),
                 json.dumps(case.get("tags", [])),
                 json.dumps(case.get("sources", [])),
                 str(case.get("actual_result", "")),
                 str(case.get("execution_status") or "not_run"),
                 str(case.get("bug_id", "")),
                 str(case.get("executed_by", "")),
                 str(case.get("executed_at", "")),
                 str(case.get("origin", "")), now, now),
            )
            saved_cases.append({
                **case,
                "db_id": case_cursor.lastrowid,
                "status": "draft",
                "reviewer": "",
                "sources": case.get("sources", []),
                "actual_result": case.get("actual_result", ""),
                "execution_status": case.get("execution_status") or "not_run",
                "bug_id": case.get("bug_id", ""),
                "bug_url": _bug_url(case.get("bug_id", "")),
                "executed_by": case.get("executed_by", ""),
                "executed_at": case.get("executed_at", ""),
                "origin": case.get("origin", ""),
                "version": 1,
            })
    return {"project_id": project_id, "run_id": run_id, "test_cases": saved_cases}


def list_runs(limit: int = 50, project_id: int | None = None) -> list[dict]:
    query = (
        "SELECT r.*, COUNT(c.id) AS case_count FROM runs r "
        "LEFT JOIN test_cases c ON c.run_id = r.id "
    )
    params: list = []
    if project_id is not None:
        query += "WHERE r.project_id = ? "
        params.append(project_id)
    query += "GROUP BY r.id ORDER BY r.id DESC LIMIT ?"
    params.append(max(1, min(limit, 200)))
    with _connect() as connection:
        rows = connection.execute(query, params).fetchall()
    return [_run_dict(row) for row in rows]


def get_run(run_id: int) -> dict | None:
    with _connect() as connection:
        row = connection.execute(
            "SELECT * FROM runs WHERE id = ?", (run_id,)
        ).fetchone()
        if row is None:
            return None
        case_rows = connection.execute(
            "SELECT * FROM test_cases WHERE run_id = ? ORDER BY id", (run_id,)
        ).fetchall()
    return _run_dict(row, cases=[_case_dict(case) for case in case_rows])


def csv_run_scope(run_id: int) -> str | None:
    """Distinguish unrelated installations with the same numeric run IDs."""
    with _connect() as connection:
        if connection.execute("SELECT 1 FROM runs WHERE id = ?", (run_id,)).fetchone() is None:
            return None
        key = "editable_csv_database_id"
        connection.execute(
            "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
            (key, uuid4().hex, _now()),
        )
        row = connection.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
        return f"{row['value']}:{run_id}"


def update_csv_titles(run_id: int, candidates: list[tuple[int, int, int, str]]) -> dict[int, str]:
    outcomes = {}
    with _connect() as connection:
        for line, case_id, version, title in candidates:
            changed = connection.execute(
                "UPDATE test_cases SET title=?, version=version+1, updated_at=? "
                "WHERE id=? AND run_id=? AND version=? AND title<>?",
                (title, _now(), case_id, run_id, version, title),
            ).rowcount
            if changed:
                outcomes[line] = "updated"
            else:
                row = connection.execute(
                    "SELECT title, version FROM test_cases WHERE id=? AND run_id=?",
                    (case_id, run_id),
                ).fetchone()
                outcomes[line] = (
                    "unchanged" if row and (row["title"], row["version"]) == (title, version)
                    else "conflict"
                )
    return outcomes


def list_project_cases(project_id: int, limit: int = 500) -> list[dict]:
    """All saved cases for a project (duplicate detection vs existing suite)."""
    with _connect() as connection:
        rows = connection.execute(
            "SELECT c.* FROM test_cases c JOIN runs r ON r.id = c.run_id "
            "WHERE r.project_id = ? ORDER BY c.id DESC LIMIT ?",
            (project_id, max(1, min(limit, 2000))),
        ).fetchall()
    return [_case_dict(row) for row in rows]


def update_case(case_id: int, fields: dict) -> dict | None:
    """Edit a saved case (fields and/or status/reviewer); bumps version."""
    updates = {key: value for key, value in fields.items()
               if key in _EDITABLE_CASE_FIELDS and value is not None}
    if "status" in updates and updates["status"] not in CASE_STATUSES:
        raise ValueError(
            f"Invalid status {updates['status']!r}. "
            f"Use one of: {', '.join(CASE_STATUSES)}."
        )
    if ("execution_status" in updates
            and updates["execution_status"] not in EXECUTION_STATUSES):
        raise ValueError(
            f"Invalid execution_status {updates['execution_status']!r}. "
            f"Use one of: {', '.join(EXECUTION_STATUSES)}."
        )
    if (updates.get("execution_status") not in (None, "not_run")
            and not updates.get("executed_at")):
        updates["executed_at"] = _now()
    with _connect() as connection:
        row = connection.execute(
            "SELECT * FROM test_cases WHERE id = ?", (case_id,)
        ).fetchone()
        if row is None:
            return None
        assignments = []
        params: list = []
        for key, value in updates.items():
            assignments.append(f"{key} = ?")
            params.append(json.dumps(value) if key in ("steps", "tags") else value)
        assignments.append("version = version + 1")
        assignments.append("updated_at = ?")
        params.append(_now())
        params.append(case_id)
        # Column names come from the fixed _EDITABLE_CASE_FIELDS allowlist;
        # values are bound parameters.
        connection.execute(
            f"UPDATE test_cases SET {', '.join(assignments)} WHERE id = ?",  # noqa: S608  # nosec B608 - columns allowlisted, values bound
            params,
        )
        updated = connection.execute(
            "SELECT * FROM test_cases WHERE id = ?", (case_id,)
        ).fetchone()
    return _case_dict(updated)


# ---------------------------------------------------------------------------
# User profile (single-user, single row; ADR-0019)
# ---------------------------------------------------------------------------

PROFILE_ROLES = ("QA Engineer", "QA Lead", "SDET", "Manager",
                 "Developer", "Other")

_DEFAULT_PROFILE = {"name": "", "role": "QA Engineer", "designation": "",
                    "timezone": "UTC", "email": "", "updated_at": ""}


def _initials(name: str) -> str:
    parts = [part for part in name.strip().split() if part]
    if not parts:
        return "?"
    return "".join(part[0] for part in parts[:2]).upper()


def _profile_dict(data: dict) -> dict:
    profile = {**_DEFAULT_PROFILE, **data}
    profile["initials"] = _initials(profile["name"])
    return profile


def get_profile() -> dict:
    with _connect() as connection:
        row = connection.execute(
            "SELECT name, role, designation, timezone, email, updated_at "
            "FROM profile WHERE id = 1").fetchone()
    return _profile_dict(dict(row) if row else {})


def save_profile(fields: dict) -> dict:
    now = _now()
    values = {key: str(fields.get(key, _DEFAULT_PROFILE[key])).strip()
              for key in _DEFAULT_PROFILE if key != "updated_at"}
    with _connect() as connection:
        connection.execute(
            "INSERT INTO profile (id, name, role, designation, timezone, "
            "email, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(id) DO UPDATE SET name = excluded.name, "
            "role = excluded.role, designation = excluded.designation, "
            "timezone = excluded.timezone, email = excluded.email, "
            "updated_at = excluded.updated_at",
            (values["name"], values["role"], values["designation"],
             values["timezone"], values["email"], now))
    return get_profile()
