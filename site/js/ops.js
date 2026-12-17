const COUNT = new Intl.NumberFormat('en', { maximumFractionDigits: 0 });
const DECIMAL = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });
const STAMP = new Intl.DateTimeFormat('en', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const DAY = new Intl.DateTimeFormat('en', { timeZone: 'UTC', month: 'short', day: 'numeric' });
const SECTION_KEYS = ['overview', 'daily', 'breakdowns', 'websiteFunnel', 'profileFunnel', 'retention', 'quality', 'context', 'delivery'];
const DIMENSIONS = { tool: 'Tools', surface: 'API surfaces', host: 'Client hosts', outcome: 'Outcomes', freshness: 'Freshness' };
const REASONS = {
  collection_disabled: 'Collection is disabled. This is not a zero-usage measurement.',
  reporting_not_configured: 'Connect the reporting account to query this measurement.',
  profile_analytics_disabled: 'Connected-profile analytics require the privacy and erasure controls to be ready.',
  funnel_not_configured: 'An ordered funnel has not been configured for this identity scope.',
  delivery_health_not_persisted: 'Delivery health is not stored yet. A successful report query does not prove event delivery.',
  query_budget: 'The bounded report-query allowance is in use. Refresh after the current requests complete.',
  query_failed: 'The source query did not complete. Refresh to request it again.',
  timeout: 'The source query timed out. Refresh to request it again.',
  network: 'The reporting service could not be reached.',
  auth: 'The reporting account could not be verified.',
  rate_limited: 'The reporting service is limiting queries. Available sections remain visible.',
  http: 'The reporting service did not return a successful response.',
  invalid_response: 'The reporting service did not return a supported result.',
  response_too_large: 'The source response exceeded the bounded report size.',
};
const STATUS_TEXT = {
  ready: ['Report ready', 'Aggregate product usage from Mixpanel. Refresh to request the latest available report.'],
  partial: ['Some measurements are unavailable', 'Available sections are shown below. Unavailable sections do not represent zero usage.'],
  disabled: ['Collection is disabled', 'Product events are not being collected. Existing report data may still be available for the selected period.'],
  not_configured: ['Analytics setup is incomplete', 'Complete collection, reporting and privacy setup before interpreting these measurements.'],
  unavailable: ['Report unavailable', 'The report could not be loaded. Refresh to try again; no usage totals have been inferred.'],
};
let expiryTimer;

const text = (value, limit = 400) => typeof value === 'string' ? value.slice(0, limit) : '';
const nonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const list = (value, limit = 100) => Array.isArray(value) ? value.slice(0, limit) : [];

export function formatMetric(value, unit = 'count') {
  if (!nonnegative(value)) return '—';
  if (unit === 'percent') return `${DECIMAL.format(value)}%`;
  if (unit === 'ms') return `${DECIMAL.format(value)} ms`;
  return COUNT.format(value);
}

export function formatTimestamp(value) {
  if (typeof value !== 'string' || !value) return 'Unavailable';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? `${STAMP.format(date)} UTC` : 'Unavailable';
}

export function sourceAge(sourceUpdatedAt, queriedAt) {
  if (typeof sourceUpdatedAt !== 'string' || typeof queriedAt !== 'string') return 'Unavailable';
  const milliseconds = Date.parse(queriedAt) - Date.parse(sourceUpdatedAt);
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return 'Unavailable';
  if (milliseconds < 60_000) return 'Under 1 minute';
  if (milliseconds < 3_600_000) return `${COUNT.format(Math.floor(milliseconds / 60_000))} minutes`;
  return `${DECIMAL.format(milliseconds / 3_600_000)} hours`;
}

export function reportExpired(report, now = Date.now()) {
  if (typeof report?.validUntil !== 'string') return false;
  const until = Date.parse(report.validUntil);
  return Number.isFinite(until) && now >= until;
}

export function reportParameters(search = '') {
  const params = new URLSearchParams(search);
  return { period: params.get('period') === '30d' ? '30d' : '7d', scope: ['production', 'all'].includes(params.get('scope')) ? params.get('scope') : 'internal' };
}

export function safeMixpanelUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || !['mixpanel.com', 'eu.mixpanel.com', 'in.mixpanel.com'].includes(url.hostname)) return null;
    return url.href;
  } catch { return null; }
}

