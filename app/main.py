"""FastAPI application: JSON API + static frontend.

Run locally:
    uvicorn app.main:app --reload
Then open http://127.0.0.1:8000
"""

from __future__ import annotations

import csv
import io
import re
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator
from starlette.concurrency import run_in_threadpool

from . import analytics, case_csv, hardening, integration_settings, storage
from .agent import QAAgent, list_skills
from .duplicates import DEFAULT_THRESHOLD, find_duplicates
from .features import (
    FEATURE_GROUPS,
    clear_runtime_overrides,
    deployed_mode,
    feature_status,
    is_enabled,
    resolution_source,
    set_runtime_override,
)
from .generator import TEST_TYPES, generate
from .integrations import INTEGRATION_CLIENTS, IntegrationNotConfigured
from .llm import provider_status, selected_provider_name
from .openapi import OpenAPIError, generate_from_openapi
from .sources import (
    EXECUTION_LABELS,
    bug_url,
    execution_summary,
    normalise_sources,
    parse_figma_key,
)

STATIC_DIR = Path(__file__).parent / "static"
ASTRYX_DIST_DIR = Path(__file__).parent.parent / "frontend" / "dist"

app = FastAPI(
    title="AI QA Agent",
    description="QA agent with reusable skills: turn requirements into reviewed "
                "test cases, coverage analysis and Playwright automation.",
    version="1.8.0",
)


app.add_middleware(hardening.HardeningMiddleware)


class SourceInput(BaseModel):
    """One attached source fetched from Jira/Azure DevOps/Figma."""

    type: str = Field(..., pattern="^(jira|azure_devops|figma)$")
    id: str = Field(default="", max_length=120)
    title: str = Field(default="", max_length=300)
    requirement: str = Field(default="", max_length=8000)
    acceptance_criteria: str = Field(default="", max_length=8000)
    context: str = Field(default="", max_length=8000)
    frames: list[str] = Field(default_factory=list, max_length=50)
    texts: list[str] = Field(default_factory=list, max_length=100)
    url: str = Field(default="", max_length=500)


class GenerateRequest(BaseModel):
    feature: str = Field(..., min_length=2, max_length=120, examples=["User login"])
    requirement: str = Field(default="", max_length=8000)
    sources: list[SourceInput] = Field(
        default_factory=list, max_length=10,
        description="Attached Jira/Azure DevOps/Figma sources to combine "
                    "with the manual requirement (ADR-0018).")
    acceptance_criteria: str = Field(default="", max_length=8000)
    test_types: list[str] = Field(default_factory=lambda: list(TEST_TYPES))
    max_cases: int = Field(default=20, ge=1, le=50)
    engine: str = Field(default="auto", pattern="^(auto|demo|llm)$")
    project_id: int | None = Field(
        default=None,
        description="Saved project to attach this run to (persistence); "
                    "omit to auto-create/find one named after the feature.",
    )


class ExportRequest(BaseModel):
    format: str = Field(..., pattern="^(csv|markdown|json)$")
    feature: str = "Test cases"
    test_cases: list[dict]


class AgentRunRequest(GenerateRequest):
    goal: str = Field(
        default="Generate reviewed test cases with coverage analysis and Playwright automation",
        max_length=500,
    )
    skills: list[str] | None = Field(
        default=None,
        description="Explicit skill pipeline; omit to let the agent plan from the goal.",
    )
    failure_log: str = Field(
        default="",
        max_length=100_000,
        description="Optional Playwright failure output for the "
                    "failure_analysis and playwright_healer skills.",
    )
    openapi_spec: dict | str | None = Field(
        default=None,
        description="Optional OpenAPI 3.x spec (object or JSON string) "
                    "for the openapi_testing skill.",
    )
    existing_cases: list[dict] = Field(
        default_factory=list,
        description="Optional existing suite for duplicate_detection.",
    )
    code_under_review: str = Field(
        default="",
        max_length=100_000,
        description="Optional test/source code for the review skills; "
                    "defaults to reviewing the generated Playwright suite.",
    )


def _validate_input(payload: GenerateRequest) -> list[dict]:
    """Manual requirement and/or attached sources must carry substance."""
    sources = normalise_sources(
        [source.model_dump() for source in payload.sources])
    combined = payload.requirement.strip() + "".join(
        source["requirement"] + source["context"] for source in sources)
    if len(combined.strip()) < 10:
        raise HTTPException(
            status_code=422,
            detail="Add a requirement of at least a sentence, or attach "
                   "a Jira/Azure DevOps/Figma source.")
    return sources


def _enrich_cases(data: dict) -> dict:
    cases = []
    for case in data.get("test_cases", []):
        cases.append({
            **case,
            "sources": case.get("sources", []),
            "actual_result": case.get("actual_result", ""),
            "execution_status": case.get("execution_status") or "not_run",
            "bug_id": case.get("bug_id", ""),
            "bug_url": case.get("bug_url") or bug_url(case.get("bug_id", "")),
            "executed_by": case.get("executed_by", ""),
            "executed_at": case.get("executed_at", ""),
            "origin": case.get("origin", ""),
        })
    return {**data, "test_cases": cases,
            "execution_summary": execution_summary(cases)}


def _persistence_enabled() -> bool:
    return is_enabled("persistence")


def _require_persistence() -> None:
    if not _persistence_enabled():
        raise HTTPException(
            status_code=403,
            detail="Persistence is disabled. Enable it with "
                   "FEATURE_PERSISTENCE=true or POST /api/features/persistence.",
        )


