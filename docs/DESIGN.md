# Design Document — AI QA Agent

| | |
|---|---|
| Status | Living document |
| Version | 1.8.0 |
| Last updated | 2026-12-18 |
| Related | [Architecture](ARCHITECTURE.md) · [Agent & skills](AGENT.md) · [Integrations](INTEGRATIONS.md) · [ADRs](adr/README.md) |

## 1. Problem

Writing good test cases from a user story is slow and inconsistent.
Coverage of negative, boundary, security and accessibility cases depends
on who writes them, acceptance criteria are often ambiguous, and turning
cases into automation is a second manual step. Existing AI tools either
generate shallow cases with no QA technique behind them, or require a
paid platform and an API key before they do anything.

## 2. Goals

1. Turn a requirement + acceptance criteria into structured, reviewable
   test cases in seconds.
2. Apply real test-design techniques (equivalence partitioning, boundary
   value analysis, decision tables), not just paraphrase the story.
3. Surface requirement quality problems *before* test design, like a QA
   engineer reviewing a story.
4. Show coverage: which acceptance criteria map to which cases, and
   where the gaps are.
5. Bridge manual and automated testing by generating Playwright specs.
6. Work immediately with **no API key**, and get smarter with one.
7. Integrate with the tools QA teams already use (Jira, Azure DevOps,
   Slack, Figma, GitHub Actions), each behind a feature toggle.

## 3. Non-goals

- Replacing QA judgement: generated cases are drafts for review.
- Executing tests against a customer's product autonomously.
- Storing credentials or acting on external systems without an explicit,
  toggled integration.
- Being a test-management system (TestRail/Zephyr remain the system of
  record; we export/import).

## 4. Users and primary flows

**Primary user:** a QA engineer / SDET, possibly building an AI-testing
portfolio or evaluating AI-assisted test design for their team.

| Flow | Steps |
|---|---|
| Generate cases | Enter feature, story, criteria → choose test types → generate → filter/edit → export CSV/Markdown/JSON |
| Run the agent | Same input → **Run QA agent** → inspect plan, trace, coverage, recommendations → download Playwright spec |
| Import a requirement | Enable Jira/Azure toggle → import issue/work item → run agent on it |
| Share results | Enable Slack toggle → post summary; CI posts failure alerts |
| Design-informed UI tests | Enable Figma toggle → read pages/frames → generate UI cases per frame |

## 5. Product design principles

1. **Transparent agent.** Every run shows its plan and a step-by-step
   trace. No black box.
2. **Offline-first.** The rule-based engine and all skills work with no
   network and no key; the LLM is an enhancement with fallback
   ([ADR-0001](adr/0001-offline-first-engine.md)).
3. **Skills, not prompts.** Test-design techniques are named, testable
   modules the agent composes
   ([ADR-0002](adr/0002-agent-and-skill-registry.md)).
4. **Toggles for everything optional.** Integrations ship dark and are
   enabled deliberately ([ADR-0003](adr/0003-feature-toggles.md)).
5. **Human in the loop.** Playwright output contains TODO locators and
   review notes on purpose ([ADR-0005](adr/0005-playwright-todo-locators.md)).
6. **No secrets in the app.** Credentials come from environment
   variables only ([ADR-0006](adr/0006-credentials-from-environment.md)).

## 6. Functional design

### 6.1 Test-case model

Every case has: `id`, `title`, `type` (functional, negative, boundary,
UI, API, security, performance, accessibility), `priority`,
`preconditions`, `steps[]`, `test_data`, `expected_result`, `tags[]`.
The same schema is produced by the offline engine and the LLM, so the
API, UI and exports never care which engine ran.

### 6.2 Generation

- **Domain rules** recognise login, payment, checkout, cart, search,
  upload, email, registration, password and OTP, and inject specific
  high-value cases (declined card, duplicate charge, account lockout…).
- **Generic cases** are derived per acceptance criterion (positive,
  negative, boundary) plus cross-cutting UI/API/security/performance/
  accessibility cases.
- Selection guarantees every chosen test type appears at least once
  before filling remaining slots, then de-duplicates by title.
- **Risks & gaps** analysis flags vague wording, missing criteria,
  undescribed error handling, permissions and limits.

### 6.3 Agent and skills

