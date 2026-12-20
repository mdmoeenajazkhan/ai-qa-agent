"use strict";

const $ = (id) => document.getElementById(id);
const ALL_TYPES = ["functional", "negative", "boundary", "ui", "api", "security", "performance", "accessibility"];
let current = { feature: "", test_cases: [] };
let attachedSources = [];
// Dirty tracking: a set of reasons, not one boolean (mirrors the React
// UI). Fresh generation is an unsaved draft until Save draft, even
// though the run auto-saves when persistence is on. A PATCH that saves
// one change clears only that reason; history-load / Save draft clear
// all; Discard clears the cases.
let dirtyReasons = [];
let pendingView = null;
let editingId = null;
let csvTarget = null;
let csvInFlight = false;
function csvReady() { return Boolean(current.run_id && !isDirty() && editingId === null); }
function setCsvStatus(message) { $("editableCsvStatus").textContent = message; }
function download(filename, content, type) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([content], {type}));
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
}

let featuresLocked = false;
let integrationSettingsData = null;
let integrationDrafts = {};
let integrationResults = {};

function markDirty(reason) {
  if (!dirtyReasons.includes(reason)) dirtyReasons.push(reason);
  updateDirtyUI();
}
function clearDirty(reason) {
  dirtyReasons = reason
    ? dirtyReasons.filter((item) => item !== reason) : [];
  updateDirtyUI();
}
function isDirty() { return dirtyReasons.length > 0; }
function updateDirtyUI() {
  for (const id of ["exportEditableCsv", "importEditableCsv"]) {
    $(id).hidden = !current.run_id;
    $(id).disabled = !csvReady() || csvInFlight;
  }
  $("dirtyBadge").hidden = !isDirty();
  $("saveDraftBtn").hidden = !current.test_cases.length;
  $("saveDraftBtn").disabled = !isDirty();
  $("enhanceBtn").disabled = !current.test_cases.length;
  $("appendBtn").disabled = !current.test_cases.length;
}
function coverageFor(cases) {
  const byType = {}; const byPriority = {};
  cases.forEach((tc) => {
    byType[tc.type] = (byType[tc.type] || 0) + 1;
    byPriority[tc.priority] = (byPriority[tc.priority] || 0) + 1;
  });
  return {total: cases.length, by_type: byType, by_priority: byPriority};
}
function rememberCurrent() {
  localStorage.setItem("lastGeneration", JSON.stringify(current));
}
let sourcePreviews = {};
let profile = null;
const TIMEZONES = ["UTC", "Asia/Kolkata", "Asia/Dubai", "Asia/Singapore",
  "Asia/Tokyo", "Australia/Sydney", "Europe/London", "Europe/Berlin",
  "Africa/Cairo", "America/New_York", "America/Chicago",
  "America/Denver", "America/Los_Angeles", "America/Sao_Paulo",
  "Pacific/Auckland"];

function browserTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch { return "UTC"; }
}

function formatInTimezone(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone: profile?.timezone || "UTC", dateStyle: "medium",
      timeStyle: "short",
    }).format(date);
  } catch { return iso; }
}
// Built-in defaults (mirror app/features.py); replaced on load.
let featureStates = {jira: false, azure_devops: false, figma: false,
  slack: false, testrail: false, zephyr: false, xray: false,
  openapi: true, analytics: true, persistence: true, profile: true};
// View -> toggle that must be on for the view to exist (ADR-0020).
const VIEW_FEATURES = {openapi: "openapi", analytics: "analytics",
  history: "persistence", profile: "profile"};

function showView(name) {
  document.querySelectorAll("[data-nav]").forEach((item) =>
    item.classList.toggle("active", item.dataset.nav === name));
  document.querySelectorAll("[data-view]").forEach((view) => {
    view.hidden = view.dataset.view !== name;
  });
  if (name === "settings") loadIntegrationSettings();
}

// Nav guard: leaving with unsaved changes asks first.
function requestView(name) {
  const active = document.querySelector("[data-view]:not([hidden])");
  if (active && active.dataset.view === name) return;
  if (isDirty()) {
    pendingView = name;
    $("unsavedOverlay").hidden = false;
    $("unsavedSave").focus();
    return;
  }
  showView(name);
}

// UI visibility is wired to toggles: disabled integrations/views are
// not rendered at all (Settings always lists every toggle).
function applyFeatureVisibility() {
  document.querySelectorAll("[data-nav]").forEach((button) => {
    const feature = VIEW_FEATURES[button.dataset.nav];
    button.hidden = Boolean(feature && !featureStates[feature]);
  });
  const currentView = document.querySelector("[data-view]:not([hidden])");
  if (currentView && VIEW_FEATURES[currentView.dataset.view]
      && !featureStates[VIEW_FEATURES[currentView.dataset.view]]) {
    showView("generate");
  }
  let visibleSources = 0;
  ["jira", "azure_devops", "figma"].forEach((type) => {
    const card = document.querySelector(
      `[data-testid="source-card-${type}"]`);
    card.hidden = !featureStates[type];
    if (featureStates[type]) visibleSources += 1;
  });
  $("sourceNoneHint").hidden = visibleSources > 0;
  document.querySelectorAll("[data-push]").forEach((button) => {
    button.hidden = !featureStates[button.dataset.push];
  });
  renderSourceState();
}
let configuredStates = {};
const EXECUTION_LABELS = {not_run: "Not Run", pass: "Pass", fail: "Fail",
  blocked: "Blocked", skipped: "Skipped"};

const SAMPLE = {
  feature: "Checkout payment",
  requirement:
    "As a customer, I want to pay for my cart by card at checkout so that my order is confirmed. " +
    "The total must include taxes and delivery. Payment errors must be shown clearly.",
  criteria: [
    "Valid card payment confirms the order and issues a receipt",
    "Declined card shows an error and does not create an order",
    "Checkout total includes taxes and delivery correctly",
    "Submitting payment twice does not charge the customer twice",
  ].join("\n"),
};