export function normalizeDaily(value) {
  const seen = new Set();
  return list(value, 31).filter(item => {
    if (!item || !/^\d{4}-\d{2}-\d{2}$/.test(item.date) || !nonnegative(item.requests) || !Number.isInteger(item.requests) || seen.has(item.date)) return false;
    const date = new Date(`${item.date}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== item.date) return false;
    seen.add(item.date);
    return true;
  }).map(item => ({ date: item.date, requests: item.requests })).sort((a, b) => a.date.localeCompare(b.date));
}

export async function requestReport({ period, scope }, fetcher = globalThis.fetch, signal) {
  const params = reportParameters(new URLSearchParams({ period, scope }).toString());
  const response = await fetcher(`/api/ops?${new URLSearchParams(params)}`, {
    method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { Accept: 'application/json' }, signal,
  });
  if (!response.ok) {
    if (response.status === 503) {
      try { if ((await response.json())?.error === 'analytics_transport_not_configured') throw new Error('transport'); }
      catch (error) { if (error?.message === 'transport') throw error; }
    }
    throw new Error(response.status === 401 || response.status === 403 ? 'access' : 'unavailable');
  }
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('unavailable');
  const report = await response.json();
  if (report?.schemaVersion !== 1 || !report.sections || !STATUS_TEXT[report.status]) throw new Error('unavailable');
  return report;
}

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = String(content);
  return node;
}

function table(headers, rows, name, className = '') {
  const wrap = element('div', 'table-wrap');
  wrap.setAttribute('role', 'region');
  wrap.setAttribute('aria-label', name);
  wrap.tabIndex = 0;
  const node = element('table', `data-table ${className}`.trim());
  const caption = element('caption', 'sr', name);
  node.append(caption);
  const head = element('thead');
  const header = element('tr');
  headers.forEach((label, index) => {
    const cell = element('th', index ? 'numeric' : '', label);
    cell.scope = 'col';
    header.append(cell);
  });
  head.append(header);
  const body = element('tbody');
  rows.forEach(row => {
    const tr = element('tr');
    row.forEach((value, index) => {
      const cell = element(index ? 'td' : 'th', index ? 'numeric' : '');
      if (!index) cell.scope = 'row';
      cell.append(value instanceof Node ? value : document.createTextNode(String(value)));
      tr.append(cell);
    });
    body.append(tr);
  });
  node.append(head, body);
  wrap.append(node);
  return wrap;
}

function note(content, className = 'data-note') { return element('p', className, content); }

function empty(target, title, explanation) {
  const message = element('p', 'section-unavailable');
  message.append(element('strong', '', title), document.createTextNode(explanation));
  target.append(message);
}

function section(report, key, render) {
  const target = document.getElementById(`${key}-body`);
  target.replaceChildren();
  const data = report.sections[key];
  if (data?.status !== 'ready' || data.data == null) {
    const configured = data?.status === 'not_configured';
    empty(target, configured ? 'Not configured' : 'Measurement unavailable', REASONS[data?.reason] || (configured ? 'This measurement needs additional setup.' : 'No result is available for this measurement. This is not a zero.'));
    return;
  }
  render(target, data.data);
}

function metricDescription(metric) {
  const body = element('div');
  body.append(element('span', 'metric-name', text(metric.label, 100) || 'Measurement'));
  if (metric.definition) body.append(element('p', 'metric-definition', text(metric.definition)));
  body.append(element('span', 'metric-denominator', nonnegative(metric.denominator) ? `Denominator: ${COUNT.format(metric.denominator)}. See the definition above.` : metric.unit === 'count' ? 'Count · no denominator.' : 'Denominator unavailable.'));
  return body;
}

function metrics(target, data, name) {
  const items = list(data, 40).filter(item => item && typeof item.key === 'string');
  if (!items.length) { empty(target, 'No measurements in this report', 'There are no supported measurements for the selected period.'); return; }
  target.append(table(['Measurement / definition', 'Value'], items.map(item => [metricDescription(item), formatMetric(item.value, item.unit)]), name, 'metric-table'));
}

function overview(target, data) {
  const items = list(data, 40).filter(item => item && typeof item.key === 'string');
  if (!items.length) { empty(target, 'No qualifying usage', 'No overview measurements are available for this period.'); return; }
  const primary = items.find(item => ['successful_answers', 'successful_requests', 'requests'].includes(item.key)) || items[0];
  const hero = element('div', 'hero-metric');
  const figure = element('div');
  figure.append(element('p', 'hero-label', text(primary.label, 100)), element('strong', 'hero-value', formatMetric(primary.value, primary.unit)));
  const description = element('div');
  description.append(note(text(primary.definition), 'metric-definition'));
  description.append(element('span', 'metric-denominator', nonnegative(primary.denominator) ? `Denominator: ${COUNT.format(primary.denominator)}.` : primary.unit === 'count' ? 'Count · no denominator.' : 'Denominator unavailable.'));
  hero.append(figure, description);
  target.append(hero);
  const remaining = items.filter(item => item !== primary);
  if (remaining.length) metrics(target, remaining, 'Overview measurements');
}

function svgElement(tag, attrs = {}, content) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (content !== undefined) node.textContent = content;
  return node;
}

function daily(target, data) {
  const points = normalizeDaily(data);
  if (!points.length) { empty(target, 'No daily observations', 'The report contains no daily request totals for this period. Missing days have not been filled with zeros.'); return; }
  const figure = element('figure', 'chart-panel');
  const total = points.reduce((sum, item) => sum + item.requests, 0);
  const summary = `${COUNT.format(total)} qualifying requests across ${COUNT.format(points.length)} reported UTC ${points.length === 1 ? 'day' : 'days'}. Missing days are not shown as zero.`;
  figure.append(element('figcaption', '', summary), element('p', 'chart-legend', 'Qualifying requests'));
  const width = Math.max(260, target.clientWidth - 50), height = 240, left = 48, right = 12, top = 16, bottom = 34;
  const max = Math.max(...points.map(item => item.requests));
  const ceiling = max ? Math.max(4, Math.ceil(max / 4) * 4) : 4;
  const earliest = Date.parse(`${points[0].date}T00:00:00Z`);
  const latest = Date.parse(`${points[points.length - 1].date}T00:00:00Z`);
  const x = date => latest === earliest ? (width + left - right) / 2 : left + (Date.parse(`${date}T00:00:00Z`) - earliest) / (latest - earliest) * (width - left - right);
  const y = value => top + (1 - value / ceiling) * (height - top - bottom);
  const svg = svgElement('svg', { viewBox: `0 0 ${width} ${height}`, class: 'usage-chart', role: 'img', 'aria-labelledby': 'daily-chart-title daily-chart-description' });
  svg.append(svgElement('title', { id: 'daily-chart-title' }, 'Qualifying requests by UTC day'), svgElement('desc', { id: 'daily-chart-description' }, `${summary} Exact daily values are in the data table below. The vertical axis starts at zero.`));
  for (let index = 0; index <= 4; index++) {
    const value = ceiling * index / 4;
    svg.append(svgElement('line', { x1: left, y1: y(value), x2: width - right, y2: y(value), class: 'chart-grid' }), svgElement('text', { x: left - 10, y: y(value) + 4, 'text-anchor': 'end', class: 'chart-axis' }, COUNT.format(value)));
  }
  let path = '';
  points.forEach((item, index) => {
    const previous = points[index - 1];
    const adjacent = previous && Date.parse(`${item.date}T00:00:00Z`) - Date.parse(`${previous.date}T00:00:00Z`) === 86_400_000;
    path += `${adjacent ? 'L' : 'M'}${x(item.date).toFixed(2)},${y(item.requests).toFixed(2)} `;
  });
  svg.append(svgElement('path', { d: path.trim(), class: 'chart-line' }));
  points.forEach((item, index) => {
    const previous = points[index - 1], next = points[index + 1];
    const stamp = Date.parse(`${item.date}T00:00:00Z`);
    if ((!previous || stamp - Date.parse(`${previous.date}T00:00:00Z`) !== 86_400_000) && (!next || Date.parse(`${next.date}T00:00:00Z`) - stamp !== 86_400_000)) svg.append(svgElement('circle', { cx: x(item.date), cy: y(item.requests), r: 3, class: 'chart-point' }));
  });
  const labels = points.length === 1 ? [points[0]] : [points[0], points[points.length - 1]];
  labels.forEach((item, index) => svg.append(svgElement('text', { x: x(item.date), y: height - 6, 'text-anchor': labels.length === 1 ? 'middle' : index ? 'end' : 'start', class: 'chart-axis' }, DAY.format(new Date(`${item.date}T00:00:00Z`)))));
  figure.append(svg);
  target.append(figure);
  const disclosure = element('details', 'data-disclosure');
  disclosure.append(element('summary', '', 'View daily values'), table(['UTC date', 'Requests'], points.map(item => [item.date, COUNT.format(item.requests)]), 'Daily request values'));
  target.append(disclosure);
}

function breakdowns(target, data) {
  const groups = list(data, 5).filter(group => group && DIMENSIONS[group.dimension]);
  if (!groups.length) { empty(target, 'No usage mix available', 'No supported breakdowns were returned for this period.'); return; }
  const grid = element('div', 'breakdown-grid');
  groups.forEach(group => {
    const box = element('div', 'subsection');
    const title = DIMENSIONS[group.dimension];
    box.append(element('h3', '', title));
    const items = list(group.items, 50).filter(item => item && typeof item.key === 'string' && nonnegative(item.count));
    if (items.length) box.append(table([title === 'Tools' ? 'Tool' : 'Category', 'Requests'], items.map(item => [text(item.key, 100), COUNT.format(item.count)]), `${title} usage`, 'breakdown-table'));
    else empty(box, 'No matching requests', 'This breakdown has no reported categories.');
    grid.append(box);
  });
  target.append(grid, note('Categories are bounded event properties. A request may have no identified host; host counts are not people.'));
}

function funnel(target, data, expectedIdentity) {
  if (data?.identity !== expectedIdentity) { empty(target, 'Funnel unavailable', 'The report did not provide the expected independent identity scope.'); return; }
  const steps = list(data.steps, 10).filter(step => step && typeof step.label === 'string');
  if (!steps.length) { empty(target, 'No eligible funnel observations', 'This funnel has no reported steps for the selected period.'); return; }
  const rate = element('p', 'funnel-rate');
  rate.append(element('strong', '', formatMetric(data.conversionPercent, 'percent')), document.createTextNode('overall conversion'));
  target.append(rate, table(['Step', expectedIdentity === 'web_session' ? 'Sessions' : 'Profiles'], steps.map(step => [text(step.label, 100), formatMetric(step.count)]), expectedIdentity === 'web_session' ? 'Website-session activation funnel' : 'Connected-profile activation funnel'), note(text(data.definition) || 'Conversion is reported only for eligible identities and ordered steps.'));
}

function retention(target, data) {
  if (data?.identity !== 'connected_profile') { empty(target, 'Retention unavailable', 'A connected-profile cohort was not provided.'); return; }
  const cohorts = list(data.cohorts, 62).filter(item => item && /^\d{4}-\d{2}-\d{2}$/.test(item.date));
  if (!cohorts.length) { empty(target, 'No eligible connected-profile cohorts', 'Returning usage needs connected profiles with a complete comparison window. Anonymous requests are excluded.'); return; }
  if (data.cohortRange && /^\d{4}-\d{2}-\d{2}$/.test(data.cohortRange.from) && /^\d{4}-\d{2}-\d{2}$/.test(data.cohortRange.to)) target.append(note(`Cohort lookback: ${data.cohortRange.from} – ${data.cohortRange.to} UTC. Earlier cohorts allow complete Day 30 comparisons.`));
  target.append(note('Scroll the table horizontally to compare every return window.', 'table-hint'));
  target.append(table(['First active (UTC)', 'Profiles', 'Day 1', 'Day 7', 'Day 30'], cohorts.map(item => [item.date, formatMetric(item.size), formatMetric(item.day1, 'percent'), formatMetric(item.day7, 'percent'), formatMetric(item.day30, 'percent')]), 'Connected-profile retention cohorts', 'retention-table'), note(text(data.definition) || 'Percentages use each eligible cohort as the denominator. A dash means the comparison is unavailable or incomplete.'));
}

function setup(report) {
  const target = document.getElementById('setup-body');
  target.replaceChildren();
  const status = report.setup;
  if (!status) return;
  const fields = element('dl', 'setup-status');
  const names = { collection: 'Collection', reporting: 'Reporting', privacy: 'Profile erasure' };
  const labels = { disabled: 'Disabled', not_configured: 'Not configured', ready: 'Ready' };
  for (const [key, label] of Object.entries(names)) {
    const row = element('div');
    row.append(element('dt', '', label), element('dd', '', labels[status[key]] || 'Unavailable'));
    fields.append(row);
  }
  target.append(fields);
  const missing = list(status.missing, 12).map(item => text(item, 100)).filter(Boolean);
  if (missing.length) target.append(note(`Setup needed: ${missing.join('; ')}.`, 'setup-note'));
}

function reportMeta(report) {
  const node = document.getElementById('report-meta');
  node.replaceChildren();
  const range = report.range;
  const values = [
    ['Traffic scope', report.scope === 'production' ? 'Production · excludes internal activity' : report.scope === 'all' ? 'All traffic · includes owner activity' : 'Internal · owner and development activity'],
    ['UTC calendar days', range && /^\d{4}-\d{2}-\d{2}$/.test(range.from) && /^\d{4}-\d{2}-\d{2}$/.test(range.to) ? `${range.from} – ${range.to} · includes today` : 'Unavailable'],
    ['Report queried', formatTimestamp(report.queriedAt)],
    ['Source computed', formatTimestamp(report.sourceUpdatedAt)],
    ['Source compute age at query', sourceAge(report.sourceUpdatedAt, report.queriedAt)],
    ['Query cache expires', formatTimestamp(report.validUntil)],
  ];
  values.forEach(([key, value]) => { const pair = element('div'); pair.append(element('dt', '', key), element('dd', '', value)); node.append(pair); });
  node.hidden = false;
}

function message(state, explanation) {
  const [title, detail] = STATUS_TEXT[state] || STATUS_TEXT.unavailable;
  document.getElementById('report-message').dataset.state = state;
  document.getElementById('report-status').textContent = title;
  document.getElementById('report-explanation').textContent = explanation || detail;
}

export function renderReport(report) {
  clearTimeout(expiryTimer);
  message(report.status);
  reportMeta(report);
  section(report, 'overview', overview);
  if (report.sections.retention?.reason === 'profile_analytics_disabled') document.getElementById('overview-body').append(note('Active connected-profile counts are unavailable until profile analytics and its privacy controls are enabled. Anonymous request totals remain separate.'));
  section(report, 'daily', daily);
  section(report, 'breakdowns', breakdowns);
  section(report, 'websiteFunnel', (target, data) => funnel(target, data, 'web_session'));
  section(report, 'profileFunnel', (target, data) => funnel(target, data, 'connected_profile'));
  section(report, 'retention', retention);
  section(report, 'quality', (target, data) => metrics(target, data, 'Quality measurements'));
  section(report, 'context', (target, data) => metrics(target, data, 'Context measurements'));
  section(report, 'delivery', (target, data) => metrics(target, data, 'Analytics delivery measurements'));
  setup(report);
  const link = document.getElementById('mixpanel-link');
  const url = safeMixpanelUrl(report.mixpanelUrl);
  link.hidden = !url;
  if (url) link.href = url;
  else link.removeAttribute('href');
  const until = typeof report.validUntil === 'string' ? Date.parse(report.validUntil) : NaN;
  if (Number.isFinite(until)) {
    const expire = () => {
      if (!reportExpired(report)) return;
      document.getElementById('report-message').dataset.state = 'snapshot';
      document.getElementById('report-status').textContent = 'Report needs a refresh';
      document.getElementById('report-explanation').textContent = `These values belong to the report queried ${formatTimestamp(report.queriedAt)}. Refresh for current measurements. Unavailable sections remain unavailable.`;
    };
    if (reportExpired(report)) expire();
    else expiryTimer = setTimeout(expire, Math.min(until - Date.now() + 25, 2_147_483_647));
  }
}

function unavailable(access = false, transport = false) {
  clearTimeout(expiryTimer);
  message(transport ? 'not_configured' : 'unavailable', transport ? 'Analytics transport setup is incomplete. Collection and reporting remain off until hybrid encryption is verified.' : access ? 'Owner access could not be verified. Open the site and complete the owner sign-in, then refresh this report.' : undefined);
  document.getElementById('report-meta').hidden = true;
  document.getElementById('mixpanel-link').hidden = true;
  document.getElementById('setup-body').replaceChildren();
  for (const key of SECTION_KEYS) {
    const target = document.getElementById(`${key}-body`);
    target.replaceChildren();
    empty(target, 'Report not loaded', 'Refresh to request this measurement. No previous totals are being presented as current.');
  }
}

function start() {
  const form = document.getElementById('report-filters');
  if (!form) return;
  const period = document.getElementById('period');
  const scope = document.getElementById('scope');
  const refresh = document.getElementById('refresh');
  const content = document.getElementById('report-content');
  const initial = reportParameters(location.search);
  period.value = initial.period;
  scope.value = initial.scope;
  let active = null;
  let version = 0;
  async function load(event) {
    event?.preventDefault();
    active?.abort();
    clearTimeout(expiryTimer);
    const controller = new AbortController();
    active = controller;
    const ownVersion = ++version;
    const parameters = reportParameters(new URLSearchParams({ period: period.value, scope: scope.value }).toString());
    const timeout = setTimeout(() => controller.abort(), 25_000);
    refresh.disabled = true;
    refresh.textContent = 'Refreshing…';
    content.setAttribute('aria-busy', 'true');
    document.getElementById('report-message').dataset.state = 'loading';
    document.getElementById('report-status').textContent = 'Loading report';
    document.getElementById('report-explanation').textContent = 'Requesting the selected period from Mixpanel. Previous values are not refreshed yet.';
    try {
      const report = await requestReport(parameters, globalThis.fetch, controller.signal);
      if (version !== ownVersion) return;
      renderReport(report);
      const url = new URL(location.href);
      url.searchParams.set('period', parameters.period);
      url.searchParams.set('scope', parameters.scope);
      history.replaceState(null, '', url);
    } catch (error) {
      if (version !== ownVersion) return;
      unavailable(error?.message === 'access', error?.message === 'transport');
    } finally {
      clearTimeout(timeout);
      if (version === ownVersion) {
        active = null;
        refresh.disabled = false;
        refresh.textContent = 'Refresh report';
        content.setAttribute('aria-busy', 'false');
      }
    }
  }
  form.addEventListener('submit', load);
  period.addEventListener('change', () => form.requestSubmit());
  scope.addEventListener('change', () => form.requestSubmit());
  load();
}

if (typeof document !== 'undefined') start();
