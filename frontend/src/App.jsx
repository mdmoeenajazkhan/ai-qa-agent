import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Badge} from '@astryxdesign/core/Badge';
import {Button} from '@astryxdesign/core/Button';
import {Card} from '@astryxdesign/core/Card';
import {CheckboxInput} from '@astryxdesign/core/CheckboxInput';
import {Grid} from '@astryxdesign/core/Grid';
import {Heading} from '@astryxdesign/core/Heading';
import {HStack} from '@astryxdesign/core/HStack';
import {Selector} from '@astryxdesign/core/Selector';
import {Slider} from '@astryxdesign/core/Slider';
import {Switch} from '@astryxdesign/core/Switch';
import {Text} from '@astryxdesign/core/Text';
import {TextArea} from '@astryxdesign/core/TextArea';
import {TextInput} from '@astryxdesign/core/TextInput';
import {VStack} from '@astryxdesign/core/VStack';
import {AppShell} from '@astryxdesign/core/AppShell';
import {SideNav, SideNavHeading, SideNavItem, SideNavSection} from '@astryxdesign/core/SideNav';
import {TopNav, TopNavHeading} from '@astryxdesign/core/TopNav';
import {ProgressBar} from '@astryxdesign/core/ProgressBar';
import {EmptyState} from '@astryxdesign/core/EmptyState';
import {Divider} from '@astryxdesign/core/Divider';
import {Avatar} from '@astryxdesign/core/Avatar';
import {Dialog, DialogHeader} from '@astryxdesign/core/Dialog';

const ALL_TYPES = [
  'functional', 'negative', 'boundary', 'ui',
  'api', 'security', 'performance', 'accessibility',
];

const EXECUTION_STATUSES = [
  ['not_run', 'Not Run'], ['pass', 'Pass'], ['fail', 'Fail'],
  ['blocked', 'Blocked'], ['skipped', 'Skipped'],
];
// Multi-select sources (ADR-0019): any combination can be active at once.
const SOURCE_CARDS = [
  {id: 'jira', label: 'Jira', inputLabel: 'Jira issue key',
    placeholder: 'e.g. PROJ-123', testId: 'source-jira-key',
    hint: 'Story, description and acceptance criteria.'},
  {id: 'azure_devops', label: 'Azure DevOps',
    inputLabel: 'Azure DevOps work item ID', placeholder: 'e.g. 12345',
    testId: 'source-azure-id',
    hint: 'Work item, description and acceptance criteria.'},
  {id: 'figma', label: 'Figma', inputLabel: 'Figma file key or URL',
    placeholder: 'File key or https://www.figma.com/design/…',
    testId: 'source-figma-key',
    hint: 'Frames and design text for UI test cases.'},
];
// Built-in defaults (mirror app/features.py) so first paint already
// hides disabled integrations/views; replaced by /api/features on load.
const DEFAULT_FEATURES = {
  jira: false, azure_devops: false, figma: false, slack: false,
  testrail: false, zephyr: false, xray: false,
  openapi: true, analytics: true, persistence: true, profile: true,
};
// View -> toggle that must be on for the view to exist (ADR-0020).
const VIEW_FEATURES = {
  openapi: 'openapi', analytics: 'analytics',
  history: 'persistence', profile: 'profile',
};
const PROFILE_ROLES = ['QA Engineer', 'QA Lead', 'SDET', 'Manager',
  'Developer', 'Other'];
const TIMEZONES = ['UTC', 'Asia/Kolkata', 'Asia/Dubai', 'Asia/Singapore',
  'Asia/Tokyo', 'Australia/Sydney', 'Europe/London', 'Europe/Berlin',
  'Africa/Cairo', 'America/New_York', 'America/Chicago',
  'America/Denver', 'America/Los_Angeles', 'America/Sao_Paulo',
  'Pacific/Auckland'];

function browserTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch { return 'UTC'; }
}

function formatInTimezone(iso, timezone) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone: timezone || 'UTC', dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch { return iso; }
}

const SAMPLE = {
  feature: 'Checkout payment',
  requirement:
    'As a customer, I want to pay for my cart by card at checkout so that my order is confirmed. ' +
    'The total must include taxes and delivery. Payment errors must be shown clearly.',
  criteria: [
    'Valid card payment confirms the order and issues a receipt',
    'Declined card shows an error and does not create an order',
    'Checkout total includes taxes and delivery correctly',
    'Submitting payment twice does not charge the customer twice',
  ].join('\n'),
};

// API key (FEATURE_AUTH): sessionStorage only, sent as X-API-Key.
function apiFetch(url, options = {}) {
  const apiKey = sessionStorage.getItem('qaAgentApiKey') || '';
  const headers = {...(options.headers || {}),
    ...(apiKey ? {'X-API-Key': apiKey} : {})};
  return fetch(url, {...options, headers});
}

function download(filename, content, type) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([content], {type}));
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
}

// Coverage is derived from the cases on screen so edits, manual adds
// and enhance/append keep the summary honest without a server round-trip.
function coverageFor(cases) {
  const byType = {};
  const byPriority = {};
  cases.forEach((tc) => {
    byType[tc.type] = (byType[tc.type] || 0) + 1;
    byPriority[tc.priority] = (byPriority[tc.priority] || 0) + 1;
  });
  return {total: cases.length, by_type: byType, by_priority: byPriority};
}

// Distinct nav icons (Astryx's built-in set has no sparkles/person/
// chart, so these are small inline stroke SVGs passed as ReactNodes).
function navIcon(paths) {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
      strokeLinejoin="round" aria-hidden="true">{paths}</svg>
  );
}
const NAV_ICONS = {
  // Sparkles/wand: generate.
  generate: navIcon(<>
    <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" />
    <path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" />
  </>),
  // Robot head: QA agent.
  agent: navIcon(<>
    <rect x="4" y="8" width="16" height="11" rx="2" />
    <path d="M12 8V4M8 4h8" /><circle cx="9" cy="13" r="1" fill="currentColor" />
    <circle cx="15" cy="13" r="1" fill="currentColor" />
    <path d="M9 17h6" />
  </>),
  // Braces: OpenAPI contract.
  openapi: navIcon(<path d="M8 4c-2 0-3 1-3 3v3c0 1-1 2-2 2 1 0 2 1 2 2v3c0 2 1 3 3 3M16 4c2 0 3 1 3 3v3c0 1 1 2 2 2-1 0-2 1-2 2v3c0 2-1 3-3 3" />),
  // Bar chart: analytics.
  analytics: navIcon(<path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />),
  // Clock with arrow: history.
  history: navIcon(<>
    <path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5M12 7v5l3 3" />
  </>),
  // Sliders: settings.
  settings: navIcon(<path d="M4 7h9M17 7h3M4 17h3M11 17h9M15 4v6M9 14v6" />),
  // Person: profile (always last in the nav).
  profile: navIcon(<>
    <circle cx="12" cy="8" r="4" /><path d="M4 21c1.5-4 5-6 8-6s6.5 2 8 6" />
  </>),
};