// API key (FEATURE_AUTH): sessionStorage only, sent as X-API-Key.
function apiFetch(url, options = {}) {
  const apiKey = sessionStorage.getItem("qaAgentApiKey") || "";
  const headers = {...(options.headers || {}),
    ...(apiKey ? {"X-API-Key": apiKey} : {})};
  return fetch(url, {...options, headers});
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

function buildTypeChips() {
  $("testTypes").innerHTML = ALL_TYPES.map((type) => `
    <label><input type="checkbox" value="${type}" checked /> ${type}</label>`).join("");
  $("typeFilter").innerHTML =
    '<option value="">All types</option>' +
    ALL_TYPES.map((type) => `<option value="${type}">${type}</option>`).join("");
}

async function checkHealth() {
  try {
    const data = await (await apiFetch("/api/health")).json();
    $("engineBadge").textContent = data.llm_configured
      ? `Engine: LLM (${data.llm_provider})`
      : "Engine: offline demo (configure an LLM provider)";
  } catch {
    $("engineBadge").textContent = "Engine: unavailable";
  }
}

function selectedTypes() {
  return [...document.querySelectorAll("#testTypes input:checked")].map((el) => el.value);
}

async function generate() {
  const payload = {
    feature: $("feature").value.trim(),
    requirement: $("requirement").value.trim(),
    acceptance_criteria: $("criteria").value.trim(),
    test_types: selectedTypes(),
    max_cases: Number($("maxCases").value),
    engine: "auto",
    sources: attachedSources,
  };
  if (!payload.feature
      || (payload.requirement.length < 10 && !attachedSources.length)) {
    $("status").textContent = "Add a feature name and a requirement, or attach a source.";
    return;
  }
  if (!payload.test_types.length) {
    $("status").textContent = "Select at least one test type.";
    return;
  }
  $("generateBtn").disabled = true;
  $("status").textContent = "Generating…";
  try {
    const response = await apiFetch("/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error(`Request failed (${response.status})`);
    current = await response.json();
    rememberCurrent();
    markDirty("unsaved-draft");
    loadHistory();
    render();
    $("status").textContent =
      `Generated ${current.test_cases.length} test cases with the ${current.engine} engine.` +
      (current.warning ? ` ${current.warning}` : "");
  } catch (error) {
    $("status").textContent = `Could not generate test cases: ${error.message}`;
  } finally {
    $("generateBtn").disabled = false;
  }
}

function renderExecutionSummary() {
  const counts = {pass: 0, fail: 0, blocked: 0, skipped: 0, not_run: 0};
  current.test_cases.forEach((tc) => {
    counts[tc.execution_status || "not_run"] += 1;
  });
  const executed = counts.pass + counts.fail + counts.blocked;
  const rate = executed ? Math.round((counts.pass / executed) * 100) : null;
  $("executionSummary").textContent = current.test_cases.length
    ? `Execution: ${counts.pass} pass · ${counts.fail} fail · `
      + `${counts.blocked} blocked · ${counts.not_run} not run`
      + (rate !== null ? ` · pass rate ${rate}%` : "")
    : "";
}

function renderSummary() {
  renderExecutionSummary();
  if (!current.test_cases.length) {
    $("summary").textContent =
      "Generate test cases to see coverage, risks and gaps here.";
    return;
  }
  if (!current.coverage) current.coverage = coverageFor(current.test_cases);
  const byType = Object.entries(current.coverage.by_type)
    .map(([type, count]) => `${type}: ${count}`).join(" · ");
  const byPriority = Object.entries(current.coverage.by_priority)
    .map(([priority, count]) => `${priority}: ${count}`).join(" · ");
  const gaps = (current.risks_and_gaps || [])
    .map((gap) => `<li>${escapeHtml(gap)}</li>`).join("");
  $("summary").innerHTML = `
    <strong>${current.coverage.total} test cases</strong> for ${escapeHtml(current.feature)}<br />
    By type: ${escapeHtml(byType)}<br />By priority: ${escapeHtml(byPriority)}
    ${gaps ? `<br /><strong>Risks &amp; gaps to clarify:</strong><ul>${gaps}</ul>` : ""}`;
}

function visibleCases() {
  const query = $("search").value.trim().toLowerCase();
  const type = $("typeFilter").value;
  const priority = $("priorityFilter").value;
  const execution = $("executionFilter").value;
  return current.test_cases.filter((tc) =>
    (!type || tc.type === type) &&
    (!priority || tc.priority === priority) &&
    (!execution || (tc.execution_status || "not_run") === execution) &&
    (!query || JSON.stringify(tc).toLowerCase().includes(query)));
}

function render() {
  renderSummary();
  const cases = visibleCases();
  $("results").innerHTML = cases.length ? cases.map((tc) => `
    <article class="card">
      <button class="remove" data-remove="${escapeHtml(tc.id)}" type="button">Remove</button>
      <h3>${escapeHtml(tc.id)} — ${escapeHtml(tc.title)}</h3>
      <div class="meta">
        <span class="tag">${escapeHtml(tc.type)}</span>
        <span class="tag priority-${escapeHtml(tc.priority)}">${escapeHtml(tc.priority)} priority</span>
        ${(tc.tags || []).map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`).join("")}
        ${tc.status ? `<span class="tag status-${escapeHtml(tc.status)}">${escapeHtml(tc.status)}${tc.reviewer ? ` by ${escapeHtml(tc.reviewer)}` : ""}</span>` : ""}
        <span class="tag">v${tc.version || 1}</span>
        ${tc.origin ? `<span class="tag">${escapeHtml(tc.origin)}</span>` : ""}
        ${(tc.sources || []).map((source) => `<span class="tag">${escapeHtml(source)}</span>`).join("")}
        <span class="tag">${escapeHtml(EXECUTION_LABELS[tc.execution_status || "not_run"])}</span>
      </div>
      ${editingId === tc.id ? `
      <div class="edit-form" data-testid="edit-form-${escapeHtml(tc.id)}" data-edit-form="${escapeHtml(tc.id)}">
        <label data-testid="edit-title-${escapeHtml(tc.id)}">Title
          <input type="text" data-edit-field="title" value="${escapeHtml(tc.title || "")}" />
        </label>
        <div class="edit-grid">
          <label data-testid="edit-type-${escapeHtml(tc.id)}">Type
            <select data-edit-field="type">
              ${ALL_TYPES.map((type) => `<option value="${type}"${tc.type === type ? " selected" : ""}>${type}</option>`).join("")}
            </select>
          </label>
          <label data-testid="edit-priority-${escapeHtml(tc.id)}">Priority
            <select data-edit-field="priority">
              ${["High", "Medium", "Low"].map((priority) => `<option${tc.priority === priority ? " selected" : ""}>${priority}</option>`).join("")}
            </select>
          </label>
        </div>
        <label data-testid="edit-preconditions-${escapeHtml(tc.id)}">Preconditions
          <input type="text" data-edit-field="preconditions" value="${escapeHtml(tc.preconditions || "")}" />
        </label>
        <label data-testid="edit-steps-${escapeHtml(tc.id)}">Steps (one per line)
          <textarea data-edit-field="steps" rows="4">${escapeHtml((tc.steps || []).join("\n"))}</textarea>
        </label>
        <label data-testid="edit-test-data-${escapeHtml(tc.id)}">Test data
          <input type="text" data-edit-field="test_data" value="${escapeHtml(tc.test_data || "")}" />
        </label>
        <label data-testid="edit-expected-${escapeHtml(tc.id)}">Expected result
          <textarea data-edit-field="expected_result" rows="3">${escapeHtml(tc.expected_result || "")}</textarea>
        </label>
        <label data-testid="edit-tags-${escapeHtml(tc.id)}">Tags (comma separated)
          <input type="text" data-edit-field="tags" value="${escapeHtml((tc.tags || []).join(", "))}" />
        </label>
        <p class="error" role="alert" data-edit-error hidden></p>
        <div class="actions">
          <button class="primary" data-testid="edit-save-${escapeHtml(tc.id)}" data-edit-save="${escapeHtml(tc.id)}" type="button">Save case</button>
          <button data-testid="edit-cancel-${escapeHtml(tc.id)}" data-edit-cancel type="button">Cancel</button>
        </div>
      </div>` : `
      <p><strong>Preconditions:</strong> ${escapeHtml(tc.preconditions)}</p>
      <p><strong>Steps:</strong></p>
      <ol>${(tc.steps || []).map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ol>
      <p><strong>Test data:</strong> ${escapeHtml(tc.test_data)}</p>
      <p><strong>Expected result:</strong> ${escapeHtml(tc.expected_result)}</p>`}
      <fieldset data-testid="execution-${escapeHtml(tc.id)}">
        <legend>Execution</legend>
        <label>Actual result
          <input type="text" data-testid="actual-result-${escapeHtml(tc.id)}"
            data-exec-field="actual_result" data-case="${tc.db_id || tc.id}"
            value="${escapeHtml(tc.actual_result || "")}"
            placeholder="What actually happened?" />
        </label>
        <label>Status
          <select data-testid="execution-status-${escapeHtml(tc.id)}"
            data-exec-field="execution_status" data-case="${tc.db_id || tc.id}">
            ${Object.entries(EXECUTION_LABELS).map(([value, label]) =>
              `<option value="${value}"${(tc.execution_status || "not_run") === value ? " selected" : ""}>${label}</option>`).join("")}
          </select>
        </label>
        <label>Bug ID
          <input type="text" data-testid="bug-id-${escapeHtml(tc.id)}"
            data-exec-field="bug_id" data-case="${tc.db_id || tc.id}"
            value="${escapeHtml(tc.bug_id || "")}"
            placeholder="e.g. PROJ-999 or 12345" />
        </label>
        <div class="case-actions" data-testid="case-actions-${escapeHtml(tc.id)}">
          <button data-testid="edit-case-${escapeHtml(tc.id)}" data-edit-case="${escapeHtml(tc.id)}" type="button">Edit</button>
          ${current.run_id && tc.db_id ? `
          <button class="primary" data-review="approved" data-case="${tc.db_id}" type="button">Approve</button>
          <button data-review="rejected" data-case="${tc.db_id}" type="button">Reject</button>` : ""}
          <button data-save-execution="${tc.db_id || tc.id}" type="button">Save execution</button>
          ${tc.bug_id && tc.bug_url
            ? `<a href="${escapeHtml(tc.bug_url)}" target="_blank" rel="noreferrer">${escapeHtml(tc.bug_id)}</a>`
            : tc.bug_id ? `<span>Bug: ${escapeHtml(tc.bug_id)}</span>` : ""}
          ${tc.executed_by ? `<span class="hint">Executed by ${escapeHtml(tc.executed_by)}${tc.executed_at ? ` · ${escapeHtml(formatInTimezone(tc.executed_at))}` : ""}</span>` : ""}
        </div>
      </fieldset>
    </article>`).join("")
    : current.test_cases.length
      ? "<p>No test cases match the current filters.</p>"
      : "<p>No test cases yet.</p>";

  document.querySelectorAll("[data-save-execution]").forEach((button) => {
    button.addEventListener("click", () => saveExecution(button.dataset.saveExecution));
  });
  document.querySelectorAll("[data-review]").forEach((button) => {
    button.addEventListener("click", () => reviewCase(button.dataset.case, button.dataset.review));
  });
  document.querySelectorAll("[data-remove]").forEach((button) => {
    button.addEventListener("click", () => {
      current.test_cases = current.test_cases.filter((tc) => tc.id !== button.dataset.remove);
      current.coverage = coverageFor(current.test_cases);
      rememberCurrent();
      markDirty("unsaved-draft");
      render();
    });
  });
  document.querySelectorAll("[data-edit-case]").forEach((button) => {
    button.addEventListener("click", () => {
      editingId = button.dataset.editCase;
      render();
    });
  });
  document.querySelectorAll("[data-edit-save]").forEach((button) => {
    button.addEventListener("click", () => saveEdit(button.dataset.editSave));
  });
  document.querySelectorAll("[data-edit-cancel]").forEach((button) => {
    button.addEventListener("click", () => { editingId = null; render(); });
  });
  document.querySelectorAll("[data-exec-field]").forEach((input) => {
    input.addEventListener("input", () =>
      markDirty(`execution:${input.dataset.case}`));
    input.addEventListener("change", () =>
      markDirty(`execution:${input.dataset.case}`));
  });
  updateDirtyUI();
}

async function runAgent() {
  const payload = {
    feature: $("feature").value.trim(),
    requirement: $("requirement").value.trim(),
    acceptance_criteria: $("criteria").value.trim(),
    test_types: selectedTypes(),
    max_cases: Number($("maxCases").value),
    engine: "auto",
    sources: attachedSources,
    goal: "Generate reviewed test cases with coverage analysis, security and API checks, and Playwright automation",
  };
  if (!payload.feature
      || (payload.requirement.length < 10 && !attachedSources.length)) {
    $("status").textContent = "Add a feature name and a requirement, or attach a source.";
    return;
  }
  $("agentBtn").disabled = true;
  $("status").textContent = "QA agent is planning and running its skills…";
  try {
    const response = await apiFetch("/api/agent/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error(`Request failed (${response.status})`);
    const agent = await response.json();
    current = {
      feature: agent.feature, engine: agent.engine, test_cases: agent.test_cases,
      coverage: agent.coverage, risks_and_gaps: agent.risks_and_gaps,
      sources: agent.sources, execution_summary: agent.execution_summary,
      run_id: agent.run_id, project_id: agent.project_id,
    };
    loadHistory();
    rememberCurrent();
    markDirty("unsaved-draft");
    render();
    renderAgent(agent);
    $("status").textContent =
      `Agent finished ${agent.trace.length} steps and generated ${agent.test_cases.length} test cases.`;
  } catch (error) {
    $("status").textContent = `Agent run failed: ${error.message}`;
  } finally {
    $("agentBtn").disabled = false;
  }
}

function renderAgent(agent) {
  const panel = $("agentPanel");
  const playwright = (agent.skill_results || [])
    .find((result) => result.skill === "playwright_generation");
  const trace = agent.trace.map((step) => `
    <li><span class="skill-name">${escapeHtml(step.skill.replaceAll("_", " "))}</span>
      — ${escapeHtml(step.summary)} <em>(${step.duration_ms} ms)</em></li>`).join("");
  const recommendations = (agent.recommendations || [])
    .map((item) => `<li>${escapeHtml(item)}</li>`).join("");
  panel.innerHTML = `
    <h3>QA agent trace</h3>
    <p><strong>Plan:</strong> ${agent.plan.map((s) => escapeHtml(s.replaceAll("_", " "))).join(" → ")}</p>
    <ol>${trace}</ol>
    ${recommendations ? `<p><strong>Recommendations:</strong></p><ul>${recommendations}</ul>` : ""}
    ${playwright ? `<p><strong>Playwright spec:</strong> ${escapeHtml(playwright.artefacts.filename)}</p>
      <pre>${escapeHtml(playwright.artefacts.code)}</pre>
      <button id="downloadSpec" type="button">Download Playwright spec</button>` : ""}`;
  panel.hidden = false;
  const download = $("downloadSpec");
  if (download && playwright) {
    download.addEventListener("click", () => {
      const blob = new Blob([playwright.artefacts.code], { type: "text/typescript" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = playwright.artefacts.filename.split("/").pop();
      link.click();
      URL.revokeObjectURL(link.href);
    });
  }
}



async function generateFromOpenAPI() {
  const spec = $("openapiSpec").value.trim();
  if (!spec) {
    $("status").textContent = "Paste an OpenAPI 3.x JSON spec first.";
    return;
  }
  $("openapiBtn").disabled = true;
  $("status").textContent = "Generating API tests from OpenAPI spec…";
  try {
    const response = await apiFetch("/api/openapi/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec, max_cases: 100 }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || `Request failed (${response.status})`);
    current = data;
    rememberCurrent();
    markDirty("unsaved-draft");
    loadHistory();
    render();
    const panel = $("agentPanel");
    panel.innerHTML = `
      <h3>Playwright API suite</h3>
      <p><strong>${escapeHtml(data.operations.length)} operation(s)</strong> ·
        ${escapeHtml(data.playwright.filename)}</p>
      <pre>${escapeHtml(data.playwright.code)}</pre>
      <p class="hint">${escapeHtml(data.playwright.run_instructions)}</p>
      <button id="downloadApiSpec" type="button">Download Playwright API spec</button>`;
    panel.hidden = false;
    $("downloadApiSpec").addEventListener("click", () => {
      const blob = new Blob([data.playwright.code], { type: "text/typescript" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = data.playwright.filename.split("/").pop();
      link.click();
      URL.revokeObjectURL(link.href);
    });
    $("status").textContent =
      `Generated ${data.test_cases.length} API test cases for ${data.operations.length} operation(s).`;
  } catch (error) {
    $("status").textContent = `OpenAPI generation failed: ${error.message}`;
  } finally {
    $("openapiBtn").disabled = false;
  }
}

async function reviewCase(caseId, status) {
  const reviewer = $("reviewer").value.trim();
  try {
    const response = await apiFetch(`/api/cases/${caseId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status, reviewer }),
    });
    if (!response.ok) throw new Error(`Request failed (${response.status})`);
    const updated = await response.json();
    current.test_cases = current.test_cases.map((tc) =>
      tc.db_id === updated.db_id ? { ...tc, ...updated } : tc);
    localStorage.setItem("lastGeneration", JSON.stringify(current));
    render();
    $("status").textContent = `Case ${updated.id} ${status}${reviewer ? ` by ${reviewer}` : ""} (v${updated.version}).`;
  } catch (error) {
    $("status").textContent = `Review failed: ${error.message}`;
  }
}

