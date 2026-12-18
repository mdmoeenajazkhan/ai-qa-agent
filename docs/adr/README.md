# Architecture Decision Records

Short records of significant decisions: context, decision, consequences.
New decisions get the next number; superseded ADRs are marked, not deleted.

| ADR | Decision | Status |
|---|---|---|
| [0001](0001-offline-first-engine.md) | Offline-first generation engine with optional LLM and fallback | Accepted |
| [0002](0002-agent-and-skill-registry.md) | Transparent agent orchestrator with a skill registry, no agent framework | Accepted |
| [0003](0003-feature-toggles.md) | Every integration behind a feature toggle, external ones off by default | Accepted |
| [0004](0004-vanilla-js-frontend.md) | Vanilla JS frontend with no build step | Superseded by ADR-0008 (kept as fallback) |
| [0005](0005-playwright-todo-locators.md) | Generated Playwright specs use TODO locators and require human review | Accepted |
| [0006](0006-credentials-from-environment.md) | Credentials from environment only; local-first, no auth yet | Accepted (auth part superseded by ADR-0016)
| [0007](0007-multi-provider-llm.md) | Multi-provider LLM layer (OpenAI, Claude, Foundry, Bedrock) | Accepted |
| [0008](0008-astryx-frontend.md) | Astryx design system frontend (React), vanilla fallback kept | Accepted |
| [0009](0009-testing-standards-and-review-skills.md) | Testing standards enforced by review skills | Accepted |
| [0010](0010-linting-and-sast.md) | Linting and SAST (ESLint, Ruff, Bandit, CodeQL) | Accepted |
| [0011](0011-sqlite-persistence.md) | SQLite persistence with edit/approve workflow | Accepted |
| [0012](0012-openapi-input.md) | OpenAPI 3.x input for API contract test generation (JSON only) | Accepted |
| [0013](0013-flaky-test-analytics.md) | Flaky-test analytics from Playwright JSON reports | Accepted |
| [0014](0014-test-management-export.md) | Test-management export and duplicate detection | Accepted |
| [0015](0015-accessibility-visual-k6-skills.md) | Accessibility, visual regression and k6 performance skills | Accepted |
| [0016](0016-production-hardening.md) | Production hardening: API-key auth, rate limiting, env-only toggles in deployed mode, audit log, metrics, security headers | Accepted |
| [0017](0017-product-ui-redesign.md) | Product UI redesign: app shell, sidebar views, design tokens | Accepted |
| [0018](0018-multi-source-inputs-execution.md) | Multi-source inputs (Jira/Azure/Figma) and execution tracking | Accepted |
| [0019](0019-multi-select-sources-profile.md) | Multi-select sources, single case action row, user profile | Accepted |
| [0020](0020-toggle-wiring-persistence.md) | Feature toggles wired to UI visibility and persisted | Accepted |
| [0021](0021-drafts-editing-enhance-integration-settings.md) | Unsaved-changes guard, case editing, enhance/append, integration settings UI | Accepted |
| [0022](0022-analytics-retention.md) | Limit Playwright analytics history per project | Proposed |

## Template

```markdown
# ADR-NNNN: Title

- Status: Proposed | Accepted | Superseded by ADR-XXXX
- Date: YYYY-MM-DD

## Context
What forces are at play?

## Decision
What did we decide?

## Consequences
What becomes easier or harder? What do we accept?
```