def _save_run(kind: str, payload: GenerateRequest, data: dict,
              goal: str = "") -> dict:
    """Auto-save a generate/agent result when persistence is on.

    Backwards compatible: only adds run_id/project_id and enriches each
    test case with db_id/status/reviewer/version.
    """
    data = _enrich_cases(data)
    if not _persistence_enabled():
        return {**data, "run_id": None, "project_id": None}
    try:
        saved = storage.save_run(
            kind=kind,
            feature=data.get("feature", payload.feature.strip()),
            requirement=payload.requirement.strip(),
            acceptance_criteria=payload.acceptance_criteria.strip(),
            goal=goal,
            engine=data.get("engine", ""),
            coverage=data.get("coverage", {}),
            risks_and_gaps=data.get("risks_and_gaps", []),
            test_cases=data.get("test_cases", []),
            project_id=payload.project_id,
            sources=data.get("sources", []),
        )
    except Exception:  # persistence must never break generation
        return {**data, "run_id": None, "project_id": None}
    return _enrich_cases({**data, "run_id": saved["run_id"],
                          "project_id": saved["project_id"],
                          "test_cases": saved["test_cases"]})


@app.get("/api/health")
def health() -> dict:
    provider = selected_provider_name()
    return {
        "status": "ok",
        "llm_configured": provider is not None,
        "llm_provider": provider,
        "engine": "llm" if provider else "demo",
        "test_types": list(TEST_TYPES),
        "persistence": _persistence_enabled(),
        "environment": hardening.environment_name(),
        "deployed": deployed_mode(),
        "auth_enabled": is_enabled("auth"),
        "rate_limit_enabled": is_enabled("rate_limit"),
        "audit_log_enabled": is_enabled("audit_log"),
        "metrics_enabled": is_enabled("metrics"),
        "security_headers_enabled": is_enabled("security_headers"),
    }


@app.get("/api/llm/providers")
def llm_providers() -> dict:
    """LLM provider status: toggle, configured, selected. No secrets."""
    return {"providers": provider_status(), "selected": selected_provider_name()}


@app.post("/api/generate")
def generate_test_cases(payload: GenerateRequest) -> dict:
    sources = _validate_input(payload)
    result = generate(
        feature=payload.feature.strip(),
        requirement=payload.requirement.strip(),
        criteria_text=payload.acceptance_criteria.strip(),
        test_types=payload.test_types,
        max_cases=payload.max_cases,
        engine=payload.engine,
        sources=sources,
    )
    return _save_run("generate", payload, result.to_dict())


# Toggle -> agent skill(s) removed from catalogue/pipeline when off.
SKILL_TOGGLES = {
    "openapi": "openapi_testing",
    "playwright": "playwright_generation",
    "accessibility": "accessibility_testing",
    "visual_regression": "visual_regression",
    "k6": "performance_testing_k6",
    "analytics": "flaky_analysis",
}


@app.get("/api/agent/skills")
def agent_skills() -> dict:
    """Catalogue of QA skills the agent can plan and run.

    Skills behind a disabled feature toggle are omitted, so the UI
    catalogue matches what a run would actually execute (ADR-0020).
    """
    disabled = {skill for toggle, skill in SKILL_TOGGLES.items()
                if not is_enabled(toggle)}
    return {"skills": [skill for skill in list_skills()
                       if skill["name"] not in disabled]}