async function loadAnalytics() {
  try {
    const [summaryResponse, flakyResponse] = await Promise.all([
      apiFetch("/api/analytics/summary"), apiFetch("/api/analytics/flaky?limit=10"),
    ]);
    if (!summaryResponse.ok) throw new Error("analytics off");
    const summary = await summaryResponse.json();
    const flaky = await flakyResponse.json();
    const rows = flaky.tests.map((item) => `
      <tr><td>${escapeHtml(item.title)}</td><td>${item.flakiness_score}/100</td>
      <td>${item.flaky}/${item.runs}</td>
      <td>${item.quarantine_recommended ? "Quarantine" : "Monitor"}</td></tr>`).join("");
    $("analytics").innerHTML = summary.total_results ? `
      <p><strong>${summary.total_results} result(s)</strong> ·
        pass rate ${summary.pass_rate ?? "n/a"}% · ${summary.flaky} flaky ·
        ${summary.failed} failed · ${summary.quarantine_candidates} quarantine candidate(s)</p>
      ${rows ? `<table><thead><tr><th>Test</th><th>Score</th><th>Flaky/runs</th>
        <th>Action</th></tr></thead><tbody>${rows}</tbody></table>`
        : "<p>No flaky tests detected.</p>"}`
      : "No Playwright results ingested yet — paste a JSON report above.";
  } catch {
    $("analytics").textContent = "Analytics is off (FEATURE_ANALYTICS).";
  }
}