export default function App() {
  const [feature, setFeature] = useState('User login');
  const [requirement, setRequirement] = useState('');
  const [criteria, setCriteria] = useState('');
  const [types, setTypes] = useState(ALL_TYPES);
  const [maxCases, setMaxCases] = useState(20);
  const [status, setStatus] = useState(() => {
    try {
      const draft = JSON.parse(localStorage.getItem('ai-qa-draft') || 'null');
      if (draft?.test_cases?.length) return 'Restored your saved draft.';
      const saved = JSON.parse(localStorage.getItem('lastGeneration') || 'null');
      return saved?.test_cases?.length ? 'Restored your last generated set.' : '';
    } catch { return ''; }
  });
  const [engine, setEngine] = useState('Checking engine…');
  const [current, setCurrent] = useState(() => {
    try {
      // A locally saved draft wins over the last generation; both are
      // restored clean (they were explicitly saved / already seen).
      const draft = JSON.parse(localStorage.getItem('ai-qa-draft') || 'null');
      if (draft?.test_cases?.length) return draft;
      const saved = JSON.parse(localStorage.getItem('lastGeneration') || 'null');
      if (saved?.test_cases?.length) return saved;
    } catch { /* ignore corrupt local storage */ }
    return {feature: '', test_cases: []};
  });
  const [agent, setAgent] = useState(null);
  const [features, setFeatures] = useState([]);
  const [featureGroups, setFeatureGroups] = useState([]);
  const [configured, setConfigured] = useState({});
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState(null);
  const [priorityFilter, setPriorityFilter] = useState(null);
  const [busy, setBusy] = useState(false);
  const [reviewer, setReviewer] = useState('');
  const [apiKey, setApiKey] = useState(
    () => sessionStorage.getItem('qaAgentApiKey') || '');
  const [history, setHistory] = useState(null);
  const [openapiSpec, setOpenapiSpec] = useState('');
  const [openapiResult, setOpenapiResult] = useState(null);
  const [analyticsReport, setAnalyticsReport] = useState('');
  const [analyticsLabel, setAnalyticsLabel] = useState('');
  const [analytics, setAnalytics] = useState(null);
  const [view, setView] = useState('generate');
  const [enabledSources, setEnabledSources] = useState(
    {jira: false, azure_devops: false, figma: false});
  const [sourceInputs, setSourceInputs] = useState(
    {jira: '', azure_devops: '', figma: ''});
  const [sourcePreviews, setSourcePreviews] = useState({});
  const [sourceErrors, setSourceErrors] = useState({});
  const [profile, setProfile] = useState(null);
  const [profileForm, setProfileForm] = useState({
    name: '', role: 'QA Engineer', designation: '',
    timezone: browserTimezone(), email: '',
  });
  const [attachedSources, setAttachedSources] = useState([]);
  const [executionFilter, setExecutionFilter] = useState(null);
  const [executionDrafts, setExecutionDrafts] = useState({});
  // Dirty tracking: a set of reasons, not one boolean. Fresh generation
  // (even though the run auto-saves when persistence is on) is an
  // unsaved *draft* until Save draft; enhance/append/manual/local
  // edits add the same reason. A PATCH that saves one change (edit,
  // approve/reject, execution) clears only that change's reason, so a
  // still-unsaved draft stays dirty. History-load and Save draft clear
  // every reason; Discard clears the cases entirely.
  const [dirtyReasons, setDirtyReasons] = useState([]);
  const dirty = dirtyReasons.length > 0;
  const [pendingView, setPendingView] = useState(null);
  const [editingId, setEditingId] = useState(null);
  const [editForm, setEditForm] = useState(null);
  const [editError, setEditError] = useState('');
  const [enhanceInfo, setEnhanceInfo] = useState('');
  const [enhanceNote, setEnhanceNote] = useState('');
  const [integrationSettings, setIntegrationSettings] = useState(null);
  const [integrationDrafts, setIntegrationDrafts] = useState({});
  const [integrationResults, setIntegrationResults] = useState({});

  const csvPicker = useRef(null);
  const csvTarget = useRef(null);
  const csvInFlight = useRef(false);
  const csvView = useRef(null);
  const [csvBusy, setCsvBusy] = useState(false);
  const [csvStatus, setCsvStatus] = useState('');
  const csvReady = Boolean(current.run_id && !dirty && editingId === null);
  useLayoutEffect(() => {
    csvView.current = {current, ready: csvReady};
  }, [current, csvReady]);

  function markDirty(reason) {
    setDirtyReasons((reasons) => (reasons.includes(reason)
      ? reasons : [...reasons, reason]));
  }
  function clearDirty(reason) {
    setDirtyReasons((reasons) => (reason
      ? reasons.filter((item) => item !== reason) : []));
  }

  async function loadFeatures() {
    try {
      const [featuresData, integrationsData] = await Promise.all([
        (await apiFetch('/api/features')).json(),
        (await apiFetch('/api/integrations')).json(),
      ]);
      setFeatures(featuresData.features);
      setFeatureGroups(featuresData.groups || []);
      setConfigured(Object.fromEntries(
        integrationsData.integrations.map((item) => [item.name, item.configured])));
    } catch {
      setFeatures([]);
    }
  }

  const loadIntegrationSettings = useCallback(async () => {
    try {
      const response = await apiFetch('/api/integration-settings');
      if (!response.ok) throw new Error('unavailable');
      const data = await response.json();
      setIntegrationSettings(data.integrations || []);
      // Drafts: non-secret values prefilled, secrets always blank
      // (blank on save means "keep current"). Typed values survive a
      // reload (e.g. after toggling) unless they were just saved.
      setIntegrationDrafts((drafts) => Object.fromEntries(
        (data.integrations || []).map((integration) => [
          integration.name,
          Object.fromEntries(integration.fields.map((field) => [
            field.key,
            drafts[integration.name]?.[field.key]
              ?? (field.secret ? '' : (field.value || '')),
          ])),
        ])));
    } catch {
      setIntegrationSettings(false);
    }
  }, []);

  useEffect(() => {
    apiFetch('/api/health')
      .then((response) => response.json())
      .then((data) => setEngine(data.llm_configured
        ? `Engine: LLM (${data.llm_provider})`
        : 'Engine: offline demo (configure an LLM provider)'))
      .catch(() => setEngine('Engine: unavailable'));
    // Initial feature-toggle load (async; state updates happen in callbacks).
    Promise.all([
      apiFetch('/api/features').then((response) => response.json()),
      apiFetch('/api/integrations').then((response) => response.json()),
    ]).then(([featuresData, integrationsData]) => {
      setFeatures(featuresData.features);
      setFeatureGroups(featuresData.groups || []);
      setConfigured(Object.fromEntries(
        integrationsData.integrations.map((item) => [item.name, item.configured])));
    }).catch(() => setFeatures([]));
    Promise.all([
      apiFetch('/api/analytics/summary').then((r) => (r.ok ? r.json() : Promise.reject(new Error('off')))),
      apiFetch('/api/analytics/flaky?limit=10').then((r) => r.json()),
    ]).then(([summary, flaky]) => setAnalytics({summary, flaky: flaky.tests}))
      .catch(() => setAnalytics(false));
    apiFetch('/api/profile')
      .then((response) => (response.ok ? response.json()
        : Promise.reject(new Error('off'))))
      .then((data) => {
        setProfile(data);
        setProfileForm({
          name: data.name || '', role: data.role || 'QA Engineer',
          designation: data.designation || '',
          timezone: data.name ? (data.timezone || 'UTC') : browserTimezone(),
          email: data.email || '',
        });
        if (data.name) {
          setReviewer((currentReviewer) => currentReviewer || data.name);
        }
      })
      .catch(() => setProfile(false));
    apiFetch('/api/runs?limit=10')
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error('off'))))
      .then((data) => setHistory(data.runs))
      .catch(() => setHistory(false));
    loadIntegrationSettings();
  }, [loadIntegrationSettings]);

  // Warn before leaving the page with unsaved changes.
  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (event) => { event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  function payload() {
    return {
      feature: feature.trim(),
      requirement: requirement.trim(),
      acceptance_criteria: criteria.trim(),
      test_types: types,
      max_cases: maxCases,
      engine: 'auto',
      sources: attachedSources,
    };
  }

  function validate() {
    if (!feature.trim()
        || (requirement.trim().length < 10 && !attachedSources.length)) {
      setStatus('Add a feature name and a requirement, or attach a source.');
      return false;
    }
    if (!types.length) {
      setStatus('Select at least one test type.');
      return false;
    }
    return true;
  }

  function remember(result) {
    setCurrent(result);
    localStorage.setItem('lastGeneration', JSON.stringify(result));
  }

  // Cases with any unsaved execution inputs merged in, so Save draft
  // does not silently drop what the user typed.
  function casesWithExecutionDrafts() {
    return current.test_cases.map((tc) => {
      const draft = executionDrafts[tc.db_id || tc.id];
      return draft ? {...tc, ...draft} : tc;
    });
  }

  async function saveDraft() {
    const cases = casesWithExecutionDrafts();
    if (!cases.length) {
      setStatus('Nothing to save yet — generate test cases first.');
      return false;
    }
    const body = {
      feature: current.feature || feature.trim(),
      requirement: requirement.trim(),
      acceptance_criteria: criteria.trim(),
      test_cases: cases,
      sources: attachedSources.length
        ? attachedSources : (current.sources || []),
    };
    const saveLocally = (why) => {
      const draft = {...current, feature: body.feature,
        test_cases: cases, sources: body.sources,
        coverage: coverageFor(cases)};
      localStorage.setItem('ai-qa-draft', JSON.stringify(draft));
      remember(draft);
      setExecutionDrafts({});
      clearDirty();
      setStatus(`Draft saved in this browser (${why}). ` +
        'It will be restored on your next visit.');
      return true;
    };
    if (!featureEnabled('persistence')) {
      return saveLocally('persistence is off');
    }
    try {
      const response = await apiFetch('/api/drafts', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body),
      });
      // Feature off / forbidden / endpoint absent: keep the draft
      // locally instead of losing it.
      if ([403, 404].includes(response.status)) {
        return saveLocally(`server draft unavailable (${response.status})`);
      }
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.detail || `Request failed (${response.status})`);
      }
      localStorage.removeItem('ai-qa-draft');
      remember({...current, feature: body.feature,
        test_cases: data.test_cases || cases,
        coverage: coverageFor(data.test_cases || cases),
        run_id: data.run_id, project_id: data.project_id});
      setExecutionDrafts({});
      clearDirty();
      loadHistory();
      setStatus(`Draft saved${data.run_id ? ` as run #${data.run_id}` : ''} ` +
        `(${(data.test_cases || cases).length} cases).`);
      return true;
    } catch (error) {
      setStatus(`Could not save draft: ${error.message}`);
      return false;
    }
  }

  function discardDraft() {
    setCurrent({feature: '', test_cases: []});
    setAgent(null);
    setOpenapiResult(null);
    setExecutionDrafts({});
    setEditingId(null);
    setEditForm(null);
    setEnhanceNote('');
    localStorage.removeItem('ai-qa-draft');
    localStorage.removeItem('lastGeneration');
    clearDirty();
    setStatus('Unsaved changes discarded.');
  }

  // Nav guard: leaving with unsaved changes asks first.
  function requestView(nextView) {
    if (nextView === view) return;
    if (dirty) {
      setPendingView(nextView);
      return;
    }
    setView(nextView);
    if (nextView === 'settings') loadIntegrationSettings();
  }

  function startEdit(tc) {
    setEditingId(tc.id);
    setEditError('');
    setEditForm({
      title: tc.title || '', type: tc.type || 'functional',
      priority: tc.priority || 'Medium',
      preconditions: tc.preconditions || '',
      steps: (tc.steps || []).join('\n'),
      test_data: tc.test_data || '',
      expected_result: tc.expected_result || '',
      tags: (tc.tags || []).join(', '),
    });
  }

  async function saveEdit(tc) {
    if (!editForm.title.trim() || !editForm.expected_result.trim()) {
      setEditError('Title and expected result are required.');
      return;
    }
    const fields = {
      title: editForm.title.trim(), type: editForm.type,
      priority: editForm.priority,
      preconditions: editForm.preconditions.trim(),
      steps: editForm.steps.split('\n').map((step) => step.trim())
        .filter(Boolean),
      test_data: editForm.test_data.trim(),
      expected_result: editForm.expected_result.trim(),
      tags: editForm.tags.split(',').map((tag) => tag.trim())
        .filter(Boolean),
    };
    try {
      let updated = {...tc, ...fields,
        version: (tc.version || 1) + 1};
      if (tc.db_id) {
        const response = await apiFetch(`/api/cases/${tc.db_id}`, {
          method: 'PATCH',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(fields),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new Error(data.detail
            || `Request failed (${response.status})`);
        }
        // Edited fields win locally; version/status come from server.
        updated = {...tc, ...data, ...fields,
          version: data.version || updated.version};
        // This change is saved; an unsaved draft around it is not.
        clearDirty(`edit:${tc.id}`);
      } else {
        markDirty('unsaved-draft');
      }
      const cases = current.test_cases.map((item) =>
        item.id === tc.id ? updated : item);
      remember({...current, test_cases: cases,
        coverage: coverageFor(cases)});
      setEditingId(null);
      setEditForm(null);
      setEditError('');
      setStatus(`Case ${tc.id} saved (v${updated.version}).`);
    } catch (error) {
      setEditError(`Save failed: ${error.message}`);
    }
  }

  function addManualCase() {
    const used = new Set(current.test_cases.map((tc) => tc.id));
    let number = current.test_cases.length + 1;
    while (used.has(`TC-${String(number).padStart(3, '0')}`)) number += 1;
    const tc = {
      id: `TC-${String(number).padStart(3, '0')}`,
      title: '', type: 'functional', priority: 'Medium',
      preconditions: '', steps: [], test_data: '',
      expected_result: '', tags: [], status: 'draft', version: 1,
      origin: 'manual', execution_status: 'not_run',
    };
    const cases = [...current.test_cases, tc];
    remember({...current, feature: current.feature || feature.trim(),
      test_cases: cases, coverage: coverageFor(cases)});
    setSearch('');
    setTypeFilter(null);
    setPriorityFilter(null);
    setExecutionFilter(null);
    markDirty('unsaved-draft');
    startEdit(tc);
    setStatus(`Manual case ${tc.id} added — fill it in and save.`);
  }

  async function enhanceCases(mode) {
    if (!current.test_cases.length) {
      setStatus('Generate test cases before enhancing them.');
      return;
    }
    if (mode === 'enhance' && !enhanceInfo.trim()) {
      setStatus('Add additional information first, then enhance.');
      setEnhanceNote('Additional information is required to enhance.');
      return;
    }
    setBusy(true);
    try {
      const response = await apiFetch('/api/cases/enhance', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          feature: current.feature || feature.trim(),
          requirement: requirement.trim(),
          test_cases: casesWithExecutionDrafts(),
          additional_info: enhanceInfo.trim(),
          sources: attachedSources.length
            ? attachedSources : (current.sources || []),
          mode, count: 5,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.detail
          || `Request failed (${response.status})`);
      }
      const cases = mode === 'append'
        ? [...current.test_cases, ...(data.added_cases || [])]
        : (data.test_cases || current.test_cases);
      remember({...current, test_cases: cases,
        coverage: coverageFor(cases)});
      markDirty('unsaved-draft');
      const note = [data.engine ? `Engine: ${data.engine}.` : '',
        data.note || ''].filter(Boolean).join(' ');
      setEnhanceNote(note);
      setStatus(mode === 'append'
        ? `Added ${(data.added_cases || []).length} case(s). ${note}`
        : `Enhanced ${cases.length} case(s). ${note}`);
    } catch (error) {
      setEnhanceNote('');
      setStatus(`Enhance failed: ${error.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function saveIntegration(integration, clearAll = false) {
    const drafts = integrationDrafts[integration.name] || {};
    const fields = {};
    if (!clearAll) {
      integration.fields.forEach((field) => {
        const value = drafts[field.key] ?? '';
        // Blank secret = keep current; non-secrets save as typed
        // (including clearing them to empty).
        if (!field.secret || value) fields[field.key] = value;
      });
    }
    try {
      const response = await apiFetch(
        `/api/integration-settings/${integration.name}`, {
          method: 'PUT',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            fields,
            clear: clearAll
              ? integration.fields.map((field) => field.key) : [],
          }),
        });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.detail
          || `Request failed (${response.status})`);
      }
      // Drop typed secrets from state once saved/cleared.
      setIntegrationDrafts((all) => ({...all,
        [integration.name]: Object.fromEntries(
          integration.fields.map((field) => [field.key,
            field.secret || clearAll ? '' : (drafts[field.key] ?? '')]))}));
      setStatus(clearAll
        ? `Saved ${integration.label} settings cleared.`
        : `${integration.label} settings saved.`);
      await loadIntegrationSettings();
      await loadFeatures();
    } catch (error) {
      setStatus(`Could not save ${integration.label}: ${error.message}`);
    }
  }

  async function testIntegration(integration) {
    try {
      const response = await apiFetch(
        `/api/integration-settings/${integration.name}/test`,
        {method: 'POST'});
      const data = await response.json().catch(() => ({}));
      if (!response.ok && data.ok === undefined) {
        throw new Error(data.detail
          || `Request failed (${response.status})`);
      }
      setIntegrationResults((results) => ({...results,
        [integration.name]: {ok: Boolean(data.ok),
          detail: data.detail || ''}}));
    } catch (error) {
      setIntegrationResults((results) => ({...results,
        [integration.name]: {ok: false, detail: error.message}}));
    }
  }


  function featureEnabled(name) {
    const item = features.find((entry) => entry.name === name);
    return item ? item.enabled : DEFAULT_FEATURES[name];
  }

  async function fetchSource(type) {
    const value = sourceInputs[type].trim();
    const setError = (message) => setSourceErrors(
      (errors) => ({...errors, [type]: message}));
    if (!value) {
      setError('Enter an identifier to fetch first.');
      return;
    }
    setError('');
    const routes = {
      jira: ['/api/integrations/jira/import', {issue_key: value.toUpperCase()}],
      azure_devops: ['/api/integrations/azure-devops/import',
        {work_item_id: Number(value)}],
      figma: ['/api/integrations/figma/file', {file_key: value}],
    };
    if (type === 'azure_devops' && !Number.isInteger(Number(value))) {
      setError('Azure DevOps work item ID must be a number.');
      return;
    }
    try {
      const [url, body] = routes[type];
      const response = await apiFetch(url, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.detail || `Fetch failed (${response.status})`);
      }
      setSourcePreviews((previews) => ({...previews, [type]: {
        type, id: String(data.id || value),
        title: data.title || data.feature || data.name || '',
        requirement: data.requirement || '',
        acceptance_criteria: data.acceptance_criteria || '',
        context: data.context || '',
        frames: data.frames || [], texts: data.texts || [],
        url: data.url || '',
      }}));
    } catch (error) {
      setError(error.message);
    }
  }

  function loadSourceAsRequirement(preview) {
    if (!preview) return;
    if (preview.title) setFeature(preview.title.slice(0, 120));
    setRequirement(preview.requirement || preview.context);
    if (preview.acceptance_criteria) {
      setCriteria(preview.acceptance_criteria);
    }
    setStatus(`Loaded ${preview.type} ${preview.id} into the form.`);
  }

  function addSourceAsContext(preview) {
    if (!preview) return;
    setAttachedSources((existing) => [
      ...existing.filter((item) =>
        !(item.type === preview.type && item.id === preview.id)),
      preview,
    ]);
    setStatus(`Attached ${preview.type} ${preview.id} as context. ` +
      'Attach more sources or generate.');
  }

  async function saveProfile() {
    try {
      const response = await apiFetch('/api/profile', {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(profileForm),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const detail = Array.isArray(data.detail)
          ? data.detail.map((item) => item.msg).join('; ')
          : data.detail;
        throw new Error(detail || `Request failed (${response.status})`);
      }
      setProfile(data);
      if (data.name) setReviewer((r) => r || data.name);
      setStatus(`Profile saved for ${data.name || 'you'} (${data.timezone}).`);
    } catch (error) {
      setStatus(`Profile save failed: ${error.message}`);
    }
  }

  async function saveExecution(tc) {
    const draft = executionDrafts[tc.db_id || tc.id] || {};
    const fields = {
      actual_result: draft.actual_result ?? tc.actual_result ?? '',
      execution_status: draft.execution_status
        || tc.execution_status || 'not_run',
      bug_id: draft.bug_id ?? tc.bug_id ?? '',
      executed_by: reviewer.trim() || tc.executed_by || '',
    };
    try {
      let updated = {...tc, ...fields};
      if (tc.db_id) {
        const response = await apiFetch(`/api/cases/${tc.db_id}`, {
          method: 'PATCH',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(fields),
        });
        if (!response.ok) throw new Error(`Request failed (${response.status})`);
        updated = {...tc, ...(await response.json())};
      }
      remember({
        ...current,
        test_cases: current.test_cases.map((item) =>
          (item.db_id || item.id) === (tc.db_id || tc.id)
            ? {...item, ...updated} : item),
      });
      // Saved via PATCH clears only this execution change; a local-only
      // execution save still needs Save draft to persist.
      if (tc.db_id) clearDirty(`execution:${tc.db_id || tc.id}`);
      else markDirty('unsaved-draft');
      setStatus(`Execution saved for ${tc.id}: ${fields.execution_status}.`);
    } catch (error) {
      setStatus(`Execution save failed: ${error.message}`);
    }
  }

  async function loadHistory() {
    try {
      const response = await apiFetch('/api/runs?limit=10');
      if (!response.ok) throw new Error('persistence off');
      setHistory((await response.json()).runs);
    } catch {
      setHistory(false);
    }
  }

  async function loadRun(runId) {
    try {
      const run = await (await apiFetch(`/api/runs/${runId}`)).json();
      setAgent(null);
      remember({
        feature: run.feature, engine: run.engine, test_cases: run.test_cases,
        coverage: run.coverage, risks_and_gaps: run.risks_and_gaps,
        sources: run.sources || [],
        execution_summary: run.execution_summary,
        run_id: run.id, project_id: run.project_id,
      });
      if (run.sources?.length) setAttachedSources(run.sources);
      // History-load is a saved run: clean by definition.
      clearDirty();
      setExecutionDrafts({});
      setEditingId(null);
      setStatus(`Loaded saved run #${run.id} (${run.test_cases.length} cases).`);
      setView('generate');
    } catch (error) {
      setStatus(`Could not load run: ${error.message}`);
    }
  }

  async function reviewCase(tc, status) {
    try {
      const response = await apiFetch(`/api/cases/${tc.db_id}`, {
        method: 'PATCH',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({status, reviewer: reviewer.trim()}),
      });
      if (!response.ok) throw new Error(`Request failed (${response.status})`);
      const updated = await response.json();
      remember({
        ...current,
        test_cases: current.test_cases.map((item) =>
          item.db_id === updated.db_id ? {...item, ...updated} : item),
      });
      setStatus(`Case ${updated.id} ${status}${reviewer.trim() ? ` by ${reviewer.trim()}` : ''} (v${updated.version}).`);
    } catch (error) {
      setStatus(`Review failed: ${error.message}`);
    }
  }

  async function generate() {
    if (!validate()) return;
    setBusy(true);
    setStatus('Generating…');
    try {
      const response = await apiFetch('/api/generate', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(payload()),
      });
      if (!response.ok) throw new Error(`Request failed (${response.status})`);
      const result = await response.json();
      setAgent(null);
      remember(result);
      // Auto-saved run or not, this is an unsaved draft until
      // Save draft (or Discard).
      markDirty('unsaved-draft');
      loadHistory();
      setStatus(`Generated ${result.test_cases.length} test cases with the ${result.engine} engine.` +
        (result.warning ? ` ${result.warning}` : ''));
    } catch (error) {
      setStatus(`Could not generate test cases: ${error.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function runAgent() {
    if (!validate()) return;
    setBusy(true);
    setStatus('QA agent is planning and running its skills…');
    try {
      const response = await apiFetch('/api/agent/run', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          ...payload(),
          goal: 'Generate reviewed test cases with coverage analysis, security and API checks, and Playwright automation',
        }),
      });
      if (!response.ok) throw new Error(`Request failed (${response.status})`);
      const result = await response.json();
      remember({
        feature: result.feature, engine: result.engine,
        test_cases: result.test_cases, coverage: result.coverage,
        risks_and_gaps: result.risks_and_gaps, sources: result.sources,
        execution_summary: result.execution_summary,
        run_id: result.run_id, project_id: result.project_id,
      });
      loadHistory();
      markDirty('unsaved-draft');
      setAgent(result);
      setView('agent');
      setStatus(`Agent finished ${result.trace.length} steps and generated ${result.test_cases.length} test cases.`);
    } catch (error) {
      setStatus(`Agent run failed: ${error.message}`);
    } finally {
      setBusy(false);
    }
  }


  async function generateFromOpenAPI() {
    if (!openapiSpec.trim()) {
      setStatus('Paste an OpenAPI 3.x JSON spec first.');
      return;
    }
    setBusy(true);
    setStatus('Generating API tests from OpenAPI spec…');
    try {
      const response = await apiFetch('/api/openapi/generate', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({spec: openapiSpec.trim(), max_cases: 100}),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || `Request failed (${response.status})`);
      setAgent(null);
      setOpenapiResult(data);
      remember(data);
      markDirty('unsaved-draft');
      loadHistory();
      setStatus(`Generated ${data.test_cases.length} API test cases for ${data.operations.length} operation(s).`);
    } catch (error) {
      setStatus(`OpenAPI generation failed: ${error.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function loadAnalytics() {
    try {
      const [summaryResponse, flakyResponse] = await Promise.all([
        apiFetch('/api/analytics/summary'), apiFetch('/api/analytics/flaky?limit=10'),
      ]);
      if (!summaryResponse.ok) throw new Error('off');
      setAnalytics({
        summary: await summaryResponse.json(),
        flaky: (await flakyResponse.json()).tests,
      });
    } catch {
      setAnalytics(false);
    }
  }

  async function ingestAnalytics() {
    if (!analyticsReport.trim()) {
      setStatus('Paste a Playwright JSON report first.');
      return;
    }
    let report;
    try {
      report = JSON.parse(analyticsReport);
    } catch {
      setStatus('Analytics report is not valid JSON.');
      return;
    }
    setBusy(true);
    try {
      const response = await apiFetch('/api/analytics/ingest', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({report, run_label: analyticsLabel.trim()}),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || `Request failed (${response.status})`);
      setStatus(`Ingested ${data.ingested} test result(s).`);
      await loadAnalytics();
    } catch (error) {
      setStatus(`Analytics ingest failed: ${error.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function exportCases(format) {
    if (!current.test_cases.length) {
      setStatus('Generate test cases before exporting.');
      return;
    }
    const response = await apiFetch('/api/export', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({format, feature: current.feature, test_cases: current.test_cases}),
    });
    if (!response.ok) {
      setStatus('Export failed.');
      return;
    }
    const extension = format === 'markdown' ? 'md' : format;
    download(
      `${(current.feature || 'test-cases').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.${extension}`,
      await response.text(), 'text/plain');
  }

  async function editableCsv(file, target) {
    if (!target || csvInFlight.current || csvView.current?.current !== target
        || !csvView.current.ready) return;
    if (file && file.size > 256000) {
      setCsvStatus('This CSV exceeds the 256 KB size limit.');
      return;
    }
    csvInFlight.current = true;
    setCsvBusy(true);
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
        if (csvView.current?.current !== target || !csvView.current.ready) {
          setCsvStatus(summary + ' Your current edits were kept. Reload the saved run when ready.');
          return;
        }
        remember({...target, test_cases: run.test_cases, execution_summary: run.execution_summary});
      }
      setCsvStatus(summary);
    } catch (error) {
      setCsvStatus(imported
        ? `Import was accepted; reload the saved run. ${error.message}`
        : `CSV request failed: ${error.message}`);
    } finally {
      csvInFlight.current = false;
      setCsvBusy(false);
    }
  }

  async function pushCases(integration) {
    if (!current.test_cases.length) {
      setStatus('Generate test cases before pushing.');
      return;
    }
    const body = current.run_id
      ? {run_id: current.run_id}
      : {test_cases: current.test_cases};
    const response = await apiFetch(`/api/integrations/${integration}/push`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    setStatus(response.ok
      ? `Pushed ${data.pushed} case(s) to ${integration}.`
      : `Push to ${integration} failed: ${data.detail || response.status}`);
  }

  async function checkDuplicates() {
    if (!current.test_cases.length) {
      setStatus('Generate test cases before checking duplicates.');
      return;
    }
    const response = await apiFetch('/api/cases/duplicates', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        test_cases: current.test_cases,
        project_id: current.project_id || null,
      }),
    });
    const data = await response.json().catch(() => ({}));
    setStatus(response.ok
      ? `Duplicate check: ${data.duplicate_count} duplicate/near-duplicate pair(s) found.`
      : `Duplicate check failed: ${data.detail || response.status}`);
  }

  async function toggleFeature(name, enabled) {
    const response = await apiFetch(`/api/features/${name}`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({enabled}),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      setStatus(`Toggle failed: ${data.detail || response.status}`);
    } else {
      setStatus(`${name} ${enabled ? 'enabled' : 'disabled'} — saved. ` +
        'The UI updates immediately and the change survives restart.');
    }
    // Live update: nav, source cards and push buttons re-render from
    // the shared features state without a reload.
    await loadFeatures();
    loadIntegrationSettings();
    loadHistory();
    loadAnalytics();
    if (name === 'profile' && enabled) {
      apiFetch('/api/profile')
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error('off'))))
        .then((data) => setProfile(data))
        .catch(() => setProfile(false));
    }
  }

  async function resetFeatureOverrides() {
    const response = await apiFetch('/api/features/overrides',
      {method: 'DELETE'});
    const data = await response.json().catch(() => ({}));
    setStatus(response.ok
      ? `Reset ${data.removed} saved toggle override(s) to ` +
        'environment/default values.'
      : `Reset failed: ${data.detail || response.status}`);
    await loadFeatures();
    loadHistory();
    loadAnalytics();
  }

  const visibleCases = useMemo(() => current.test_cases.filter((tc) =>
    (!typeFilter || tc.type === typeFilter) &&
    (!priorityFilter || tc.priority === priorityFilter) &&
    (!executionFilter
      || (tc.execution_status || 'not_run') === executionFilter) &&
    (!search.trim() || JSON.stringify(tc).toLowerCase().includes(search.trim().toLowerCase()))),
  [current, search, typeFilter, priorityFilter, executionFilter]);

  const playwright = agent?.skill_results?.find(
    (result) => result.skill === 'playwright_generation');

  const approved = current.test_cases.filter((tc) => tc.status === 'approved').length;
  const execution = current.execution_summary || {
    pass: current.test_cases.filter((tc) => tc.execution_status === 'pass').length,
    fail: current.test_cases.filter((tc) => tc.execution_status === 'fail').length,
    blocked: current.test_cases.filter((tc) => tc.execution_status === 'blocked').length,
    not_run: current.test_cases.filter(
      (tc) => !tc.execution_status || tc.execution_status === 'not_run').length,
    pass_rate: null,
  };
  const executedCount = execution.pass + execution.fail + execution.blocked;
  const passRate = execution.pass_rate ?? (executedCount
    ? Math.round((execution.pass / executedCount) * 100) : null);
  const risks = current.risks_and_gaps?.length || 0;
  const coveragePct = current.coverage?.total
    ? Math.round((approved / Math.max(current.coverage.total, 1)) * 100) : 0;

  // Profile is always LAST (after Settings); every item has its own icon.
  const navItems = [
    ['generate', 'Generate'],
    ['agent', 'QA Agent'],
    ['openapi', 'OpenAPI'],
    ['analytics', 'Analytics'],
    ['history', 'History'],
    ['settings', 'Settings'],
    ['profile', 'Profile'],
  ].filter(([id]) => !VIEW_FEATURES[id]
    || featureEnabled(VIEW_FEATURES[id]));
  // Production lock (deployed mode): toggles report locked, and
  // integration credentials become read-only.
  const featuresLocked = features.some((item) => item.locked);
  // If the current view's toggle was switched off, fall back to Generate.
  const activeView = VIEW_FEATURES[view]
    && !featureEnabled(VIEW_FEATURES[view]) ? 'generate' : view;
  const viewTitles = {
    generate: ['Generate test cases', 'Requirement in, reviewed cases out.'],
    agent: ['QA Agent', 'Skill pipeline, trace and generated automation.'],
    openapi: ['OpenAPI', 'API contract cases and a Playwright API suite from a spec.'],
    analytics: ['Analytics', 'Flakiness, failure clusters and quarantine candidates.'],
    history: ['History', 'Saved runs — reload any set of cases.'],
    profile: ['Profile', 'Your name, role and timezone for reviews and execution.'],
    settings: ['Settings', 'Feature toggles, integrations and access.'],
  };

  const statCards = (
    <Grid columns={{minWidth: 150, max: 4}} gap={3}>
      {[
        ['Test cases', String(current.test_cases.length)],
        ['Approved', `${approved} (${coveragePct}%)`],
        ['High priority', String(current.test_cases.filter(
          (tc) => tc.priority === 'High').length)],
        ['Risks & gaps', String(risks)],
        ['Execution pass rate', passRate === null ? 'Not run' : `${passRate}%`],
        ['Failed / Blocked', `${execution.fail} / ${execution.blocked}`],
      ].map(([label, value]) => (
        <Card key={label}><VStack gap={1} padding={4}>
          <Text color="secondary">{label}</Text>
          <Heading level={3}>{value}</Heading>
        </VStack></Card>
      ))}
    </Grid>
  );

  const resultsSection = (
    <VStack gap={4}>
      {csvStatus && <Text role="status">{csvStatus}</Text>}
      <HStack hAlign="between" vAlign="center" wrap="wrap" gap={3}>
        <HStack gap={2} vAlign="center" wrap="wrap">
          <Heading level={2}>Test cases</Heading>
          {dirty && (
            <span data-testid="dirty-badge">
              <Badge label="Unsaved changes" />
            </span>
          )}
        </HStack>
        <HStack gap={2} wrap="wrap">
          {current.test_cases.length > 0 && (
            <span data-testid="save-draft-btn">
              <Button label="Save draft" variant="primary" size="sm"
                isDisabled={!dirty} onClick={saveDraft} />
            </span>
          )}
          <Button label="Export CSV" variant="secondary" size="sm"
            onClick={() => exportCases('csv')} />
          {current.run_id && <>
            <Button label="Export editable titles CSV" variant="secondary" size="sm"
              isDisabled={!csvReady || csvBusy} onClick={() => editableCsv(null, current)} />
            <Button label="Import edited titles CSV" variant="secondary" size="sm"
              isDisabled={!csvReady || csvBusy} onClick={() => {
                csvTarget.current = current;
                csvPicker.current?.click();
              }} />
            <input ref={csvPicker} type="file" accept=".csv,text/csv" hidden onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void editableCsv(file, csvTarget.current);
            }} />
          </>}
          <Button label="Export Markdown" variant="secondary" size="sm"
            onClick={() => exportCases('markdown')} />
          <Button label="Export JSON" variant="secondary" size="sm"
            onClick={() => exportCases('json')} />
          {featureEnabled('testrail') && (
            <span data-testid="push-testrail">
              <Button label="Push to TestRail" variant="secondary" size="sm"
                onClick={() => pushCases('testrail')} />
            </span>
          )}
          {featureEnabled('zephyr') && (
            <span data-testid="push-zephyr">
              <Button label="Push to Zephyr" variant="secondary" size="sm"
                onClick={() => pushCases('zephyr')} />
            </span>
          )}
          {featureEnabled('xray') && (
            <span data-testid="push-xray">
              <Button label="Push to Xray" variant="secondary" size="sm"
                onClick={() => pushCases('xray')} />
            </span>
          )}
          <Button label="Check duplicates" variant="secondary" size="sm"
            onClick={checkDuplicates} />
        </HStack>
      </HStack>

      {current.test_cases.length > 0 && current.coverage ? (
        <span data-testid="summary"><Card>
          <VStack gap={3} padding={4}>
            <Text>
              <strong>{current.coverage.total} test cases</strong> for {current.feature}
            </Text>
            {Object.entries(current.coverage.by_type).map(([type, count]) => (
              <ProgressBar key={type} label={`${type}: ${count}`}
                value={count} max={current.coverage.total} hasValueLabel />
            ))}
            <Text color="secondary">
              By priority: {Object.entries(current.coverage.by_priority)
                .map(([priority, count]) => `${priority}: ${count}`).join(' · ')}
            </Text>
            {risks > 0 && (
              <VStack gap={1}>
                <Text weight="semibold">Risks &amp; gaps to clarify:</Text>
                {current.risks_and_gaps.map((gap) => (
                  <Text key={gap} color="secondary">• {gap}</Text>
                ))}
              </VStack>
            )}
          </VStack>
        </Card></span>
      ) : (
        <EmptyState title="No test cases yet"
          description="Describe a requirement and generate your first reviewed set."
          actions={<Button label="Try the sample" variant="secondary" onClick={() => {
            setFeature(SAMPLE.feature);
            setRequirement(SAMPLE.requirement);
            setCriteria(SAMPLE.criteria);
            requestView('generate');
            setStatus('Sample loaded — now generate.');
          }} />} />
      )}

      <Card><VStack gap={3} padding={4} data-testid="enhance-panel">
        <Heading level={3}>Enhance or add cases</Heading>
        <span data-testid="enhance-info">
          <TextArea label="Additional information" value={enhanceInfo}
            onChange={setEnhanceInfo} rows={3}
            placeholder="Extra context, edge cases or feedback to fold into the cases…" />
        </span>
        <HStack gap={2} wrap="wrap">
          <span data-testid="enhance-btn">
            <Button label="Enhance cases" variant="secondary" size="sm"
              isLoading={busy}
              isDisabled={!current.test_cases.length}
              onClick={() => enhanceCases('enhance')} />
          </span>
          <span data-testid="append-btn">
            <Button label="Generate more" variant="secondary" size="sm"
              isLoading={busy}
              isDisabled={!current.test_cases.length}
              onClick={() => enhanceCases('append')} />
          </span>
          <span data-testid="add-case-btn">
            <Button label="Add case manually" variant="ghost" size="sm"
              onClick={addManualCase} />
          </span>
        </HStack>
        {enhanceNote && (
          <Text color="secondary" data-testid="enhance-note">
            {enhanceNote}
          </Text>
        )}
      </VStack></Card>

      <Grid columns={{minWidth: 160, max: 4}} gap={2}>
        <TextInput label="Search test cases" isLabelHidden value={search}
          onChange={setSearch} placeholder="Search test cases…" type="search" />
        <Selector label="Filter by type" isLabelHidden value={typeFilter}
          onChange={setTypeFilter} hasClear placeholder="All types"
          options={ALL_TYPES.map((type) => ({value: type, label: type}))} />
        <Selector label="Filter by priority" isLabelHidden value={priorityFilter}
          onChange={setPriorityFilter} hasClear placeholder="All priorities"
          options={['High', 'Medium', 'Low'].map((priority) => ({
            value: priority, label: priority,
          }))} />
        <span data-testid="execution-filter">
          <Selector label="Filter by execution status" isLabelHidden
            value={executionFilter} onChange={setExecutionFilter} hasClear
            placeholder="All execution statuses"
            options={EXECUTION_STATUSES.map(([value, label]) => ({value, label}))} />
        </span>
      </Grid>
      {current.test_cases.length > 0 && (
        <Text color="secondary" data-testid="execution-summary">
          Execution: {execution.pass} pass · {execution.fail} fail ·{' '}
          {execution.blocked} blocked · {execution.not_run} not run
          {passRate !== null ? ` · pass rate ${passRate}%` : ''}
        </Text>
      )}

      {visibleCases.length === 0 && current.test_cases.length > 0 && (
        <Text color="secondary">No test cases match the current filters.</Text>
      )}
      <span data-testid="results" style={{display: 'contents'}}>
        {visibleCases.map((tc) => (
          <Card key={tc.id}>
            <VStack gap={2} padding={4}>
              <HStack hAlign="between" vAlign="start" gap={3}>
                <Heading level={3}>{tc.id} — {tc.title}</Heading>
                <Button label="Remove" variant="ghost" size="sm" onClick={() => {
                  const cases = current.test_cases
                    .filter((item) => item.id !== tc.id);
                  remember({...current, test_cases: cases,
                    coverage: coverageFor(cases)});
                  markDirty('unsaved-draft');
                }} />
              </HStack>
              <HStack gap={2} wrap="wrap">
                <Badge label={tc.type} />
                <Badge label={`${tc.priority} priority`} />
                {(tc.tags || []).map((tag) => <Badge key={tag} label={tag} />)}
                {tc.status && (
                  <Badge label={`${tc.status}${tc.reviewer ? ` by ${tc.reviewer}` : ''}`} />
                )}
                <Badge label={`v${tc.version || 1}`} />
                {tc.origin && <Badge label={tc.origin} />}
                {(tc.sources || []).map((source) => (
                  <Badge key={source} label={source} />))}
                <Badge label={EXECUTION_STATUSES.find(
                  ([value]) => value === (tc.execution_status || 'not_run'))?.[1]
                  || 'Not Run'} />
              </HStack>
              {editingId === tc.id && editForm ? (
                <VStack gap={3} data-testid={`edit-form-${tc.id}`}>
                  <span data-testid={`edit-title-${tc.id}`}>
                    <TextInput label="Title" value={editForm.title}
                      onChange={(value) => setEditForm(
                        (form) => ({...form, title: value}))} />
                  </span>
                  <Grid columns={{minWidth: 160, max: 2}} gap={2}>
                    <span data-testid={`edit-type-${tc.id}`}>
                      <Selector label="Type" value={editForm.type}
                        onChange={(value) => setEditForm((form) => (
                          {...form, type: value || 'functional'}))}
                        options={ALL_TYPES.map((type) => (
                          {value: type, label: type}))} />
                    </span>
                    <span data-testid={`edit-priority-${tc.id}`}>
                      <Selector label="Priority" value={editForm.priority}
                        onChange={(value) => setEditForm((form) => (
                          {...form, priority: value || 'Medium'}))}
                        options={['High', 'Medium', 'Low'].map(
                          (priority) => ({value: priority, label: priority}))} />
                    </span>
                  </Grid>
                  <span data-testid={`edit-preconditions-${tc.id}`}>
                    <TextInput label="Preconditions"
                      value={editForm.preconditions}
                      onChange={(value) => setEditForm(
                        (form) => ({...form, preconditions: value}))} />
                  </span>
                  <span data-testid={`edit-steps-${tc.id}`}>
                    <TextArea label="Steps (one per line)"
                      value={editForm.steps} rows={4}
                      onChange={(value) => setEditForm(
                        (form) => ({...form, steps: value}))} />
                  </span>
                  <span data-testid={`edit-test-data-${tc.id}`}>
                    <TextInput label="Test data" value={editForm.test_data}
                      onChange={(value) => setEditForm(
                        (form) => ({...form, test_data: value}))} />
                  </span>
                  <span data-testid={`edit-expected-${tc.id}`}>
                    <TextArea label="Expected result"
                      value={editForm.expected_result} rows={3}
                      onChange={(value) => setEditForm((form) => (
                        {...form, expected_result: value}))} />
                  </span>
                  <span data-testid={`edit-tags-${tc.id}`}>
                    <TextInput label="Tags (comma separated)"
                      value={editForm.tags}
                      onChange={(value) => setEditForm(
                        (form) => ({...form, tags: value}))} />
                  </span>
                  {editError && <Text role="alert">{editError}</Text>}
                  <HStack gap={2} wrap="wrap">
                    <span data-testid={`edit-save-${tc.id}`}>
                      <Button label="Save case" variant="primary" size="sm"
                        onClick={() => saveEdit(tc)} />
                    </span>
                    <span data-testid={`edit-cancel-${tc.id}`}>
                      <Button label="Cancel" variant="ghost" size="sm"
                        onClick={() => {
                          setEditingId(null);
                          setEditForm(null);
                          setEditError('');
                        }} />
                    </span>
                  </HStack>
                </VStack>
              ) : (
                <VStack gap={2}>
              <Text><strong>Preconditions:</strong> {tc.preconditions}</Text>
              <VStack gap={1}>
                <Text weight="semibold">Steps:</Text>
                {(tc.steps || []).map((step, index) => (
                  <Text key={index} color="secondary">{index + 1}. {step}</Text>
                ))}
              </VStack>
              <Text><strong>Test data:</strong> {tc.test_data}</Text>
              <Text><strong>Expected result:</strong> {tc.expected_result}</Text>
                </VStack>
              )}
              <Divider />
              <VStack gap={2} data-testid={`execution-${tc.id}`}>
                <Text weight="semibold">Execution</Text>
                <Grid columns={{minWidth: 160, max: 3}} gap={2}>
                  <span data-testid={`actual-result-${tc.id}`}>
                    <TextInput label="Actual result"
                      value={executionDrafts[tc.db_id || tc.id]?.actual_result
                        ?? tc.actual_result ?? ''}
                      placeholder="What actually happened?"
                      onChange={(value) => {
                        markDirty(`execution:${tc.db_id || tc.id}`);
                        setExecutionDrafts((drafts) => ({
                          ...drafts,
                          [tc.db_id || tc.id]: {
                            ...drafts[tc.db_id || tc.id],
                            actual_result: value},
                        }));
                      }} />
                  </span>
                  <span data-testid={`execution-status-${tc.id}`}>
                    <Selector label="Status"
                      value={executionDrafts[tc.db_id || tc.id]?.execution_status
                        || tc.execution_status || 'not_run'}
                      onChange={(value) => {
                        markDirty(`execution:${tc.db_id || tc.id}`);
                        setExecutionDrafts((drafts) => ({
                          ...drafts,
                          [tc.db_id || tc.id]: {
                            ...drafts[tc.db_id || tc.id],
                            execution_status: value || 'not_run'},
                        }));
                      }}
                      options={EXECUTION_STATUSES.map(
                        ([value, label]) => ({value, label}))} />
                  </span>
                  <span data-testid={`bug-id-${tc.id}`}>
                    <TextInput label="Bug ID"
                      value={executionDrafts[tc.db_id || tc.id]?.bug_id
                        ?? tc.bug_id ?? ''}
                      placeholder="e.g. PROJ-999 or 12345"
                      onChange={(value) => {
                        markDirty(`execution:${tc.db_id || tc.id}`);
                        setExecutionDrafts((drafts) => ({
                          ...drafts,
                          [tc.db_id || tc.id]: {
                            ...drafts[tc.db_id || tc.id], bug_id: value},
                        }));
                      }} />
                  </span>
                </Grid>
                <HStack gap={2} wrap="wrap" vAlign="center"
                  data-testid={`case-actions-${tc.id}`}>
                  <span data-testid={`edit-case-${tc.id}`}>
                    <Button label="Edit" variant="secondary" size="sm"
                      onClick={() => startEdit(tc)} />
                  </span>
                  {current.run_id && tc.db_id && (
                    <Button label="Approve" variant="primary" size="sm"
                      onClick={() => reviewCase(tc, 'approved')} />
                  )}
                  {current.run_id && tc.db_id && (
                    <Button label="Reject" variant="ghost" size="sm"
                      onClick={() => reviewCase(tc, 'rejected')} />
                  )}
                  <Button label="Save execution" variant="secondary" size="sm"
                    onClick={() => saveExecution(tc)} />
                  {tc.bug_id && tc.bug_url && (
                    <a href={tc.bug_url} target="_blank" rel="noreferrer">
                      {tc.bug_id}
                    </a>
                  )}
                  {tc.bug_id && !tc.bug_url && <Text>Bug: {tc.bug_id}</Text>}
                  {tc.executed_by && (
                    <Text color="secondary">
                      Executed by {tc.executed_by}
                      {tc.executed_at
                        ? ` · ${formatInTimezone(tc.executed_at,
                          profile?.timezone)}` : ''}
                    </Text>
                  )}
                </HStack>
              </VStack>
            </VStack>
          </Card>
        ))}
      </span>
    </VStack>
  );

  const visibleSourceCards = SOURCE_CARDS
    .filter((card) => featureEnabled(card.id));
  const selectedSourceCount = visibleSourceCards
    .filter((card) => enabledSources[card.id]).length;
  const sourcePanel = (
    <Card><VStack gap={4} padding={5} data-testid="source-panel">
      <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
        <Heading level={2}>Sources (select any combination)</Heading>
        <span data-testid="source-count">
          <Badge label={`${attachedSources.length} attached`} />
        </span>
      </HStack>
      {visibleSourceCards.length === 0 ? (
        <Text color="secondary" data-testid="source-none-hint">
          Enable integrations in Settings to fetch from Jira, Azure
          DevOps or Figma. Until then, use the manual requirement below.
        </Text>
      ) : (
        <Text color="secondary">
          Tick the enabled integrations — several can be active at once,
          alongside the manual requirement below. Fetch each one and
          attach it as context; generation combines everything attached.
          Configure credentials in Settings → Integration settings (or via environment variables).
        </Text>
      )}
      {visibleSourceCards.map((card) => {
        const preview = sourcePreviews[card.id];
        const attached = attachedSources.some(
          (item) => item.type === card.id);
        return (
          <Card key={card.id}><VStack gap={3} padding={4}
            data-testid={`source-card-${card.id}`}>
            <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
              <span data-testid={`source-toggle-${card.id}`}>
                <CheckboxInput label={`${card.label}${attached
                  ? ' — attached ✓' : ''}`}
                  value={enabledSources[card.id]}
                  onChange={(checked) => setEnabledSources(
                    (enabled) => ({...enabled, [card.id]: checked}))} />
              </span>
              {attached && <Badge label="Selected" />}
            </HStack>
            <Text color="secondary">{card.hint}</Text>
            {enabledSources[card.id] && !configured[card.id] && (
              <Text color="secondary">
                Enabled but not configured — add its credentials in
                Settings → Integration settings (or environment
                variables, see docs/INTEGRATIONS.md), then fetch.
              </Text>
            )}
            {enabledSources[card.id] && (
              <VStack gap={3}>
                <span data-testid={card.testId}>
                  <TextInput label={card.inputLabel}
                    value={sourceInputs[card.id]}
                    placeholder={card.placeholder}
                    onChange={(value) => setSourceInputs(
                      (inputs) => ({...inputs, [card.id]: value}))} />
                </span>
                <HStack>
                  <span data-testid={`source-fetch-${card.id}`}>
                    <Button label={`Fetch ${card.label}`} variant="secondary"
                      onClick={() => fetchSource(card.id)} />
                  </span>
                </HStack>
                {sourceErrors[card.id] && (
                  <Text role="alert">{sourceErrors[card.id]}</Text>)}
                {preview && (
                  <Card><VStack gap={2} padding={4}
                    data-testid={`source-preview-${card.id}`}>
                    <span data-testid="source-preview" />
                    <Heading level={3}>{preview.title || preview.id}</Heading>
                    <Text color="secondary">
                      {preview.type} · {preview.id}
                      {preview.url ? ` · ${preview.url}` : ''}
                    </Text>
                    {preview.requirement && (
                      <Text>{preview.requirement.slice(0, 600)}</Text>)}
                    {preview.acceptance_criteria && (
                      <VStack gap={1}>
                        <Text weight="semibold">Acceptance criteria</Text>
                        <Text color="secondary">
                          {preview.acceptance_criteria}
                        </Text>
                      </VStack>
                    )}
                    {preview.frames.length > 0 && (
                      <Text color="secondary">
                        Frames: {preview.frames.join(', ')}
                      </Text>
                    )}
                    {preview.texts.length > 0 && (
                      <Text color="secondary">
                        Design text: {preview.texts.slice(0, 20).join(' | ')}
                      </Text>
                    )}
                    <HStack gap={2} wrap="wrap">
                      <Button label="Use as requirement" variant="primary"
                        size="sm"
                        onClick={() => loadSourceAsRequirement(preview)} />
                      <Button label="Add as context" variant="secondary"
                        size="sm"
                        onClick={() => addSourceAsContext(preview)} />
                    </HStack>
                  </VStack></Card>
                )}
              </VStack>
            )}
          </VStack></Card>
        );
      })}
      <Text color="secondary">
        {selectedSourceCount
          ? `${selectedSourceCount} source type(s) selected. `
          : 'No source types selected — manual requirement only. '}
        Manual input below is always included.
      </Text>
      {attachedSources.length > 0 && (
        <VStack gap={2}>
          <Text weight="semibold">
            Attached sources ({attachedSources.length}) — all will be used:
          </Text>
          <HStack gap={2} wrap="wrap">
            {attachedSources.map((source) => (
              <span key={`${source.type}-${source.id}`}
                data-testid={`source-chip-${source.type}`}>
                <Button size="sm" variant="primary"
                  label={`${source.type}: ${source.id} ×`}
                  onClick={() => setAttachedSources((existing) =>
                    existing.filter((item) => item !== source))} />
              </span>
            ))}
          </HStack>
        </VStack>
      )}
    </VStack></Card>
  );

  const requirementForm = (
    <Card><VStack gap={4} padding={5}>
      <Heading level={2}>Requirement</Heading>
      <TextInput label="Feature name" value={feature} onChange={setFeature}
        placeholder="e.g. User login" />
      <TextArea label="User story / requirement" value={requirement}
        onChange={setRequirement} rows={6}
        placeholder="As a registered user, I want to log in with my email and password so that I can access my account." />
      <TextArea label="Acceptance criteria (one per line)" value={criteria}
        onChange={setCriteria} rows={5}
        placeholder={'- Valid credentials log the user in\n- Invalid password shows an error\n- Account locks after 5 failed attempts'} />
      <VStack gap={2}>
        <Text weight="semibold">Test types</Text>
        <HStack gap={4} wrap="wrap">
          {ALL_TYPES.map((type) => (
            <CheckboxInput key={type} label={type}
              value={types.includes(type)}
              onChange={(checked) => setTypes(checked
                ? [...types, type]
                : types.filter((item) => item !== type))} />
          ))}
        </HStack>
      </VStack>
      <Slider label={`Maximum test cases: ${maxCases}`} value={maxCases}
        onChange={setMaxCases} min={5} max={50} step={5} />
      <Divider />
      <HStack gap={2} wrap="wrap">
        <span data-testid="generate-btn">
          <Button label="Generate test cases" variant="primary"
            isLoading={busy} onClick={generate} />
        </span>
        <span data-testid="agent-btn">
          <Button label="Run QA agent" variant="secondary"
            isLoading={busy} onClick={runAgent} />
        </span>
        <Button label="Load sample" variant="ghost" onClick={() => {
          setFeature(SAMPLE.feature);
          setRequirement(SAMPLE.requirement);
          setCriteria(SAMPLE.criteria);
          setStatus('Sample loaded — now generate.');
        }} />
      </HStack>
      <Text color="secondary">
        The QA agent plans and runs 22 skills — requirement analysis,
        boundary values, coverage review, Playwright generation and more.
      </Text>
      <TextInput label="Reviewer name (for approve/reject)" value={reviewer}
        onChange={setReviewer} placeholder="e.g. Md" />
    </VStack></Card>
  );

  return (
    <AppShell
      variant="elevated"
      contentPadding={5}
      topNav={(
        <TopNav
          heading={<TopNavHeading heading="Workspace" />}
          endContent={(
            <HStack gap={3} vAlign="center" wrap="wrap">
              <Badge label={engine} />
              {profile && profile.name && (
                <span data-testid="profile-chip">
                  <HStack gap={2} vAlign="center">
                    <Avatar name={profile.name} size="sm" />
                    <Text>{profile.name}</Text>
                  </HStack>
                </span>
              )}
            </HStack>
          )} />
      )}
      sideNav={(
        <SideNav
          collapsible
          header={<SideNavHeading heading="AI QA Agent"
            subheading="Test design, automated" />}>
          <SideNavSection title="Workspace">
            {navItems.map(([id, label]) => (
              <span key={id} data-testid={`nav-${id}`}
                style={{display: 'contents'}}>
                <SideNavItem label={label} icon={NAV_ICONS[id]}
                  isSelected={activeView === id}
                  onClick={() => requestView(id)} />
              </span>
            ))}
          </SideNavSection>
        </SideNav>
      )}>
      <VStack gap={5} maxWidth={1200} className="page">
        <VStack gap={1}>
          <Heading level={1}>{viewTitles[activeView][0]}</Heading>
          <Text color="secondary">{viewTitles[activeView][1]}</Text>
        </VStack>
        {status && <Text role="status">{status}</Text>}
        {busy && <ProgressBar label="Working" isIndeterminate isLabelHidden />}

        {activeView === 'generate' && (
          <VStack gap={5}>
            {statCards}
            <Grid columns={{minWidth: 340, max: 2}} gap={5} align="start">
              <VStack gap={5}>
                {sourcePanel}
                {requirementForm}
              </VStack>
              {resultsSection}
            </Grid>
          </VStack>
        )}

        {activeView === 'agent' && (
          <VStack gap={5}>
            {!agent && (
              <EmptyState title="No agent run yet"
                description="Run the QA agent from the Generate view to see its plan, trace and artefacts here."
                actions={<Button label="Go to Generate" variant="primary"
                  onClick={() => requestView('generate')} />} />
            )}
            {agent && (
              <Card><VStack gap={3} padding={5} data-testid="agent-panel">
                <Heading level={2}>QA agent trace</Heading>
                <Text>
                  <strong>Plan:</strong>{' '}
                  {agent.plan.map((skill) => skill.replaceAll('_', ' ')).join(' → ')}
                </Text>
                <VStack gap={1}>
                  {agent.trace.map((step) => (
                    <Text key={`${step.step}-${step.skill}`} color="secondary">
                      {step.step}. {step.skill.replaceAll('_', ' ')} — {step.summary}
                      {' '}({step.duration_ms} ms)
                    </Text>
                  ))}
                </VStack>
                {agent.recommendations?.length > 0 && (
                  <VStack gap={1}>
                    <Text weight="semibold">Recommendations:</Text>
                    {agent.recommendations.map((item) => (
                      <Text key={item} color="secondary">• {item}</Text>
                    ))}
                  </VStack>
                )}
                {playwright && (
                  <VStack gap={2}>
                    <Text>
                      <strong>Playwright spec:</strong> {playwright.artefacts.filename}
                    </Text>
                    <pre className="spec">{playwright.artefacts.code}</pre>
                    <HStack>
                      <Button label="Download Playwright spec" variant="secondary"
                        onClick={() => download(
                          playwright.artefacts.filename.split('/').pop(),
                          playwright.artefacts.code, 'text/typescript')} />
                    </HStack>
                  </VStack>
                )}
              </VStack></Card>
            )}
            {agent && resultsSection}
          </VStack>
        )}

        {activeView === 'openapi' && (
          <VStack gap={5}>
            <Card><VStack gap={4} padding={5} data-testid="openapi-panel">
              <Heading level={2}>OpenAPI input</Heading>
              <span data-testid="openapi-spec">
                <TextArea label="OpenAPI 3.x spec (JSON)" value={openapiSpec}
                  onChange={setOpenapiSpec} rows={10}
                  placeholder='{"openapi": "3.0.3", "info": {"title": "Users API", "version": "1.0.0"}, "paths": {…}}' />
              </span>
              <HStack>
                <span data-testid="openapi-btn">
                  <Button label="Generate API tests from OpenAPI" variant="primary"
                    isLoading={busy} onClick={generateFromOpenAPI} />
                </span>
              </HStack>
              <Text color="secondary">
                Generates API contract cases + a Playwright API suite
                (FEATURE_OPENAPI). JSON only — convert YAML first
                (e.g. fetch /openapi.json).
              </Text>
            </VStack></Card>
            {openapiResult && (
              <Card><VStack gap={3} padding={5} data-testid="openapi-result">
                <Heading level={2}>Playwright API suite</Heading>
                <Text>
                  <strong>{openapiResult.operations.length} operation(s)</strong>
                  {' · '}{openapiResult.playwright.filename}
                </Text>
                <pre className="spec">{openapiResult.playwright.code}</pre>
                <Text color="secondary">{openapiResult.playwright.run_instructions}</Text>
                <HStack>
                  <Button label="Download Playwright API spec" variant="secondary"
                    onClick={() => download(
                      openapiResult.playwright.filename.split('/').pop(),
                      openapiResult.playwright.code, 'text/typescript')} />
                </HStack>
              </VStack></Card>
            )}
            {openapiResult && resultsSection}
          </VStack>
        )}

        {activeView === 'analytics' && (
          <Card><VStack gap={4} padding={5} data-testid="analytics-panel">
            <Heading level={2}>Flaky-test analytics</Heading>
            <span data-testid="analytics-report">
              <TextArea label="Playwright JSON report" value={analyticsReport}
                onChange={setAnalyticsReport} rows={6}
                placeholder='{"suites": […]}  (npx playwright test --reporter=json)' />
            </span>
            <TextInput label="Run label" value={analyticsLabel}
              onChange={setAnalyticsLabel} placeholder="e.g. ci-123" />
            <HStack gap={2} wrap="wrap">
              <span data-testid="analytics-btn">
                <Button label="Ingest report" variant="primary"
                  isLoading={busy} onClick={ingestAnalytics} />
              </span>
              <Button label="Refresh analytics" variant="ghost"
                onClick={loadAnalytics} />
            </HStack>
            {analytics === null && <Text color="secondary">Loading…</Text>}
            {analytics === false && (
              <Text color="secondary">Analytics is off (FEATURE_ANALYTICS).</Text>
            )}
            {analytics && analytics.summary.total_results === 0 && (
              <EmptyState title="No results ingested yet"
                description="Paste a Playwright JSON report above to see flakiness scores." />
            )}
            {analytics && analytics.summary.total_results > 0 && (
              <VStack gap={3}>
                <Grid columns={{minWidth: 150, max: 4}} gap={3}>
                  {[
                    ['Results', String(analytics.summary.total_results)],
                    ['Pass rate', `${analytics.summary.pass_rate ?? 'n/a'}%`],
                    ['Flaky', String(analytics.summary.flaky)],
                    ['Quarantine', String(analytics.summary.quarantine_candidates)],
                  ].map(([label, value]) => (
                    <Card key={label}><VStack gap={1} padding={4}>
                      <Text color="secondary">{label}</Text>
                      <Heading level={3}>{value}</Heading>
                    </VStack></Card>
                  ))}
                </Grid>
                {analytics.flaky.length === 0 && (
                  <Text color="secondary">No flaky tests detected.</Text>
                )}
                {analytics.flaky.map((item) => (
                  <VStack key={item.test_id} gap={1}>
                    <HStack gap={2} wrap="wrap">
                      <Text>{item.title} ({item.flaky}/{item.runs} flaky)</Text>
                      <Badge label={item.quarantine_recommended
                        ? 'Quarantine' : 'Monitor'} />
                    </HStack>
                    <ProgressBar label={`Flakiness ${item.title}`}
                      value={item.flakiness_score} hasValueLabel
                      variant={item.quarantine_recommended ? 'error' : 'warning'} />
                  </VStack>
                ))}
              </VStack>
            )}
          </VStack></Card>
        )}

        {activeView === 'history' && (
          <Card><VStack gap={3} padding={5} data-testid="history-panel">
            <Heading level={2}>Saved run history</Heading>
            {history === null && <Text color="secondary">Loading…</Text>}
            {history === false && (
              <Text color="secondary">Persistence is off (FEATURE_PERSISTENCE).</Text>
            )}
            {Array.isArray(history) && history.length === 0 && (
              <EmptyState title="No saved runs yet"
                description="Generate test cases and the run will appear here."
                actions={<Button label="Go to Generate" variant="primary"
                  onClick={() => requestView('generate')} />} />
            )}
            {Array.isArray(history) && history.map((run) => (
              <Button key={run.id} variant="ghost" size="sm"
                label={`#${run.id} ${run.feature} · ${run.kind} · ${run.case_count} cases · ${formatInTimezone(run.created_at, profile?.timezone)}`}
                onClick={() => loadRun(run.id)} />
            ))}
            <Text color="secondary">
              Runs auto-save to SQLite when persistence is on. Click a run
              to reload its cases.
            </Text>
          </VStack></Card>
        )}

        {activeView === 'profile' && (
          <Card><VStack gap={4} padding={5} data-testid="profile-panel">
            <HStack gap={4} vAlign="center" wrap="wrap">
              <Avatar name={profileForm.name || profile?.name || 'QA'}
                size="lg" />
              <VStack gap={1}>
                <Heading level={2}>
                  {profileForm.name || 'Your profile'}
                </Heading>
                <Text color="secondary">
                  {[profileForm.designation, profileForm.role]
                    .filter(Boolean).join(' · ') || 'QA Engineer'}
                  {profileForm.timezone ? ` · ${profileForm.timezone}` : ''}
                </Text>
              </VStack>
            </HStack>
            {profile === false && (
              <Text color="secondary">
                Profile is off. Enable it in Settings (FEATURE_PROFILE).
              </Text>
            )}
            <Grid columns={{minWidth: 240, max: 2}} gap={4}>
              <span data-testid="profile-name">
                <TextInput label="Name" value={profileForm.name}
                  placeholder="e.g. Md Moeen"
                  onChange={(value) => setProfileForm(
                    (form) => ({...form, name: value}))} />
              </span>
              <span data-testid="profile-role">
                <Selector label="Role" value={profileForm.role}
                  onChange={(value) => setProfileForm(
                    (form) => ({...form, role: value || 'QA Engineer'}))}
                  options={PROFILE_ROLES.map(
                    (role) => ({value: role, label: role}))} />
              </span>
              <span data-testid="profile-designation">
                <TextInput label="Designation / title"
                  value={profileForm.designation}
                  placeholder="e.g. Senior QA Architect"
                  onChange={(value) => setProfileForm(
                    (form) => ({...form, designation: value}))} />
              </span>
              <span data-testid="profile-timezone">
                <Selector label="Timezone" value={profileForm.timezone}
                  onChange={(value) => setProfileForm(
                    (form) => ({...form, timezone: value || 'UTC'}))}
                  options={[...new Set([profileForm.timezone,
                    browserTimezone(), ...TIMEZONES])].map(
                    (tz) => ({value: tz, label: tz}))} />
              </span>
              <span data-testid="profile-email">
                <TextInput label="Email (optional)" type="email"
                  value={profileForm.email} placeholder="name@example.com"
                  onChange={(value) => setProfileForm(
                    (form) => ({...form, email: value}))} />
              </span>
            </Grid>
            <HStack gap={2} wrap="wrap" vAlign="center">
              <span data-testid="profile-save">
                <Button label="Save profile" variant="primary"
                  onClick={saveProfile} />
              </span>
              {profile?.updated_at && (
                <Text color="secondary">
                  Last saved {formatInTimezone(profile.updated_at,
                    profile.timezone)}
                </Text>
              )}
            </HStack>
            <Text color="secondary">
              Your name defaults the reviewer and executed-by fields;
              timestamps are shown in your timezone. Stored locally in
              SQLite (single-user profile, FEATURE_PROFILE).
            </Text>
          </VStack></Card>
        )}

        {activeView === 'settings' && (
          <VStack gap={5}>
            <Card><VStack gap={4} padding={5}>
              <Heading level={2}>Access</Heading>
              <span data-testid="api-key">
                <TextInput label="API key (only if auth is on)" type="password"
                  value={apiKey} autoComplete="off" placeholder="X-API-Key"
                  onChange={(value) => {
                    setApiKey(value);
                    if (value) sessionStorage.setItem('qaAgentApiKey', value);
                    else sessionStorage.removeItem('qaAgentApiKey');
                  }} />
              </span>
              <Text color="secondary">
                Stored in session storage only and sent as X-API-Key.
              </Text>
            </VStack></Card>
            <VStack gap={5} data-testid="features-panel">
              <VStack gap={1}>
                <Heading level={2}>Feature toggles</Heading>
                <Text color="secondary">
                  Grouped by purpose. Changes here are saved and survive
                  restart, and the UI updates immediately — disabled
                  integrations and views disappear. Resolution: saved
                  setting, then FEATURE_* environment variable, then
                  default. External integrations are off by default;
                  configure their credentials in Integration settings
                  below (or via environment variables — see
                  docs/INTEGRATIONS.md).
                </Text>
                <HStack gap={2} wrap="wrap">
                  <span data-testid="features-reset">
                    <Button label="Reset toggles to defaults"
                      variant="secondary" size="sm"
                      onClick={resetFeatureOverrides} />
                  </span>
                </HStack>
              </VStack>
              {features.length === 0 && <Text color="secondary">Loading…</Text>}
              {(featureGroups.length ? featureGroups
                : [{name: 'all', title: 'All features', description: ''}]
              ).map((group) => {
                const items = features.filter((item) =>
                  group.name === 'all' || item.group === group.name);
                if (!items.length) return null;
                return (
                  <Card key={group.name}><VStack gap={3} padding={5}
                    data-testid={`feature-group-${group.name}`}>
                    <VStack gap={1}>
                      <Heading level={3}>{group.title}</Heading>
                      {group.description && (
                        <Text color="secondary">{group.description}</Text>)}
                    </VStack>
                    {items.map((item) => (
                      <span key={item.name} data-testid={`feature-${item.name}`}>
                        <Switch
                          label={`${item.title} — ${item.enabled ? 'on' : 'off'}${
                            item.name in configured
                              ? (configured[item.name]
                                ? ' · configured' : ' · not configured')
                              : ''}${item.source
                              ? ` · ${{persisted: 'saved', env: 'env',
                                default: 'default'}[item.source]
                                || item.source}` : ''}${
                            item.locked ? ' · locked' : ''}`}
                          description={`${item.description} (${item.env_var})`}
                          value={item.enabled}
                          onChange={(checked) =>
                            toggleFeature(item.name, checked)} />
                      </span>
                    ))}
                  </VStack></Card>
                );
              })}
            </VStack>
            <VStack gap={4} data-testid="integration-settings">
              <VStack gap={1}>
                <Heading level={2}>Integration settings</Heading>
                <Text color="secondary">
                  Credentials for each integration. Warning: secrets you
                  save here are stored server-side — only enter them on a
                  server you trust. Environment variables still work and
                  are shown as the source when they provide a value.
                </Text>
                {featuresLocked && (
                  <Text role="note">
                    Production mode: feature toggles are locked, so
                    integration settings are read-only here. Configure
                    them via environment variables instead.
                  </Text>
                )}
              </VStack>
              {integrationSettings === null && (
                <Text color="secondary">Loading…</Text>)}
              {integrationSettings === false && (
                <Text color="secondary">
                  Integration settings are unavailable on this server.
                </Text>
              )}
              {Array.isArray(integrationSettings)
                && integrationSettings.map((integration) => {
                  const result = integrationResults[integration.name];
                  const fieldsDisabled = featuresLocked
                    || integration.locked || !integration.enabled;
                  return (
                    <Card key={integration.name}><VStack gap={3} padding={5}
                      data-testid={`integration-${integration.name}`}>
                      <HStack gap={2} wrap="wrap" vAlign="center">
                        <Heading level={3}>{integration.label}</Heading>
                        <Badge label={integration.enabled
                          ? 'enabled' : 'disabled'} />
                        <Badge label={integration.configured
                          ? 'configured' : 'not configured'} />
                      </HStack>
                      {!integration.enabled && (
                        <Text color="secondary">
                          Enable the {integration.label} toggle above to
                          edit these settings.
                        </Text>
                      )}
                      {integration.fields.map((field) => (
                        <VStack key={field.key} gap={1}>
                          <span data-testid={
                            `integration-field-${integration.name}-${field.key}`}>
                            <TextInput label={field.label}
                              type={field.secret ? 'password' : 'text'}
                              autoComplete="off"
                              isDisabled={fieldsDisabled}
                              placeholder={field.secret
                                ? 'Leave blank to keep current'
                                : (field.placeholder || '')}
                              value={integrationDrafts[integration.name]
                                ?.[field.key] ?? ''}
                              onChange={(value) => setIntegrationDrafts(
                                (drafts) => ({...drafts,
                                  [integration.name]: {
                                    ...drafts[integration.name],
                                    [field.key]: value}}))} />
                          </span>
                          <HStack gap={2} wrap="wrap">
                            {field.configured && (
                              <Badge label="configured" />)}
                            {field.source && field.source !== 'none' && (
                              <Text color="secondary">
                                Source: {field.source}
                              </Text>
                            )}
                          </HStack>
                        </VStack>
                      ))}
                      <HStack gap={2} wrap="wrap" vAlign="center">
                        <span data-testid={
                          `integration-save-${integration.name}`}>
                          <Button label="Save" variant="primary" size="sm"
                            isDisabled={fieldsDisabled}
                            onClick={() => saveIntegration(integration)} />
                        </span>
                        <span data-testid={
                          `integration-test-${integration.name}`}>
                          <Button label="Test connection"
                            variant="secondary" size="sm"
                            isDisabled={fieldsDisabled}
                            onClick={() => testIntegration(integration)} />
                        </span>
                        <span data-testid={
                          `integration-clear-${integration.name}`}>
                          <Button label="Clear saved" variant="ghost"
                            size="sm"
                            isDisabled={featuresLocked || integration.locked}
                            onClick={() => saveIntegration(
                              integration, true)} />
                        </span>
                        {result && (
                          <Text role="status"
                            data-testid={
                              `integration-result-${integration.name}`}>
                            {result.ok ? '✓ ' : '✗ '}{result.detail
                              || (result.ok ? 'Connection OK'
                                : 'Connection failed')}
                          </Text>
                        )}
                      </HStack>
                    </VStack></Card>
                  );
                })}
            </VStack>
          </VStack>
        )}

        <Divider />
        <Text color="secondary">
          Built for QA engineers: review every generated case before adding it to your suite.
        </Text>
      </VStack>
      <Dialog isOpen={pendingView !== null} purpose="required"
        onOpenChange={(isOpen) => { if (!isOpen) setPendingView(null); }}>
        <span data-testid="unsaved-dialog">
          <VStack gap={4} padding={2}>
            <DialogHeader title="Unsaved changes" />
            <Text>
              You have unsaved changes. Save them as a draft before
              leaving, discard them, or stay on this page.
            </Text>
            <HStack gap={2} wrap="wrap">
              <span data-testid="unsaved-save">
                <Button label="Save as draft" variant="primary"
                  onClick={async () => {
                    if (await saveDraft()) {
                      const next = pendingView;
                      setPendingView(null);
                      setView(next);
                      if (next === 'settings') loadIntegrationSettings();
                    }
                  }} />
              </span>
              <span data-testid="unsaved-discard">
                <Button label="Discard" variant="secondary"
                  onClick={() => {
                    const next = pendingView;
                    discardDraft();
                    setPendingView(null);
                    setView(next);
                    if (next === 'settings') loadIntegrationSettings();
                  }} />
              </span>
              <span data-testid="unsaved-stay">
                <Button label="Stay" variant="ghost"
                  onClick={() => setPendingView(null)} />
              </span>
            </HStack>
          </VStack>
        </span>
      </Dialog>
    </AppShell>
  );
}