The agent plans a skill pipeline from the goal (or an explicit list),
executes skills in order, triggers test generation before skills that
need cases (coverage, Playwright), and returns plan + trace + skill
results + recommendations. See [AGENT.md](AGENT.md) for the catalogue.

### 6.4 Integrations

Import clients normalise Jira issues and Azure DevOps work items into
`{feature, requirement, acceptance_criteria}` — exactly the agent's
input. Slack is outbound-only notification. Figma is read-only file
structure. See [INTEGRATIONS.md](INTEGRATIONS.md).

## 7. API design

REST, JSON, versioned by the app version; interactive docs at `/docs`.

| Endpoint | Purpose |
|---|---|
| `GET /api/health` | Status, active engine, test types, hardening booleans (public) |
| `GET /api/metrics`, `GET /api/audit` | Request counters; recent mutating actions (toggled) |
| `POST /api/generate` | Generate test cases |
| `GET /api/agent/skills` | Skill catalogue |
| `POST /api/agent/run` | Run the agent (goal-planned or explicit skills) |
| `GET /api/features`, `POST /api/features/{name}` | Feature toggles |
| `GET /api/integrations` | Toggle + configured status (no secrets) |
| `POST /api/integrations/{jira,azure-devops,slack,figma}/…` | Integration actions |
| `POST /api/export` | CSV / Markdown / JSON reporting export |
| `GET/POST /api/runs/{run_id}/editable-csv` | Export or re-import titles in a saved run ([ADR-0022](adr/0022-editable-run-csv.md)) |

Error conventions: `401` missing/invalid API key (auth on), `403`
integration disabled or toggles locked in production mode, `429` rate
limited (with `Retry-After`), `503` enabled but not configured
(missing env vars named), `422` validation, `404` unknown feature.
Validation is declarative (Pydantic) at the boundary.

## 8. UX design

- **App shell, one view per task** (ADR-0017): sidebar navigation —
  Generate, QA Agent, OpenAPI, Analytics, History, Profile, Settings — with a
  top bar carrying engine/provider status. No monolithic page.
- Generate view: stat cards, requirement form (left) and results
  (right) with coverage bars, filter toolbar and case cards; stacks
  on mobile, sidebar collapses. Dark mode follows the OS/theme.
- Sample data one click away so first run succeeds in seconds;
  empty states carry a CTA, busy state shows progress.
- Agent trace, coverage and risks are first-class views/sections —
  transparency is the product.
- Feature toggles and API key live in Settings with on/off and
  configured state, discoverable without reading docs.
- Feature toggles in Settings are logically grouped — **Core**,
  **LLM providers**, **Integrations**, **Quality skills**,
  **Platform & security** — each with a heading, one-line description,
  and per-toggle description + `FEATURE_*` env var. Group metadata
  lives in `app/features.py` (`FEATURE_GROUPS`, `Feature.group`) and
  is exposed additively via `GET /api/features` (`groups`, per-feature
  `group`); both frontends render from it.
- Design tokens only (Astryx theme; CSS variables in the vanilla
  fallback), typography hierarchy, 8pt spacing, semantic badges.
- Accessibility: labelled controls, focus states, `data-testid`
  hooks for Playwright, axe WCAG 2.1 AA spec green.
  Screenshots: `docs/screenshots/`.

## 9. Quality strategy

| Layer | Tool | What it proves |
|---|---|---|
| Unit | pytest | Generator rules, skill logic, boundary extraction, toggle resolution |
| API | pytest + TestClient | Endpoints, validation, toggle guard rails (403/503), exports |
| Integration clients | pytest + httpx MockTransport | Request shape and response normalisation without network |
| E2E | Playwright | Home page, generation flow, agent trace, toggles panel |
| CI | GitHub Actions | Python suite always; Playwright and Slack jobs toggled |

## 10. Security and privacy

- Credentials only from environment variables; status endpoints report
  *whether* something is configured, never values.
- Integration writes are minimal (Slack message) and toggle-gated;
  imports are read-only.
- Authentication is opt-in API-key auth (`FEATURE_AUTH`, off by
  default for the zero-config local demo; `X-API-Key` vs
  `QA_AGENT_API_KEY`, constant-time, fail-closed `503` if the key is
  unset). Health and the static shell stay public; `/docs` is
  protected when auth is on. It is a single shared key, not user
  accounts/OAuth — serve over TLS when exposed (ADR-0016).