async function ingestAnalytics() {
  const raw = $("analyticsReport").value.trim();
  if (!raw) {
    $("status").textContent = "Paste a Playwright JSON report first.";
    return;
  }
  let report;
  try {
    report = JSON.parse(raw);
  } catch {
    $("status").textContent = "Analytics report is not valid JSON.";
    return;
  }
  $("analyticsBtn").disabled = true;
  try {
    const response = await apiFetch("/api/analytics/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ report, run_label: $("analyticsLabel").value.trim() }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || `Request failed (${response.status})`);
    $("status").textContent = `Ingested ${data.ingested} test result(s).`;
    await loadAnalytics();
  } catch (error) {
    $("status").textContent = `Analytics ingest failed: ${error.message}`;
  } finally {
    $("analyticsBtn").disabled = false;
  }
}

async function loadHistory() {
  try {
    const response = await apiFetch("/api/runs?limit=10");
    if (!response.ok) throw new Error("persistence off");
    const data = await response.json();
    $("history").innerHTML = data.runs.length ? data.runs.map((run) => `
      <button data-run="${run.id}" type="button">
        #${run.id} ${escapeHtml(run.feature)} · ${escapeHtml(run.kind)} ·
        ${run.case_count} cases · ${escapeHtml(formatInTimezone(run.created_at))}
      </button>`).join("")
      : "No saved runs yet — generate test cases to create one.";
    document.querySelectorAll("[data-run]").forEach((button) => {
      button.addEventListener("click", () => loadRun(button.dataset.run));
    });
  } catch {
    $("history").textContent = "Persistence is off (FEATURE_PERSISTENCE).";
  }
}

async function loadRun(runId) {
  try {
    const run = await (await apiFetch(`/api/runs/${runId}`)).json();
    current = {
      feature: run.feature, engine: run.engine, test_cases: run.test_cases,
      coverage: run.coverage, risks_and_gaps: run.risks_and_gaps,
      sources: run.sources || [], execution_summary: run.execution_summary,
      run_id: run.id, project_id: run.project_id,
    };
    if (current.sources?.length) {
      attachedSources = current.sources;
      renderSourceChips();
    }
    rememberCurrent();
    clearDirty();
    editingId = null;
    render();
    showView("generate");
    $("status").textContent = `Loaded saved run #${run.id} (${run.test_cases.length} cases).`;
  } catch (error) {
    $("status").textContent = `Could not load run: ${error.message}`;
  }
}

async function exportCases(format) {
  if (!current.test_cases.length) {
    $("status").textContent = "Generate test cases before exporting.";
    return;
  }
  const response = await apiFetch("/api/export", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ format, feature: current.feature, test_cases: current.test_cases }),
  });
  if (!response.ok) {
    $("status").textContent = "Export failed.";
    return;
  }
  const extension = format === "markdown" ? "md" : format;
  const blob = await response.blob();
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `${(current.feature || "test-cases").toLowerCase().replace(/[^a-z0-9]+/g, "-")}.${extension}`;
  link.click();
  URL.revokeObjectURL(link.href);
}

async function editableCsv(file, target) {
  if (!target || csvInFlight || current !== target || !csvReady()) return;
  if (file && file.size > 256000) {
    setCsvStatus('This CSV exceeds the 256 KB size limit.');
    return;
  }
  csvInFlight = true;
  updateDirtyUI();
  setCsvStatus(file ? 'Importing titles…' : 'Preparing editable CSV…');
  const url = `/api/runs/${target.run_id}/editable-csv`;
  let imported = false;
  try {
    const response = await apiFetch(url, file ? {
      method: 'POST', headers: {'Content-Type': 'text/csv'}, body: file,
    } : {});
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(typeof error.detail === 'string' ? error.detail : `Request failed (${response.status}).`);
    }
    if (!file) {
      download(`run-${target.run_id}-editable-titles.csv`, await response.text(), 'text/csv');
      setCsvStatus('Edit the Title column only, then import the CSV into this saved run.');
      return;
    }
    imported = true;
    const {rows} = await response.json();
    const count = rows.filter((row) => row.status === 'updated').length;
    const errors = rows.filter((row) => !['updated', 'unchanged'].includes(row.status));
    const summary = `Updated ${count} title(s).` + errors.map((row) => ` Line ${row.line}: ${row.status}.`).join('');
    if (count) {
      const saved = await apiFetch(`/api/runs/${target.run_id}`);
      if (!saved.ok) throw new Error('Could not refresh the saved run.');
      const run = await saved.json();
      if (current !== target || !csvReady()) {
        setCsvStatus(summary + ' Your current edits were kept. Reload the saved run when ready.');
        return;
      }
      current = {...target, test_cases: run.test_cases, execution_summary: run.execution_summary};
      rememberCurrent();
      render();
    }
    setCsvStatus(summary);
  } catch (error) {
    setCsvStatus(imported
      ? `Import was accepted; reload the saved run. ${error.message}`
      : `CSV request failed: ${error.message}`);
  } finally {
    csvInFlight = false;
    updateDirtyUI();
  }
}

async function pushCases(integration) {
  if (!current.test_cases.length) {
    $("status").textContent = "Generate test cases before pushing.";
    return;
  }
  const body = current.run_id
    ? { run_id: current.run_id }
    : { test_cases: current.test_cases };
  const response = await apiFetch(`/api/integrations/${integration}/push`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  $("status").textContent = response.ok
    ? `Pushed ${data.pushed} case(s) to ${integration}.`
    : `Push to ${integration} failed: ${data.detail || response.status}`;
}

async function checkDuplicates() {
  if (!current.test_cases.length) {
    $("status").textContent = "Generate test cases before checking duplicates.";
    return;
  }
  const response = await apiFetch("/api/cases/duplicates", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      test_cases: current.test_cases,
      project_id: current.project_id || null,
    }),
  });
  const data = await response.json().catch(() => ({}));
  $("status").textContent = response.ok
    ? `Duplicate check: ${data.duplicate_count} duplicate/near-duplicate pair(s) found.`
    : `Duplicate check failed: ${data.detail || response.status}`;
}