@app.post("/api/agent/run")
def run_agent(payload: AgentRunRequest) -> dict:
    """Run the QA agent: plan skills, execute them, return trace + artefacts."""
    sources = _validate_input(payload)
    skills = payload.skills
    # Feature toggles: skills behind a disabled toggle leave the pipeline.
    for toggle, skill_name in SKILL_TOGGLES.items():
        if not is_enabled(toggle):
            skills = [s for s in (skills or QAAgent().plan(payload.goal))
                      if s != skill_name]
    try:
        result = QAAgent().run(
            feature=payload.feature.strip(),
            requirement=payload.requirement.strip(),
            acceptance_criteria=payload.acceptance_criteria.strip(),
            goal=payload.goal.strip(),
            test_types=payload.test_types,
            max_cases=payload.max_cases,
            engine=payload.engine,
            code_under_review=payload.code_under_review,
            failure_log=payload.failure_log,
            openapi_spec=payload.openapi_spec,
            existing_cases=payload.existing_cases,
            sources=sources,
            requested_skills=skills,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _save_run("agent", payload, result.to_dict(), goal=payload.goal.strip())


class OpenAPIGenerateRequest(BaseModel):
    spec: dict | str = Field(
        ...,
        description="OpenAPI 3.x spec as a JSON object or JSON string. "
                    "YAML is not supported (convert to JSON first).",
    )
    max_cases: int = Field(default=100, ge=1, le=500)
    project_id: int | None = Field(
        default=None,
        description="Saved project to attach this run to (persistence).",
    )


@app.post("/api/openapi/generate")
def generate_from_openapi_spec(payload: OpenAPIGenerateRequest) -> dict:
    """Generate API contract test cases + Playwright API suite from a spec."""
    if not is_enabled("openapi"):
        raise HTTPException(
            status_code=403,
            detail="OpenAPI input is disabled. Enable it with "
                   "FEATURE_OPENAPI=true or POST /api/features/openapi.",
        )
    try:
        result = generate_from_openapi(payload.spec, max_cases=payload.max_cases)
    except OpenAPIError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    result = _enrich_cases(result)
    if not _persistence_enabled():
        return {**result, "run_id": None, "project_id": None}
    try:
        saved = storage.save_run(
            kind="openapi",
            feature=result["feature"],
            requirement=f"OpenAPI {result['openapi_version']} spec: "
                        f"{result['api_title']} {result['api_version']} "
                        f"({len(result['operations'])} operations)",
            engine=result["engine"],
            coverage=result["coverage"],
            risks_and_gaps=result["risks_and_gaps"],
            test_cases=result["test_cases"],
            project_id=payload.project_id,
        )
    except Exception:  # persistence must never break generation
        return {**result, "run_id": None, "project_id": None}
    return _enrich_cases({**result, "run_id": saved["run_id"],
                          "project_id": saved["project_id"],
                          "test_cases": saved["test_cases"]})


# ---------------------------------------------------------------------------
# Feature toggles and integrations
# ---------------------------------------------------------------------------

class FeatureToggleRequest(BaseModel):
    enabled: bool


class JiraImportRequest(BaseModel):
    issue_key: str = Field(..., pattern=r"^[A-Za-z][A-Za-z0-9_]*-\d+$", examples=["QA-123"])


class AzureImportRequest(BaseModel):
    work_item_id: int = Field(..., gt=0)


class SlackNotifyRequest(BaseModel):
    message: str = Field(..., min_length=1, max_length=3000)


class FigmaFileRequest(BaseModel):
    # Raw file key or a full figma.com file/design URL.
    file_key: str = Field(..., min_length=5, max_length=500)


@app.get("/api/features")
def features() -> dict:
    """All feature toggles with their current state."""
    return {"features": feature_status(), "groups": FEATURE_GROUPS,
            "environment": hardening.environment_name(),
            "deployed": deployed_mode(), "locked": deployed_mode()}


@app.get("/api/metrics")
def metrics() -> dict:
    """In-memory request counters (single-instance; FEATURE_METRICS)."""
    if not is_enabled("metrics"):
        raise HTTPException(
            status_code=403,
            detail="Metrics are disabled. Enable them with "
                   "FEATURE_METRICS=true or POST /api/features/metrics.")
    return hardening.metrics_snapshot()


@app.get("/api/audit")
def audit(limit: int = 100) -> dict:
    """Recent audit-log entries, newest first (FEATURE_AUDIT_LOG).

    Protected by API-key auth when FEATURE_AUTH is on (middleware).
    Entries contain no request bodies or credentials.
    """
    if not is_enabled("audit_log"):
        raise HTTPException(
            status_code=403,
            detail="Audit log is disabled. Enable it with "
                   "FEATURE_AUDIT_LOG=true or POST /api/features/audit_log.")
    return {"entries": hardening.list_audit(limit=limit)}


def _require_toggles_unlocked() -> None:
    if deployed_mode():
        raise HTTPException(
            status_code=403,
            detail="Feature toggles are locked in deployed mode "
                   "(QA_AGENT_ENV=production) and are controlled by "
                   "environment variables only (FEATURE_<NAME>). "
                   "Persisted overrides are ignored there. Change the "
                   "environment and restart to change a toggle.")


@app.delete("/api/features/overrides")
def reset_feature_overrides() -> dict:
    """Clear all persisted toggle overrides (back to env/default).

    Locked in deployed mode, like toggling. The audit middleware
    records this mutating call when FEATURE_AUDIT_LOG is on.
    """
    _require_toggles_unlocked()
    removed = clear_runtime_overrides()
    return {"removed": removed, "features": feature_status()}


@app.post("/api/features/{name}")
def toggle_feature(name: str, payload: FeatureToggleRequest) -> dict:
    """Persist a toggle override in SQLite (survives restart; ADR-0020).

    Resolution: persisted override -> FEATURE_<NAME> env -> default.
    Locked in deployed mode (QA_AGENT_ENV=production): toggles are
    controlled by environment variables only there, and any persisted
    override saved earlier is ignored. The audit middleware records
    this mutating call when FEATURE_AUDIT_LOG is on.
    """
    _require_toggles_unlocked()
    try:
        set_runtime_override(name, payload.enabled)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return {"name": name, "enabled": is_enabled(name),
            "source": resolution_source(name), "persisted": True}


@app.get("/api/integrations")
def integrations() -> dict:
    """Integration status: toggle state + whether credentials are configured.

    Credential values are never returned.
    """
    return {"integrations": [
        {
            "name": name,
            "enabled": is_enabled(name),
            "configured": client.configured(),
            "toggle_env_var": f"FEATURE_{name.upper()}",
        }
        for name, client in INTEGRATION_CLIENTS.items()
    ]}


def _integration_client(name: str):
    if not is_enabled(name):
        raise HTTPException(
            status_code=403,
            detail=f"The {name} integration is disabled. "
                   f"Enable it with FEATURE_{name.upper()}=true or POST /api/features/{name}.",
        )
    try:
        return INTEGRATION_CLIENTS[name]()
    except IntegrationNotConfigured as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.post("/api/integrations/jira/import")
def jira_import(payload: JiraImportRequest) -> dict:
    return _integration_client("jira").import_issue(payload.issue_key.upper())


@app.post("/api/integrations/azure-devops/import")
def azure_import(payload: AzureImportRequest) -> dict:
    return _integration_client("azure_devops").import_work_item(payload.work_item_id)


@app.post("/api/integrations/slack/notify")
def slack_notify(payload: SlackNotifyRequest) -> dict:
    return _integration_client("slack").notify(payload.message)


@app.post("/api/integrations/figma/file")
def figma_file(payload: FigmaFileRequest) -> dict:
    return _integration_client("figma").file_summary(parse_figma_key(payload.file_key))

class SourcesCombineRequest(BaseModel):
    feature: str = Field(default="", max_length=120)
    requirement: str = Field(default="", max_length=8000)
    acceptance_criteria: str = Field(default="", max_length=8000)
    sources: list[SourceInput] = Field(default_factory=list, max_length=10)


@app.post("/api/sources/combine")
def sources_combine(payload: SourcesCombineRequest) -> dict:
    """Preview the merged requirement/criteria from manual + sources."""
    from .sources import combine_inputs, source_ref

    sources = normalise_sources(
        [source.model_dump() for source in payload.sources])
    feature, requirement, criteria = combine_inputs(
        payload.feature, payload.requirement,
        payload.acceptance_criteria, sources)
    return {"feature": feature, "requirement": requirement,
            "acceptance_criteria": criteria, "sources": sources,
            "source_refs": [source_ref(source) for source in sources]}


class DuplicatesRequest(BaseModel):
    test_cases: list[dict] = Field(default_factory=list)
    existing: list[dict] | None = Field(
        default=None,
        description="Existing suite to compare against; omit and pass "
                    "project_id to compare with saved project cases.",
    )
    project_id: int | None = None
    threshold: float = Field(default=DEFAULT_THRESHOLD, ge=0.1, le=1.0)


@app.post("/api/cases/duplicates")
def case_duplicates(payload: DuplicatesRequest) -> dict:
    """Duplicate/near-duplicate pairs within a set and vs an existing suite."""
    existing = payload.existing
    if existing is None and payload.project_id is not None:
        _require_persistence()
        if storage.get_project(payload.project_id) is None:
            raise HTTPException(status_code=404, detail="Project not found.")
        existing = storage.list_project_cases(payload.project_id)
    return find_duplicates(payload.test_cases, existing=existing,
                           threshold=payload.threshold)


class PushCasesRequest(BaseModel):
    test_cases: list[dict] = Field(default_factory=list)
    run_id: int | None = Field(
        default=None,
        description="Saved run to push from; only approved cases are "
                    "pushed unless include_draft is true.",
    )
    include_draft: bool = False


def _cases_to_push(payload: PushCasesRequest) -> list[dict]:
    if payload.run_id is None:
        if not payload.test_cases:
            raise HTTPException(
                status_code=422,
                detail="Provide test_cases or run_id.")
        return payload.test_cases
    _require_persistence()
    run = storage.get_run(payload.run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Run not found.")
    allowed = {"approved", "draft"} if payload.include_draft else {"approved"}
    cases = [case for case in run["test_cases"]
             if case.get("status", "draft") in allowed]
    if not cases:
        raise HTTPException(
            status_code=422,
            detail="No approved cases in this run to push"
                   + ("." if payload.include_draft
                      else " (approve cases first, or set include_draft)."))
    return cases


@app.post("/api/integrations/testrail/push")
def testrail_push(payload: PushCasesRequest) -> dict:
    return _integration_client("testrail").push_cases(_cases_to_push(payload))


@app.post("/api/integrations/zephyr/push")
def zephyr_push(payload: PushCasesRequest) -> dict:
    return _integration_client("zephyr").push_cases(_cases_to_push(payload))


@app.post("/api/integrations/xray/push")
def xray_push(payload: PushCasesRequest) -> dict:
    return _integration_client("xray").push_cases(_cases_to_push(payload))




# ---------------------------------------------------------------------------
# Integration settings: saved credentials (app.integration_settings)
#
# Resolution is saved value -> environment variable. Secrets are never
# returned (only configured/source). Saving is locked in deployed mode,
# like feature toggles; the audit middleware records method/path/status
# only, never request bodies, so saved secrets cannot land in the log.
# ---------------------------------------------------------------------------

class IntegrationSettingsRequest(BaseModel):
    fields: dict[str, str] = Field(
        default_factory=dict,
        description="Env-var name -> new value. A blank secret keeps "
                    "the current saved value; a blank non-secret "
                    "removes the saved value (env fallback).")
    clear: list[str] = Field(
        default_factory=list,
        description="Env-var names whose saved values to remove.")


def _integration_or_404(name: str) -> None:
    if name not in integration_settings.INTEGRATIONS:
        raise HTTPException(
            status_code=404,
            detail=f"Unknown integration: {name}. Available: "
                   + ", ".join(integration_settings.INTEGRATIONS))


@app.get("/api/integration-settings")
def get_integration_settings() -> dict:
    """All integrations + LLM providers with per-field status.

    Field shape: {key, label, secret, required, placeholder,
    configured, source: saved|env|none, value} where value is the
    effective non-secret value and always "" for secrets.
    """
    return {"integrations": integration_settings.all_integration_status(),
            "locked": deployed_mode()}


@app.put("/api/integration-settings/{name}")
def put_integration_settings(name: str,
                             payload: IntegrationSettingsRequest) -> dict:
    """Save settings for one integration; returns its status.

    404 unknown integration, 403 in deployed mode (env-only there),
    422 unknown field key.
    """
    _integration_or_404(name)
    if deployed_mode():
        raise HTTPException(
            status_code=403,
            detail="Integration settings are locked in deployed mode "
                   "(QA_AGENT_ENV=production) and are controlled by "
                   "environment variables only. Change the environment "
                   "and restart to change credentials.")
    try:
        return integration_settings.save_settings(
            name, fields=payload.fields, clear=payload.clear)
    except integration_settings.UnknownField as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@app.post("/api/integration-settings/{name}/test")
def test_integration_settings(name: str) -> dict:
    """Lightweight connection test: {ok, detail}, never secrets.

    404 unknown integration, 403 when its toggle is off, 503 naming
    the missing env vars when not configured. Otherwise one cheap
    authenticated request (Slack webhook is presence-only).
    """
    _integration_or_404(name)
    if not is_enabled(name):
        raise HTTPException(
            status_code=403,
            detail=f"The {name} integration is disabled. "
                   f"Enable it with FEATURE_{name.upper()}=true or "
                   f"POST /api/features/{name}.")
    missing = integration_settings.missing_fields(name)
    if missing:
        label = integration_settings.INTEGRATIONS[name].label
        raise HTTPException(
            status_code=503,
            detail=f"{label} is enabled but not configured. "
                   f"Set: {', '.join(missing)}")
    # Called through the module so tests can patch
    # app.integration_settings.ping_integration.
    return integration_settings.ping_integration(name)


# ---------------------------------------------------------------------------
# Enhance / append test cases with additional information
# ---------------------------------------------------------------------------

class EnhanceCasesRequest(BaseModel):
    feature: str = Field(default="", max_length=120)
    requirement: str = Field(default="", max_length=8000)
    acceptance_criteria: str = Field(default="", max_length=8000)
    test_cases: list[dict] = Field(default_factory=list)
    additional_info: str = Field(default="", max_length=20000)
    # Attached Jira/Azure DevOps/Figma sources (same shape as
    # /api/generate); non-dict entries are ignored by normalisation.
    sources: list = Field(default_factory=list, max_length=10)
    mode: str = Field(default="enhance", pattern="^(enhance|append)$")
    count: int | None = Field(
        default=None, ge=1, le=50,
        description="Append: max new cases (default 5). "
                    "Enhance: cap on derived cases added.")
    test_types: list[str] | None = None


_CLAUSE_TYPE_KEYWORDS = (
    ("security", ("unauthorized", "unauthorised", "permission", "password",
                  "token", "session", "security", "encrypt", "xss",
                  "injection", "access denied", "role-based", "rbac",
                  "authentication", "lockout", "otp", "two-factor", "2fa")),
    ("api", ("api", "endpoint", "request", "response", "status code",
             "payload", "json", "http", "429", "401", "403", "404", "500")),
    ("ui", ("button", "screen", "page", "display", "visible", "layout",
            "click", "form", "dropdown", "modal", "label", "responsive",
            "banner", "message is shown", "shows", "shown")),
    ("negative", ("invalid", "error", "fail", "reject", "empty", "missing",
                  "not allowed", "exceeds", "duplicate", "expired",
                  "expires", "blocked", "denied")),
)


def _info_clauses(additional_info: str) -> list[str]:
    """Split additional info into clauses (lines, bullets, sentences)."""
    clauses: list[str] = []
    seen: set[str] = set()
    for line in additional_info.splitlines():
        line = re.sub(r"^\s*(?:[-*•]|\d+[.)])\s*", "", line).strip()
        for part in re.split(r";\s*|(?<=[.!?])\s+", line):
            clause = part.strip(" \t.!?")
            key = clause.lower()
            if len(clause) >= 10 and key not in seen:
                seen.add(key)
                clauses.append(clause)
    if not clauses and additional_info.strip():
        clauses = [additional_info.strip()[:300]]
    return clauses[:10]


def _clause_type(clause: str) -> str:
    lowered = f" {clause.lower()} "
    for case_type, keywords in _CLAUSE_TYPE_KEYWORDS:
        if any(keyword in lowered for keyword in keywords):
            return case_type
    return "functional"


def _next_case_number(test_cases: list[dict]) -> int:
    highest = 0
    for case in test_cases:
        match = re.search(r"(\d+)$", str(case.get("id", "")))
        if match:
            highest = max(highest, int(match.group(1)))
    return highest + 1


def _relevant_clause(case: dict, clauses: list[str]) -> str:
    """Clause with the most keyword overlap with a case (else first)."""
    case_words = set(re.findall(
        r"[a-z0-9]+",
        f"{case.get('title', '')} {case.get('expected_result', '')}".lower()))
    best, best_overlap = clauses[0], -1
    for clause in clauses:
        overlap = len(case_words
                      & set(re.findall(r"[a-z0-9]+", clause.lower())))
        if overlap > best_overlap:
            best, best_overlap = clause, overlap
    return best


def _enhance_cases(payload: EnhanceCasesRequest, feature: str,
                   sources: list[dict]) -> dict:
    info = payload.additional_info.strip()
    if not info:
        raise HTTPException(
            status_code=422,
            detail="additional_info is required for mode=enhance.")
    clauses = _info_clauses(info)
    cap = payload.count or len(clauses)

    # Enrich existing cases deterministically, referencing the info.
    enriched = []
    for original in payload.test_cases:
        case = {**original}
        clause = _relevant_clause(case, clauses)
        steps = case.get("steps") or []
        if isinstance(steps, str):
            steps = [steps]
        steps = [str(step) for step in steps]
        verify_step = f"Verify the additional information: {clause}"
        if not any(clause.lower() in step.lower() for step in steps):
            steps.append(verify_step)
        case["steps"] = steps
        expected = str(case.get("expected_result", "")).strip()
        if clause.lower() not in expected.lower():
            addition = f"Additional information is honoured: {clause}."
            case["expected_result"] = (
                f"{expected} {addition}".strip() if expected else addition)
        tags = [str(tag) for tag in case.get("tags") or []]
        if "enhanced" not in tags:
            tags.append("enhanced")
        case["tags"] = tags
        case_sources = [str(s) for s in case.get("sources") or []]
        if "enhanced" not in case_sources:
            case_sources.append("enhanced")
        case["sources"] = case_sources
        case["origin"] = case.get("origin") or "original"
        case["enhanced"] = True
        enriched.append(case)

    # Added cases: try the LLM when one is configured; any failure or
    # all-duplicate result falls back to deterministic clause cases.
    added: list[dict] = []
    engine = "demo"
    note = ("Existing cases enriched and new cases derived "
            "deterministically from the additional information "
            "(offline demo engine).")
    if selected_provider_name():
        try:
            result = generate(
                feature=feature,
                requirement=(payload.requirement.strip()
                             + "\n\nAdditional information:\n" + info).strip(),
                criteria_text=payload.acceptance_criteria.strip(),
                test_types=payload.test_types,
                max_cases=min(50, cap + len(enriched) + 5),
                engine="llm",
                sources=sources,
            )
        except Exception:  # generate() already falls back; be safe
            result = None
        if result is not None and result.engine.startswith("llm:"):
            for candidate in result.to_dict()["test_cases"]:
                if len(added) >= cap:
                    break
                if find_duplicates([candidate], existing=enriched + added,
                                   threshold=0.6)["duplicate_count"]:
                    continue
                added.append(candidate)
            if added:
                engine = result.engine
                note = ("Existing cases enriched deterministically from "
                        "the additional information; added cases "
                        f"generated by {result.engine} and de-duplicated "
                        "against the existing cases.")
            else:
                note = ("LLM returned no non-duplicate cases; existing "
                        "cases enriched and new cases derived "
                        "deterministically from the additional "
                        "information (offline demo engine).")
        elif result is not None and result.warning:
            note = (f"{result.warning} Existing cases enriched and new "
                    "cases derived deterministically from the "
                    "additional information.")

    if not added:
        existing_titles = {str(case.get("title", "")).lower()
                           for case in enriched}
        slug = feature.lower().replace(" ", "-")
        for clause in clauses[:cap]:
            case_type = _clause_type(clause)
            title = f"Verify {clause[0].lower() + clause[1:]}"[:160]
            if title.lower() in existing_titles:
                continue
            added.append({
                "id": "",
                "title": title,
                "type": case_type,
                "priority": "High" if case_type == "security" else "Medium",
                "preconditions": (
                    f"User is on the {feature} feature. "
                    f"Additional information: {clause}."),
                "steps": [
                    f"Set up {feature} with data relevant to: {clause}",
                    f"Exercise the scenario described: {clause}",
                    "Observe the result and any error or state changes",
                ],
                "test_data": f"Data exercising: {clause}",
                "expected_result": (
                    "The behaviour matches the additional "
                    f"information: {clause}."),
                "tags": [slug, case_type, "enhanced"],
                "sources": ["enhanced"],
                "origin": "enhanced",
            })

    number = _next_case_number(enriched)
    for case in added:
        case["id"] = f"TC-{number:03d}"
        number += 1
        case["sources"] = ["enhanced"]
        case["origin"] = "enhanced"
        tags = [str(tag) for tag in case.get("tags") or []]
        if "enhanced" not in tags:
            tags.append("enhanced")
        case["tags"] = tags

    test_cases = _enrich_cases(
        {"test_cases": enriched + added})["test_cases"]
    return {
        "feature": feature,
        "mode": "enhance",
        "test_cases": test_cases,
        "added_cases": test_cases[len(enriched):],
        "engine": engine,
        "note": note,
    }


def _append_cases(payload: EnhanceCasesRequest, feature: str,
                  sources: list[dict]) -> dict:
    count = payload.count or 5
    info = payload.additional_info.strip()
    requirement = payload.requirement.strip()
    if info:
        requirement = (requirement + "\n\nAdditional information:\n"
                       + info).strip()
    if (not payload.feature.strip() and len(requirement) < 10
            and not sources):
        raise HTTPException(
            status_code=422,
            detail="Provide a feature, requirement or additional_info "
                   "to generate more cases from.")
    result = generate(
        feature=feature,
        requirement=requirement,
        criteria_text=payload.acceptance_criteria.strip(),
        test_types=payload.test_types,
        # Generate a larger pool so de-duplication still leaves
        # `count` genuinely new cases where possible.
        max_cases=min(50, max(count * 4, count + 10, 20)),
        engine="auto",
        sources=sources,
    )
    existing = [{**case, "origin": case.get("origin") or "original"}
                for case in payload.test_cases]
    added: list[dict] = []
    for candidate in result.to_dict()["test_cases"]:
        if len(added) >= count:
            break
        if find_duplicates([candidate], existing=existing + added,
                           threshold=0.6)["duplicate_count"]:
            continue
        candidate["origin"] = "appended"
        added.append(candidate)
    number = _next_case_number(existing)
    for case in added:
        case["id"] = f"TC-{number:03d}"
        number += 1
    note = (f"Generated with the {result.engine} engine and "
            "de-duplicated against the existing cases "
            "(similarity threshold 0.6); added_cases holds only the "
            "new cases.")
    if result.warning:
        note = f"{result.warning} {note}"
    if len(added) < count:
        note += (f" Only {len(added)} non-duplicate case(s) were "
                 f"available (requested {count}).")
    test_cases = _enrich_cases(
        {"test_cases": existing + added})["test_cases"]
    return {
        "feature": feature,
        "mode": "append",
        "test_cases": test_cases,
        "added_cases": test_cases[len(existing):],
        "engine": result.engine,
        "note": note,
    }


@app.post("/api/cases/enhance")
def enhance_cases(payload: EnhanceCasesRequest) -> dict:
    """Enhance existing cases with additional info, or append new ones.

    ``mode=enhance`` (additional_info required): existing cases are
    enriched referencing the info and new clause-derived cases are
    added (origin/sources "enhanced"); an LLM is attempted for the
    added cases when configured, with deterministic fallback.
    ``mode=append`` (test_cases may be empty): more cases are
    generated from requirement + additional_info, de-duplicated
    against the existing cases; added_cases holds only the new ones
    (origin "appended", up to count, default 5). In both modes
    test_cases is the full resulting list. Response:
    {feature, mode, test_cases, added_cases, engine, note}.
    """
    sources = normalise_sources(
        [source for source in payload.sources
         if isinstance(source, dict)])
    feature = payload.feature.strip() or "Feature"
    if payload.mode == "append":
        return _append_cases(payload, feature, sources)
    return _enhance_cases(payload, feature, sources)


# ---------------------------------------------------------------------------
# Draft save: persist the current (possibly edited/enhanced) case set
# ---------------------------------------------------------------------------

class DraftSaveRequest(BaseModel):
    feature: str = Field(..., min_length=2, max_length=120)
    requirement: str = Field(default="", max_length=8000)
    acceptance_criteria: str = Field(default="", max_length=8000)
    test_cases: list[dict] = Field(default_factory=list)
    sources: list = Field(default_factory=list, max_length=10)
    project_id: int | None = None


@app.post("/api/drafts", status_code=201)
def save_draft(payload: DraftSaveRequest) -> dict:
    """Persist a draft run (kind=draft, cases status=draft).

    Returns {run_id, project_id, kind, feature, test_cases,
    execution_summary} with cases enriched (db_id/status/version,
    origin/sources/execution preserved). 403 when persistence is off.
    """
    _require_persistence()
    # Attached-source dicts are normalised; plain source refs
    # (e.g. "JIRA:QA-123") are preserved as-is on the draft run.
    sources = normalise_sources(
        [source for source in payload.sources
         if isinstance(source, dict)])
    sources += [source for source in payload.sources
                if isinstance(source, str) and source.strip()]
    saved = storage.save_run(
        kind="draft",
        feature=payload.feature.strip(),
        requirement=payload.requirement.strip(),
        acceptance_criteria=payload.acceptance_criteria.strip(),
        engine="draft",
        test_cases=payload.test_cases,
        project_id=payload.project_id,
        sources=sources,
    )
    enriched = _enrich_cases({"test_cases": saved["test_cases"]})
    return {
        "run_id": saved["run_id"],
        "project_id": saved["project_id"],
        "kind": "draft",
        "feature": payload.feature.strip(),
        "sources": sources,
        "test_cases": enriched["test_cases"],
        "execution_summary": enriched["execution_summary"],
    }


# ---------------------------------------------------------------------------
# User profile (single-user; FEATURE_PROFILE, ADR-0019)
# ---------------------------------------------------------------------------

class ProfileRequest(BaseModel):
    name: str = Field(default="", max_length=120)
    role: str = Field(default="QA Engineer", max_length=60)
    designation: str = Field(default="", max_length=120)
    timezone: str = Field(default="UTC", max_length=64)
    email: str = Field(default="", max_length=254)

    @field_validator("name", "designation", "email", mode="before")
    @classmethod
    def _strip(cls, value):
        return value.strip() if isinstance(value, str) else value

    @field_validator("role")
    @classmethod
    def _valid_role(cls, value: str) -> str:
        if value not in storage.PROFILE_ROLES:
            raise ValueError(
                "Role must be one of: " + ", ".join(storage.PROFILE_ROLES))
        return value

    @field_validator("timezone")
    @classmethod
    def _valid_timezone(cls, value: str) -> str:
        from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

        # Browsers may report legacy IANA aliases (e.g. Asia/Calcutta)
        # that minimal tz databases do not ship; normalise to the
        # canonical name instead of rejecting the profile save.
        aliases = {
            "Asia/Calcutta": "Asia/Kolkata",
            "Asia/Saigon": "Asia/Ho_Chi_Minh",
            "Asia/Rangoon": "Asia/Yangon",
            "Asia/Katmandu": "Asia/Kathmandu",
            "Europe/Kiev": "Europe/Kyiv",
            "America/Godthab": "America/Nuuk",
            "US/Eastern": "America/New_York",
            "US/Central": "America/Chicago",
            "US/Mountain": "America/Denver",
            "US/Pacific": "America/Los_Angeles",
            "GMT": "UTC",
            "Etc/GMT": "UTC",
            "Etc/UTC": "UTC",
        }
        value = aliases.get(value.strip(), value.strip())
        try:
            ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError, KeyError) as exc:
            raise ValueError(
                f"Unknown IANA timezone: {value!r} "
                "(e.g. Asia/Kolkata, Europe/London, UTC).") from exc
        return value

    @field_validator("email")
    @classmethod
    def _valid_email(cls, value: str) -> str:
        if value and ("@" not in value or "." not in value.split("@")[-1]
                      or " " in value):
            raise ValueError("Email must look like name@example.com.")
        return value


def _require_profile() -> None:
    if not is_enabled("profile"):
        raise HTTPException(
            status_code=403,
            detail="User profile is disabled. Enable it with "
                   "FEATURE_PROFILE=true or POST /api/features/profile.")


@app.get("/api/profile")
def get_profile() -> dict:
    """Local user profile (defaults until first saved)."""
    _require_profile()
    return storage.get_profile()


@app.put("/api/profile")
def put_profile(payload: ProfileRequest) -> dict:
    """Create/replace the single local user profile."""
    _require_profile()
    return storage.save_profile(payload.model_dump())


# ---------------------------------------------------------------------------
# Persistence: projects, run history, edit/approve workflow
# ---------------------------------------------------------------------------

class ProjectRequest(BaseModel):
    name: str = Field(..., min_length=2, max_length=120)
    description: str = Field(default="", max_length=1000)


class CasePatchRequest(BaseModel):
    title: str | None = Field(default=None, min_length=2, max_length=300)
    type: str | None = None
    priority: str | None = Field(default=None, pattern="^(High|Medium|Low)$")
    preconditions: str | None = None
    steps: list[str] | None = None
    test_data: str | None = None
    expected_result: str | None = None
    tags: list[str] | None = None
    status: str | None = Field(default=None, pattern="^(draft|approved|rejected)$")
    reviewer: str | None = Field(default=None, max_length=120)
    actual_result: str | None = Field(default=None, max_length=4000)
    execution_status: str | None = Field(
        default=None, pattern="^(not_run|pass|fail|blocked|skipped)$")
    bug_id: str | None = Field(default=None, max_length=120)
    executed_by: str | None = Field(default=None, max_length=120)
    executed_at: str | None = Field(default=None, max_length=64)


@app.post("/api/projects", status_code=201)
def create_project(payload: ProjectRequest) -> dict:
    _require_persistence()
    return storage.create_project(payload.name, payload.description)


@app.get("/api/projects")
def list_projects() -> dict:
    _require_persistence()
    return {"projects": storage.list_projects()}


@app.get("/api/projects/{project_id}")
def get_project(project_id: int) -> dict:
    _require_persistence()
    project = storage.get_project(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found.")
    return project


@app.delete("/api/projects/{project_id}")
def delete_project(project_id: int) -> dict:
    _require_persistence()
    if not storage.delete_project(project_id):
        raise HTTPException(status_code=404, detail="Project not found.")
    return {"deleted": True, "project_id": project_id}


@app.get("/api/runs")
def list_runs(limit: int = 50, project_id: int | None = None) -> dict:
    """Run history, newest first."""
    _require_persistence()
    return {"runs": storage.list_runs(limit=limit, project_id=project_id)}


@app.get("/api/runs/{run_id}")
def get_run(run_id: int) -> dict:
    _require_persistence()
    run = storage.get_run(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Run not found.")
    return {**run, "execution_summary": execution_summary(run["test_cases"])}


@app.get("/api/runs/{run_id}/editable-csv")
def export_editable_run_csv(run_id: int) -> PlainTextResponse:
    _require_persistence()
    run = storage.get_run(run_id)
    scope = storage.csv_run_scope(run_id) if run else None
    if scope is None:
        raise HTTPException(status_code=404, detail="Run not found.")
    try:
        content = case_csv.render(scope, run["test_cases"])
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return PlainTextResponse(content, media_type="text/csv", headers={"Cache-Control": "no-store"})


@app.post("/api/runs/{run_id}/editable-csv")
async def import_editable_run_csv(run_id: int, request: Request) -> dict:
    _require_persistence()
    if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "text/csv":
        raise HTTPException(status_code=415, detail="Upload a text/csv file.")
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > case_csv.MAX_BYTES:
            raise HTTPException(status_code=413, detail="This CSV exceeds the size limit.")
        body.extend(chunk)
    return await run_in_threadpool(_apply_editable_run_csv, run_id, bytes(body))


def _apply_editable_run_csv(run_id: int, content: bytes) -> dict:
    scope = storage.csv_run_scope(run_id)
    if scope is None:
        raise HTTPException(status_code=404, detail="Run not found.")
    try:
        candidates, outcomes = case_csv.parse(scope, content)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    outcomes.update(storage.update_csv_titles(run_id, candidates))
    return {"rows": [{"line": line, "status": outcomes[line]} for line in sorted(outcomes)]}


@app.patch("/api/cases/{case_id}")
def patch_case(case_id: int, payload: CasePatchRequest) -> dict:
    """Edit a saved case and/or set its review status + reviewer.

    Every patch bumps the case version.
    """
    _require_persistence()
    fields = payload.model_dump(exclude_unset=True)
    if is_enabled("profile"):
        # Reviewer / executed-by default to the profile name (ADR-0019).
        profile_name = storage.get_profile()["name"]
        if profile_name:
            if "status" in fields and not fields.get("reviewer"):
                fields["reviewer"] = profile_name
            if ("execution_status" in fields
                    and fields["execution_status"] != "not_run"
                    and not fields.get("executed_by")):
                fields["executed_by"] = profile_name
    try:
        case = storage.update_case(case_id, fields)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if case is None:
        raise HTTPException(status_code=404, detail="Test case not found.")
    return {**case, "bug_url": bug_url(case.get("bug_id", ""))}


# ---------------------------------------------------------------------------
# Flaky-test analytics: Playwright JSON report ingestion + trends
# ---------------------------------------------------------------------------

class AnalyticsIngestRequest(BaseModel):
    report: dict
    run_label: str = Field(default="", max_length=120)


def _require_analytics() -> None:
    if not is_enabled("analytics"):
        raise HTTPException(
            status_code=403,
            detail="Analytics is disabled. Enable it with "
                   "FEATURE_ANALYTICS=true or POST /api/features/analytics.")


@app.post("/api/analytics/ingest", status_code=201)
def analytics_ingest(payload: AnalyticsIngestRequest) -> dict:
    """Ingest Playwright JSON reporter output (``--reporter=json``)."""
    _require_analytics()
    try:
        return analytics.ingest(payload.report, payload.run_label)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@app.get("/api/analytics/summary")
def analytics_summary() -> dict:
    _require_analytics()
    return analytics.summary()


@app.get("/api/analytics/flaky")
def analytics_flaky(limit: int = 50) -> dict:
    _require_analytics()
    return analytics.flaky(limit=max(1, min(limit, 500)))


@app.get("/api/analytics/failures")
def analytics_failures() -> dict:
    _require_analytics()
    return analytics.failures()


@app.get("/api/analytics/trends")
def analytics_trends() -> dict:
    _require_analytics()
    return analytics.trends()


@app.post("/api/export")
def export_test_cases(payload: ExportRequest) -> PlainTextResponse:
    """Server-side export, so the same formatting is available to API clients."""
    cases = _enrich_cases({"test_cases": payload.test_cases})["test_cases"]
    if payload.format == "json":
        import json

        return PlainTextResponse(json.dumps(cases, indent=2), media_type="application/json")

    if payload.format == "csv":
        buffer = io.StringIO()
        writer = csv.writer(buffer)
        writer.writerow(["ID", "Title", "Type", "Priority", "Preconditions",
                         "Steps", "Test Data", "Expected Result", "Tags",
                         "Sources", "Actual Result", "Status", "Bug ID",
                         "Executed By", "Executed At"])
        for c in cases:
            writer.writerow([
                c.get("id", ""), c.get("title", ""), c.get("type", ""), c.get("priority", ""),
                c.get("preconditions", ""), " | ".join(c.get("steps", [])),
                c.get("test_data", ""), c.get("expected_result", ""),
                ", ".join(c.get("tags", [])),
                ", ".join(c.get("sources", [])),
                c.get("actual_result", ""),
                EXECUTION_LABELS.get(c.get("execution_status", "not_run"), "Not Run"),
                c.get("bug_id", ""), c.get("executed_by", ""),
                c.get("executed_at", ""),
            ])
        return PlainTextResponse(buffer.getvalue(), media_type="text/csv")

    lines = [f"# Test cases: {payload.feature}", ""]
    for c in cases:
        lines += [
            f"## {c.get('id', '')} - {c.get('title', '')}",
            f"- **Type:** {c.get('type', '')}  |  **Priority:** {c.get('priority', '')}",
            f"- **Preconditions:** {c.get('preconditions', '')}",
            "- **Steps:**",
            *[f"  {i}. {step}" for i, step in enumerate(c.get("steps", []), 1)],
            f"- **Test data:** {c.get('test_data', '')}",
            f"- **Expected result:** {c.get('expected_result', '')}",
            f"- **Sources:** {', '.join(c.get('sources', []))}",
            f"- **Actual result:** {c.get('actual_result', '')}",
            "- **Status:** " + EXECUTION_LABELS.get(
                c.get("execution_status", "not_run"), "Not Run"),
            f"- **Bug ID:** {c.get('bug_id', '')}",
            f"- **Executed by:** {c.get('executed_by', '')}",
            f"- **Executed at:** {c.get('executed_at', '')}",
            "",
        ]
    return PlainTextResponse("\n".join(lines), media_type="text/markdown")


@app.get("/")
def index() -> FileResponse:
    """Astryx frontend when built and toggled on; vanilla otherwise."""
    astryx_index = ASTRYX_DIST_DIR / "index.html"
    if is_enabled("astryx_frontend") and astryx_index.exists():
        return FileResponse(astryx_index)
    return FileResponse(STATIC_DIR / "index.html")


app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
if ASTRYX_DIST_DIR.exists():
    app.mount("/assets", StaticFiles(directory=ASTRYX_DIST_DIR / "assets"),
              name="astryx-assets")