- Deployed mode (`QA_AGENT_ENV=production`) locks runtime toggle
  overrides: toggles are environment-only there.
- Per-IP rate limiting (`FEATURE_RATE_LIMIT`), a bounded SQLite audit
  log of mutating actions with no bodies/secrets
  (`FEATURE_AUDIT_LOG`), request metrics (`FEATURE_METRICS`) and
  security headers (`FEATURE_SECURITY_HEADERS`) complete the
  hardening set; rate limit/metrics are in-memory single-instance.
- Generated content is escaped in the UI; LLM output is parsed as JSON
  against a fixed schema, never executed.

## 11. Roadmap

1. ~~Saved projects/history and edit/approve flow~~ — done (SQLite,
   ADR-0011); API-key auth + hardening done (ADR-0016);
   PostgreSQL + user accounts/OAuth when multi-user.
2. Duplicate detection against an existing suite.
3. TestRail/Zephyr/Xray push; Cypress generation alongside Playwright.
4. Requirement-change impact analysis.
5. Exploratory browser agent and self-healing locator suggestions.
6. LLM evaluation mode (hallucination/faithfulness/bias cases).


## Multi-source inputs & execution tracking (ADR-0018, v1.5.0)

Generate view source panel (Manual/Jira/Azure DevOps/Figma) fetches,
previews and attaches sources; `app/sources.py` merges labelled context
blocks and derives per-case traceability. Cases carry execution fields
(actual result, status, bug id, executed by/at) persisted in SQLite,
shown with summary stats/filter in both UIs, and included in CSV/
Markdown/JSON exports and test-management push. Phase 2: create-bug,
CSV re-import, linked items/attachments, Figma thumbnails, re-sync.

## Multi-select sources, action row & user profile (ADR-0019, v1.6.0)

The Generate source panel is now multi-select: Jira, Azure DevOps and
Figma cards can be ticked simultaneously (selected styling, attached
count badge, removable chips), each with its own input/fetch/preview,
alongside the always-included manual requirement. Per case, Approve,
Reject and Save execution sit in one action row. A Profile view
(name, role, designation, timezone, optional email, avatar initials)
persists a single-user profile in SQLite (`GET/PUT /api/profile`,
`FEATURE_PROFILE` in Core); the profile name defaults reviewer and
executed-by, and timestamps render in the profile timezone. The top
bar shows avatar initials + name.

## Toggle wiring & persistence (ADR-0020, v1.7.0)

UI visibility is wired to feature toggles in both frontends: Jira/
Azure DevOps/Figma source cards, OpenAPI/Analytics/History/Profile
views and TestRail/Zephyr/Xray push buttons render only when their
toggle is on (with an "enable in Settings" hint when no source
integration is on, and fallback to Generate if the current view is
disabled). Settings always lists all toggles. Toggle changes are
persisted in the SQLite `settings` table and survive restart;
resolution is persisted override → `FEATURE_*` env → default, with
`source` reported per feature. Production
(`QA_AGENT_ENV=production`) remains env-only: persisted overrides
are ignored there and toggling/resetting returns 403.
`DELETE /api/features/overrides` resets to env/default. Toggling
updates the UI live without reload.

## Drafts, editing, enhance & integration settings (ADR-0021, v1.8.0)

- Unsaved-changes guard: navigating with unsaved generated/edited
  cases prompts Save as draft / Discard / Stay; Save draft persists
  via `POST /api/drafts` (localStorage fallback when persistence is
  off); dirty badge + `beforeunload` warning.
- Every case is editable inline (PATCH when saved, local otherwise);
  **Enhance** adds information and derives/enriches cases, **Generate
  more** appends deduped cases, **Add case manually** opens a blank
  case (`POST /api/cases/enhance`, honest engine labelling).
- Profile is always last in navigation, with a distinct person icon;
  all nav icons are distinct.
- Settings → Integrations edits connection fields for Jira, Azure
  DevOps, Slack, Figma, TestRail, Zephyr, Xray and LLM providers.
  Secrets are write-only (never returned), persisted in SQLite,
  resolution saved → env → default, production mode locks editing,
  and each integration has a Test connection ping.