async function saveExecution(caseKey) {
  const tc = current.test_cases.find(
    (item) => String(item.db_id || item.id) === String(caseKey));
  if (!tc) return;
  const fields = {executed_by: $("reviewer").value.trim() || tc.executed_by || ""};
  document.querySelectorAll(`[data-exec-field][data-case="${caseKey}"]`)
    .forEach((input) => { fields[input.dataset.execField] = input.value; });
  try {
    let updated = {...tc, ...fields};
    if (tc.db_id) {
      const response = await apiFetch(`/api/cases/${tc.db_id}`, {
        method: "PATCH",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify(fields),
      });
      if (!response.ok) throw new Error(`Request failed (${response.status})`);
      updated = {...tc, ...(await response.json())};
    }
    current.test_cases = current.test_cases.map((item) =>
      (item.db_id || item.id) === (tc.db_id || tc.id)
        ? {...item, ...updated} : item);
    rememberCurrent();
    if (tc.db_id) clearDirty(`execution:${tc.db_id || tc.id}`);
    else markDirty("unsaved-draft");
    render();
    $("status").textContent =
      `Execution saved for ${tc.id}: ${fields.execution_status}.`;
  } catch (error) {
    $("status").textContent = `Execution save failed: ${error.message}`;
  }
}

function renderSourceChips() {
  $("sourceCount").textContent = `${attachedSources.length} attached`;
  document.querySelectorAll("[data-source-attached]").forEach((badge) => {
    badge.hidden = !attachedSources.some(
      (source) => source.type === badge.dataset.sourceAttached);
  });
  $("sourceChips").innerHTML = attachedSources.length
    ? `<strong>Attached sources (${attachedSources.length}) — all will be used:</strong> `
      + attachedSources.map((source, index) => `
    <button type="button" class="primary" data-testid="source-chip-${escapeHtml(source.type)}"
      data-remove-source="${index}">${escapeHtml(source.type)}:
      ${escapeHtml(source.id)} ×</button>`).join("")
    : "";
  document.querySelectorAll("[data-remove-source]").forEach((button) => {
    button.addEventListener("click", () => {
      attachedSources.splice(Number(button.dataset.removeSource), 1);
      renderSourceChips();
    });
  });
}

function renderSourceState() {
  let selected = 0;
  document.querySelectorAll("[data-source-enable]").forEach((checkbox) => {
    const type = checkbox.dataset.sourceEnable;
    document.querySelector(`[data-source-body="${type}"]`).hidden =
      !checkbox.checked;
    if (checkbox.checked) selected += 1;
    document.querySelector(`[data-source-state="${type}"]`).textContent =
      !configuredStates[type]
          ? "Enabled but not configured — add its credentials in "
            + "Settings → Integration settings (or environment "
            + "variables, see docs/INTEGRATIONS.md), then fetch."
          : "";
  });
  $("sourceSelectionNote").textContent = selected
    ? `${selected} source type(s) selected. Manual input below is always included.`
    : "No source types selected — manual requirement only. "
      + "Manual input below is always included.";
}

async function fetchSource(type) {
  const value = document.querySelector(
    `[data-source-input="${type}"]`).value.trim();
  const errorEl = document.querySelector(`[data-source-error="${type}"]`);
  const previewEl = document.querySelector(`[data-source-preview="${type}"]`);
  errorEl.textContent = "";
  previewEl.hidden = true;
  delete sourcePreviews[type];
  if (!value) {
    errorEl.textContent = "Enter an identifier to fetch first.";
    return;
  }
  const routes = {
    jira: ["/api/integrations/jira/import", {issue_key: value.toUpperCase()}],
    azure_devops: ["/api/integrations/azure-devops/import",
      {work_item_id: Number(value)}],
    figma: ["/api/integrations/figma/file", {file_key: value}],
  };
  if (type === "azure_devops" && !Number.isInteger(Number(value))) {
    errorEl.textContent = "Azure DevOps work item ID must be a number.";
    return;
  }
  try {
    const [url, body] = routes[type];
    const response = await apiFetch(url, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.detail || `Fetch failed (${response.status})`);
    }
    const preview = {
      type, id: String(data.id || value),
      title: data.title || data.feature || data.name || "",
      requirement: data.requirement || "",
      acceptance_criteria: data.acceptance_criteria || "",
      context: data.context || "", frames: data.frames || [],
      texts: data.texts || [], url: data.url || "",
    };
    sourcePreviews[type] = preview;
    previewEl.innerHTML = `
      <span data-testid="source-preview"></span>
      <h3>${escapeHtml(preview.title || preview.id)}</h3>
      <p class="hint">${escapeHtml(preview.type)} ·
        ${escapeHtml(preview.id)}${preview.url
          ? ` · ${escapeHtml(preview.url)}` : ""}</p>
      ${preview.requirement
        ? `<p>${escapeHtml(preview.requirement.slice(0, 600))}</p>` : ""}
      ${preview.acceptance_criteria
        ? `<p><strong>Acceptance criteria</strong><br />${escapeHtml(preview.acceptance_criteria)}</p>` : ""}
      ${preview.frames.length
        ? `<p class="hint">Frames: ${escapeHtml(preview.frames.join(", "))}</p>` : ""}
      ${preview.texts.length
        ? `<p class="hint">Design text: ${escapeHtml(preview.texts.slice(0, 20).join(" | "))}</p>` : ""}
      <div class="actions">
        <button type="button" data-source-use="${type}">Use as requirement</button>
        <button type="button" data-source-add="${type}">Add as context</button>
      </div>`;
    previewEl.hidden = false;
    previewEl.querySelector("[data-source-use]").addEventListener("click", () => {
      if (preview.title) $("feature").value = preview.title.slice(0, 120);
      $("requirement").value = preview.requirement || preview.context;
      if (preview.acceptance_criteria) {
        $("criteria").value = preview.acceptance_criteria;
      }
      $("status").textContent =
        `Loaded ${preview.type} ${preview.id} into the form.`;
    });
    previewEl.querySelector("[data-source-add]").addEventListener("click", () => {
      attachedSources = attachedSources.filter((item) =>
        !(item.type === preview.type && item.id === preview.id));
      attachedSources.push(preview);
      renderSourceChips();
      $("status").textContent =
        `Attached ${preview.type} ${preview.id} as context. `
        + "Attach more sources or generate.";
    });
  } catch (error) {
    errorEl.textContent = error.message;
  }
}

function renderProfile() {
  const name = $("profileNameInput").value.trim() || profile?.name || "";
  $("profileAvatar").textContent = profile?.initials && name === profile.name
    ? profile.initials
    : (name ? name.split(/\s+/).slice(0, 2).map((p) => p[0]).join("").toUpperCase() : "?");
  $("profileHeading").textContent = name || "Your profile";
  $("profileSubheading").textContent =
    [$("profileDesignation").value.trim(), $("profileRole").value]
      .filter(Boolean).join(" · ")
    + ($("profileTimezone").value ? ` · ${$("profileTimezone").value}` : "");
  $("profileChip").hidden = !profile?.name;
  if (profile?.name) {
    $("profileInitials").textContent = profile.initials || "?";
    $("profileName").textContent = profile.name;
  }
  $("profileSavedAt").textContent = profile?.updated_at
    ? `Last saved ${formatInTimezone(profile.updated_at)}` : "";
}

async function loadProfile() {
  const zones = [...new Set([browserTimezone(), ...TIMEZONES])];
  $("profileTimezone").innerHTML = zones.map(
    (tz) => `<option value="${escapeHtml(tz)}">${escapeHtml(tz)}</option>`).join("");
  $("profileTimezone").value = browserTimezone();
  try {
    const response = await apiFetch("/api/profile");
    if (!response.ok) throw new Error("profile off");
    profile = await response.json();
    $("profileOff").hidden = true;
    $("profileNameInput").value = profile.name || "";
    $("profileRole").value = profile.role || "QA Engineer";
    $("profileDesignation").value = profile.designation || "";
    if (profile.name && profile.timezone) {
      if (!zones.includes(profile.timezone)) {
        $("profileTimezone").insertAdjacentHTML("afterbegin",
          `<option value="${escapeHtml(profile.timezone)}">${escapeHtml(profile.timezone)}</option>`);
      }
      $("profileTimezone").value = profile.timezone;
    }
    $("profileEmail").value = profile.email || "";
    if (profile.name && !$("reviewer").value.trim()) {
      $("reviewer").value = profile.name;
    }
  } catch {
    profile = null;
    $("profileOff").hidden = false;
  }
  renderProfile();
}

async function saveProfile() {
  try {
    const response = await apiFetch("/api/profile", {
      method: "PUT",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        name: $("profileNameInput").value.trim(),
        role: $("profileRole").value,
        designation: $("profileDesignation").value.trim(),
        timezone: $("profileTimezone").value,
        email: $("profileEmail").value.trim(),
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = Array.isArray(data.detail)
        ? data.detail.map((item) => item.msg).join("; ") : data.detail;
      throw new Error(detail || `Request failed (${response.status})`);
    }
    profile = data;
    if (profile.name && !$("reviewer").value.trim()) {
      $("reviewer").value = profile.name;
    }
    renderProfile();
    render();
    $("status").textContent =
      `Profile saved for ${profile.name || "you"} (${profile.timezone}).`;
  } catch (error) {
    $("status").textContent = `Profile save failed: ${error.message}`;
  }
}

function loadSample() {
  $("feature").value = SAMPLE.feature;
  $("requirement").value = SAMPLE.requirement;
  $("criteria").value = SAMPLE.criteria;
  $("status").textContent = "Sample loaded — now generate.";
}

async function loadFeatures() {
  try {
    const [featuresData, integrationsData] = await Promise.all([
      (await apiFetch("/api/features")).json(),
      (await apiFetch("/api/integrations")).json(),
    ]);
    const configured = Object.fromEntries(
      integrationsData.integrations.map((item) => [item.name, item.configured]));
    configuredStates = configured;
    featureStates = Object.fromEntries(
      featuresData.features.map((item) => [item.name, item.enabled]));
    featuresLocked = featuresData.features.some((item) => item.locked);
    $("integrationLocked").hidden = !featuresLocked;
    applyFeatureVisibility();
    loadIntegrationSettings();
    const groups = featuresData.groups?.length
      ? featuresData.groups
      : [{ name: "all", title: "All features", description: "" }];
    $("features").innerHTML = groups.map((group) => {
      const items = featuresData.features.filter((feature) =>
        group.name === "all" || feature.group === group.name);
      if (!items.length) return "";
      return `<section class="feature-group"
          data-testid="feature-group-${escapeHtml(group.name)}">
        <h3>${escapeHtml(group.title)}</h3>
        ${group.description
          ? `<p class="hint">${escapeHtml(group.description)}</p>` : ""}
        ${items.map((feature) => `
        <label data-testid="feature-${escapeHtml(feature.name)}">
          <input type="checkbox" data-feature="${escapeHtml(feature.name)}"
            ${feature.enabled ? "checked" : ""} />
          <span class="feature-text">
            <span>${escapeHtml(feature.title)}
              <span class="state">${feature.enabled ? "on" : "off"}${
                feature.name in configured
                  ? (configured[feature.name]
                    ? " · configured" : " · not configured")
                  : ""}${feature.source
                  ? ` · ${{persisted: "saved", env: "env",
                    default: "default"}[feature.source]
                    || feature.source}` : ""}${
                  feature.locked ? " · locked" : ""}</span></span>
            <span class="hint">${escapeHtml(feature.description)}
              (<code>${escapeHtml(feature.env_var)}</code>)</span>
          </span>
        </label>`).join("")}
      </section>`;
    }).join("");
    document.querySelectorAll("[data-feature]").forEach((checkbox) => {
      checkbox.addEventListener("change", async () => {
        const name = checkbox.dataset.feature;
        const response = await apiFetch(`/api/features/${name}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: checkbox.checked }),
        });
        const data = await response.json().catch(() => ({}));
        $("status").textContent = response.ok
          ? `${name} ${checkbox.checked ? "enabled" : "disabled"} — `
            + "saved. The UI updates immediately and the change "
            + "survives restart."
          : `Toggle failed: ${data.detail || response.status}`;
        // Live update without reload (nav/cards/push buttons).
        await loadFeatures();
        loadHistory(); loadAnalytics();
        if (name === "profile" && checkbox.checked) loadProfile();
      });
    });
  } catch {
    $("features").textContent = "Feature toggles unavailable.";
  }
}

// --- Draft save / discard (dirty guard) ---
function casesWithExecutionInputs() {
  return current.test_cases.map((tc) => {
    const merged = {...tc};
    document.querySelectorAll(
      `[data-exec-field][data-case="${tc.db_id || tc.id}"]`)
      .forEach((input) => { merged[input.dataset.execField] = input.value; });
    return merged;
  });
}

async function saveDraft() {
  const cases = casesWithExecutionInputs();
  if (!cases.length) {
    $("status").textContent = "Nothing to save yet — generate test cases first.";
    return false;
  }
  const body = {
    feature: current.feature || $("feature").value.trim(),
    requirement: $("requirement").value.trim(),
    acceptance_criteria: $("criteria").value.trim(),
    test_cases: cases,
    sources: attachedSources.length ? attachedSources : (current.sources || []),
  };
  const saveLocally = (why) => {
    current = {...current, feature: body.feature, test_cases: cases,
      sources: body.sources, coverage: coverageFor(cases)};
    localStorage.setItem("ai-qa-draft", JSON.stringify(current));
    rememberCurrent();
    clearDirty();
    render();
    $("status").textContent = `Draft saved in this browser (${why}). `
      + "It will be restored on your next visit.";
    return true;
  };
  if (!featureStates.persistence) return saveLocally("persistence is off");
  try {
    const response = await apiFetch("/api/drafts", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify(body),
    });
    if ([403, 404].includes(response.status)) {
      return saveLocally(`server draft unavailable (${response.status})`);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.detail || `Request failed (${response.status})`);
    }
    localStorage.removeItem("ai-qa-draft");
    current = {...current, feature: body.feature,
      test_cases: data.test_cases || cases,
      coverage: coverageFor(data.test_cases || cases),
      run_id: data.run_id, project_id: data.project_id};
    rememberCurrent();
    clearDirty();
    loadHistory();
    render();
    $("status").textContent =
      `Draft saved${data.run_id ? ` as run #${data.run_id}` : ""} `
      + `(${(data.test_cases || cases).length} cases).`;
    return true;
  } catch (error) {
    $("status").textContent = `Could not save draft: ${error.message}`;
    return false;
  }
}

function discardDraft() {
  current = {feature: "", test_cases: []};
  editingId = null;
  $("agentPanel").hidden = true;
  $("agentPanel").innerHTML = "";
  $("enhanceNote").textContent = "";
  localStorage.removeItem("ai-qa-draft");
  localStorage.removeItem("lastGeneration");
  clearDirty();
  render();
  $("status").textContent = "Unsaved changes discarded.";
}

// --- Edit a case ---
async function saveEdit(caseId) {
  const tc = current.test_cases.find((item) => item.id === caseId);
  const form = document.querySelector(`[data-edit-form="${caseId}"]`);
  if (!tc || !form) return;
  const value = (field) =>
    form.querySelector(`[data-edit-field="${field}"]`).value;
  const errorEl = form.querySelector("[data-edit-error]");
  const fields = {
    title: value("title").trim(), type: value("type"),
    priority: value("priority"),
    preconditions: value("preconditions").trim(),
    steps: value("steps").split("\n").map((step) => step.trim())
      .filter(Boolean),
    test_data: value("test_data").trim(),
    expected_result: value("expected_result").trim(),
    tags: value("tags").split(",").map((tag) => tag.trim()).filter(Boolean),
  };
  if (!fields.title || !fields.expected_result) {
    errorEl.textContent = "Title and expected result are required.";
    errorEl.hidden = false;
    return;
  }
  try {
    let updated = {...tc, ...fields, version: (tc.version || 1) + 1};
    if (tc.db_id) {
      const response = await apiFetch(`/api/cases/${tc.db_id}`, {
        method: "PATCH",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify(fields),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.detail || `Request failed (${response.status})`);
      }
      updated = {...tc, ...data, ...fields,
        version: data.version || updated.version};
      clearDirty(`edit:${tc.id}`);
    } else {
      markDirty("unsaved-draft");
    }
    current.test_cases = current.test_cases.map((item) =>
      item.id === tc.id ? updated : item);
    current.coverage = coverageFor(current.test_cases);
    rememberCurrent();
    editingId = null;
    render();
    $("status").textContent = `Case ${tc.id} saved (v${updated.version}).`;
  } catch (error) {
    errorEl.textContent = `Save failed: ${error.message}`;
    errorEl.hidden = false;
  }
}

function addManualCase() {
  const used = new Set(current.test_cases.map((tc) => tc.id));
  let number = current.test_cases.length + 1;
  while (used.has(`TC-${String(number).padStart(3, "0")}`)) number += 1;
  const tc = {
    id: `TC-${String(number).padStart(3, "0")}`, title: "",
    type: "functional", priority: "Medium", preconditions: "", steps: [],
    test_data: "", expected_result: "", tags: [], status: "draft",
    version: 1, origin: "manual", execution_status: "not_run",
  };
  current.feature = current.feature || $("feature").value.trim();
  current.test_cases = [...current.test_cases, tc];
  current.coverage = coverageFor(current.test_cases);
  rememberCurrent();
  $("search").value = ""; $("typeFilter").value = "";
  $("priorityFilter").value = ""; $("executionFilter").value = "";
  markDirty("unsaved-draft");
  editingId = tc.id;
  render();
  document.querySelector(`[data-edit-form="${tc.id}"]`)
    ?.scrollIntoView({block: "center"});
  $("status").textContent = `Manual case ${tc.id} added — fill it in and save.`;
}

// --- Enhance / append ---
async function enhanceCases(mode) {
  if (!current.test_cases.length) {
    $("status").textContent = "Generate test cases before enhancing them.";
    return;
  }
  if (mode === "enhance" && !$("enhanceInfo").value.trim()) {
    $("status").textContent = "Add additional information first, then enhance.";
    $("enhanceNote").textContent =
      "Additional information is required to enhance.";
    return;
  }
  $("enhanceBtn").disabled = true;
  $("appendBtn").disabled = true;
  try {
    const response = await apiFetch("/api/cases/enhance", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        feature: current.feature || $("feature").value.trim(),
        requirement: $("requirement").value.trim(),
        test_cases: casesWithExecutionInputs(),
        additional_info: $("enhanceInfo").value.trim(),
        sources: attachedSources.length
          ? attachedSources : (current.sources || []),
        mode, count: 5,
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.detail || `Request failed (${response.status})`);
    }
    current.test_cases = mode === "append"
      ? [...current.test_cases, ...(data.added_cases || [])]
      : (data.test_cases || current.test_cases);
    current.coverage = coverageFor(current.test_cases);
    rememberCurrent();
    markDirty("unsaved-draft");
    const note = [data.engine ? `Engine: ${data.engine}.` : "",
      data.note || ""].filter(Boolean).join(" ");
    $("enhanceNote").textContent = note;
    render();
    $("status").textContent = mode === "append"
      ? `Added ${(data.added_cases || []).length} case(s). ${note}`
      : `Enhanced ${current.test_cases.length} case(s). ${note}`;
  } catch (error) {
    $("enhanceNote").textContent = "";
    $("status").textContent = `Enhance failed: ${error.message}`;
  } finally {
    updateDirtyUI();
  }
}

// --- Integration settings (Settings view) ---
async function loadIntegrationSettings() {
  try {
    const response = await apiFetch("/api/integration-settings");
    if (!response.ok) throw new Error("unavailable");
    const data = await response.json();
    integrationSettingsData = data.integrations || [];
    integrationSettingsData.forEach((integration) => {
      integrationDrafts[integration.name] =
        integrationDrafts[integration.name] || {};
      integration.fields.forEach((field) => {
        if (integrationDrafts[integration.name][field.key] === undefined) {
          integrationDrafts[integration.name][field.key] =
            field.secret ? "" : (field.value || "");
        }
      });
    });
  } catch {
    integrationSettingsData = false;
  }
  renderIntegrationSettings();
}

function renderIntegrationSettings() {
  const container = $("integrationSettings");
  if (integrationSettingsData === null) {
    container.textContent = "Loading…";
    return;
  }
  if (integrationSettingsData === false) {
    container.textContent =
      "Integration settings are unavailable on this server.";
    return;
  }
  container.innerHTML = integrationSettingsData.map((integration) => {
    const fieldsDisabled = featuresLocked || integration.locked
      || !integration.enabled;
    const result = integrationResults[integration.name];
    return `<section class="integration-card"
        data-testid="integration-${escapeHtml(integration.name)}">
      <h3>${escapeHtml(integration.label)}
        <span class="tag">${integration.enabled ? "enabled" : "disabled"}</span>
        <span class="tag">${integration.configured
          ? "configured" : "not configured"}</span></h3>
      ${integration.enabled ? "" : `<p class="hint">Enable the
        ${escapeHtml(integration.label)} toggle above to edit these
        settings.</p>`}
      ${integration.fields.map((field) => `
      <label data-testid="integration-field-${escapeHtml(integration.name)}-${escapeHtml(field.key)}">${escapeHtml(field.label)}
        <input type="${field.secret ? "password" : "text"}"
          autocomplete="off"
          data-integration-field="${escapeHtml(integration.name)}"
          data-field-key="${escapeHtml(field.key)}"
          placeholder="${escapeHtml(field.secret
            ? "Leave blank to keep current" : (field.placeholder || ""))}"
          value="${escapeHtml(integrationDrafts[integration.name]?.[field.key] ?? "")}"
          ${fieldsDisabled ? "disabled" : ""} />
      </label>
      <div class="field-meta">
        ${field.configured ? '<span class="tag">configured</span>' : ""}
        ${field.source && field.source !== "none"
          ? `<span class="hint">Source: ${escapeHtml(field.source)}</span>`
          : ""}
      </div>`).join("")}
      <div class="actions">
        <button class="primary" type="button"
          data-testid="integration-save-${escapeHtml(integration.name)}"
          data-integration-save="${escapeHtml(integration.name)}"
          ${fieldsDisabled ? "disabled" : ""}>Save</button>
        <button type="button"
          data-testid="integration-test-${escapeHtml(integration.name)}"
          data-integration-test="${escapeHtml(integration.name)}"
          ${fieldsDisabled ? "disabled" : ""}>Test connection</button>
        <button type="button"
          data-testid="integration-clear-${escapeHtml(integration.name)}"
          data-integration-clear="${escapeHtml(integration.name)}"
          ${featuresLocked || integration.locked
            ? "disabled" : ""}>Clear saved</button>
        <span role="status"
          data-testid="integration-result-${escapeHtml(integration.name)}">${
          result ? `${result.ok ? "✓" : "✗"} ${escapeHtml(result.detail
            || (result.ok ? "Connection OK" : "Connection failed"))}`
            : ""}</span>
      </div>
    </section>`;
  }).join("");
  container.querySelectorAll("[data-integration-field]").forEach((input) => {
    input.addEventListener("input", () => {
      integrationDrafts[input.dataset.integrationField] =
        integrationDrafts[input.dataset.integrationField] || {};
      const drafts = integrationDrafts[input.dataset.integrationField];
      drafts[input.dataset.fieldKey] = input.value;
    });
  });
  container.querySelectorAll("[data-integration-save]").forEach((button) => {
    button.addEventListener("click", () =>
      saveIntegration(button.dataset.integrationSave, false));
  });
  container.querySelectorAll("[data-integration-clear]").forEach((button) => {
    button.addEventListener("click", () =>
      saveIntegration(button.dataset.integrationClear, true));
  });
  container.querySelectorAll("[data-integration-test]").forEach((button) => {
    button.addEventListener("click", () =>
      testIntegration(button.dataset.integrationTest));
  });
}

async function saveIntegration(name, clearAll) {
  const integration = (integrationSettingsData || [])
    .find((item) => item.name === name);
  if (!integration) return;
  const drafts = integrationDrafts[name] || {};
  const fields = {};
  if (!clearAll) {
    integration.fields.forEach((field) => {
      const value = drafts[field.key] ?? "";
      if (!field.secret || value) fields[field.key] = value;
    });
  }
  try {
    const response = await apiFetch(`/api/integration-settings/${name}`, {
      method: "PUT",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        fields,
        clear: clearAll ? integration.fields.map((field) => field.key) : [],
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.detail || `Request failed (${response.status})`);
    }
    integration.fields.forEach((field) => {
      if (field.secret || clearAll) {
        integrationDrafts[name][field.key] = "";
      }
    });
    $("status").textContent = clearAll
      ? `Saved ${integration.label} settings cleared.`
      : `${integration.label} settings saved.`;
    await loadFeatures(); // also refreshes integration settings
  } catch (error) {
    $("status").textContent =
      `Could not save ${integration.label}: ${error.message}`;
  }
}

async function testIntegration(name) {
  const integration = (integrationSettingsData || [])
    .find((item) => item.name === name);
  try {
    const response = await apiFetch(
      `/api/integration-settings/${name}/test`, {method: "POST"});
    const data = await response.json().catch(() => ({}));
    if (!response.ok && data.ok === undefined) {
      throw new Error(data.detail || `Request failed (${response.status})`);
    }
    integrationResults[name] = {ok: Boolean(data.ok),
      detail: data.detail || ""};
  } catch (error) {
    integrationResults[name] = {ok: false, detail: error.message};
  }
  const result = integrationResults[name];
  const el = document.querySelector(
    `[data-testid="integration-result-${name}"]`);
  if (el) {
    el.textContent = `${result.ok ? "✓" : "✗"} ${result.detail
      || (result.ok ? "Connection OK" : "Connection failed")}`;
  }
  if (integration) {
    $("status").textContent =
      `${integration.label} connection ${result.ok ? "OK" : "failed"}.`;
  }
}

buildTypeChips();
$("apiKey").value = sessionStorage.getItem("qaAgentApiKey") || "";
$("apiKey").addEventListener("change", () => {
  const value = $("apiKey").value.trim();
  if (value) sessionStorage.setItem("qaAgentApiKey", value);
  else sessionStorage.removeItem("qaAgentApiKey");
  loadFeatures(); loadHistory(); loadAnalytics();
});
checkHealth();
loadFeatures();
loadHistory();
loadAnalytics();
$("maxCases").addEventListener("input", () => { $("maxCasesValue").textContent = $("maxCases").value; });
$("generateBtn").addEventListener("click", generate);
$("agentBtn").addEventListener("click", runAgent);
$("openapiBtn").addEventListener("click", generateFromOpenAPI);
$("analyticsBtn").addEventListener("click", ingestAnalytics);
$("analyticsRefreshBtn").addEventListener("click", loadAnalytics);
$("sampleBtn").addEventListener("click", loadSample);
document.querySelectorAll("[data-export]").forEach((button) =>
  button.addEventListener("click", () => exportCases(button.dataset.export)));
document.querySelectorAll("[data-push]").forEach((button) =>
  button.addEventListener("click", () => pushCases(button.dataset.push)));
$("duplicatesBtn").addEventListener("click", checkDuplicates);
$("saveDraftBtn").addEventListener("click", saveDraft);
$("enhanceBtn").addEventListener("click", () => enhanceCases("enhance"));
$("appendBtn").addEventListener("click", () => enhanceCases("append"));
$("addCaseBtn").addEventListener("click", addManualCase);
$("unsavedSave").addEventListener("click", async () => {
  if (await saveDraft()) {
    const next = pendingView;
    pendingView = null;
    $("unsavedOverlay").hidden = true;
    if (next) showView(next);
  }
});
$("unsavedDiscard").addEventListener("click", () => {
  const next = pendingView;
  pendingView = null;
  $("unsavedOverlay").hidden = true;
  discardDraft();
  if (next) showView(next);
});
$("unsavedStay").addEventListener("click", () => {
  pendingView = null;
  $("unsavedOverlay").hidden = true;
});
window.addEventListener("beforeunload", (event) => {
  if (isDirty()) event.preventDefault();
});
document.querySelectorAll("[data-source-enable]").forEach((checkbox) => {
  checkbox.addEventListener("change", renderSourceState);
});
document.querySelectorAll("[data-source-fetch]").forEach((button) => {
  button.addEventListener("click", () => fetchSource(button.dataset.sourceFetch));
});
$("profileSave").addEventListener("click", saveProfile);
$("featuresReset").addEventListener("click", async () => {
  const response = await apiFetch("/api/features/overrides",
    {method: "DELETE"});
  const data = await response.json().catch(() => ({}));
  $("status").textContent = response.ok
    ? `Reset ${data.removed} saved toggle override(s) to `
      + "environment/default values."
    : `Reset failed: ${data.detail || response.status}`;
  await loadFeatures();
  loadHistory(); loadAnalytics();
});
["profileNameInput", "profileRole", "profileDesignation", "profileTimezone"]
  .forEach((id) => $(id).addEventListener("input", renderProfile));
loadProfile();
renderSourceChips();
["search", "typeFilter", "priorityFilter", "executionFilter"].forEach((id) =>
  $(id).addEventListener("input", render));

try {
  const draft = JSON.parse(localStorage.getItem("ai-qa-draft") || "null");
  const saved = draft?.test_cases?.length ? draft
    : JSON.parse(localStorage.getItem("lastGeneration") || "null");
  if (saved && saved.test_cases && saved.test_cases.length) {
    current = saved;
    render();
    $("status").textContent = draft?.test_cases?.length
      ? "Restored your saved draft." : "Restored your last generated set.";
  }
} catch { /* ignore corrupt local storage */ }
updateDirtyUI();


// Product shell navigation: one view per task.
document.querySelectorAll("[data-nav]").forEach((button) => {
  button.addEventListener("click", () => requestView(button.dataset.nav));
});
applyFeatureVisibility();

$("exportEditableCsv").addEventListener("click", () => editableCsv(null, current));
$("importEditableCsv").addEventListener("click", () => {
  csvTarget = current;
  $("editableCsvFile").click();
});
$("editableCsvFile").addEventListener("change", (event) => {
  const file = event.currentTarget.files?.[0];
  event.currentTarget.value = "";
  if (file) void editableCsv(file, csvTarget);
});
