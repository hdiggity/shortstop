// First-party, explicit events only. This module never reads text, form values or stored identities.
const ACTIONS = new Set(['page_view', 'copy_mcp', 'install_open', 'connect_open', 'api_open', 'docs_open', 'theme_change', 'source_open']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PAGES = new Map([['/', 'home'], ['/index.html', 'home'], ['/connect', 'connect'], ['/api', 'api'], ['/openapi.json', 'api'], ['/docs', 'docs'], ['/privacy', 'privacy'], ['/privacy.html', 'privacy'], ['/bot', 'bot'], ['/bot.html', 'bot']]);
const PAGE_NAMES = new Set(PAGES.values());

export function analyticsPage(location) {
  if (!location || typeof location.pathname !== 'string') return null;
  const pathname = location.pathname.replace(/\/$/, '') || '/';
  const page = PAGES.get(pathname);
  if (!page) return null;
  const params = new URLSearchParams(location.search || '');
  if (['replay', 'test', 'fixture', 'internal', 'preview'].some(key => params.has(key))) return null;
  return page;
}

export function trackingAllowed(navigator) {
  return navigator?.globalPrivacyControl !== true && !['1', 'yes'].includes(navigator?.doNotTrack) && navigator?.webdriver !== true;
}

export function readAnalyticsPreference(storage) {
  try { return storage?.getItem('shortstop-analytics') !== 'off'; }
  catch { return false; }
}

export function setAnalyticsPreference(enabled, storage) {
  if (typeof enabled !== 'boolean' || !storage) return false;
  try {
    if (enabled) storage.removeItem('shortstop-analytics');
    else storage.setItem('shortstop-analytics', 'off');
    return true;
  } catch { return false; }
}

export function webPayload(action, page, sessionId) {
  if (!ACTIONS.has(action) || !PAGE_NAMES.has(page) || typeof sessionId !== 'string' || !UUID.test(sessionId)) return null;
  return { sessionId, action, page };
}

export function createAnalytics({ location, navigator, fetch: fetcher, crypto, storage, now = Date.now }) {
  let enabled = false;
  let initializing = null;
  let sessionId = null;
  let consent = true;
  let sent = 0;
  const lastSent = new Map();
  const page = analyticsPage(location);

  async function track(action) {
    if (!enabled || !consent || !page || !trackingAllowed(navigator) || !readAnalyticsPreference(storage) || sent >= 40) return false;
    const payload = webPayload(action, page, sessionId);
    if (!payload) return false;
    const stamp = now();
    if (lastSent.has(action) && stamp - lastSent.get(action) < 750) return false;
    lastSent.set(action, stamp);
    sent++;
    try {
      const response = await fetcher('/api/analytics/events', {
        method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store', keepalive: true,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(payload),
      });
      return response.ok;
    } catch { return false; }
  }

  async function initialize() {
    if (!consent || !page || !trackingAllowed(navigator) || !readAnalyticsPreference(storage) || typeof crypto?.randomUUID !== 'function' || typeof fetcher !== 'function') return false;
    if (enabled) return true;
    if (initializing) return initializing;
    initializing = (async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3_000);
      try {
        const response = await fetcher('/api/analytics/config', {
          credentials: 'same-origin', redirect: 'error', cache: 'no-store', headers: { Accept: 'application/json' }, signal: controller.signal,
        });
        if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) return false;
        const config = await response.json();
        if (config?.enabled !== true || !consent || !trackingAllowed(navigator) || !readAnalyticsPreference(storage)) return false;
        sessionId = crypto.randomUUID();
        if (!UUID.test(sessionId)) return false;
        enabled = true;
        await track('page_view');
        return true;
      } catch { return false; }
      finally { clearTimeout(timeout); }
    })();
    try {
      return await initializing;
    } finally { initializing = null; }
  }

  return { initialize, track, setConsent(value) { consent = value === true; } };
}

let browserAnalytics;
export function track(action) { return browserAnalytics?.track(action) || Promise.resolve(false); }

if (typeof document !== 'undefined' && !document.prerendering) {
  let storage;
  try { storage = globalThis.localStorage; }
  catch { storage = { getItem() { throw new Error('unavailable'); } }; }
  browserAnalytics = createAnalytics({ location: globalThis.location, navigator: globalThis.navigator, fetch: globalThis.fetch?.bind(globalThis), crypto: globalThis.crypto, storage });
  const controls = [...document.querySelectorAll('[data-analytics-toggle]')];
  let browserConsent = true;
  function updateControls(saved = true) {
    const allowed = trackingAllowed(globalThis.navigator);
    const enabled = readAnalyticsPreference(storage);
    for (const control of controls) { control.checked = allowed && enabled && browserConsent; control.disabled = !allowed; }
    const status = document.querySelector('[data-analytics-status]');
    if (status) status.textContent = !saved ? 'The preference could not be saved in this browser.' : !allowed ? 'Your browser privacy setting keeps usage analytics off.' : enabled ? 'Usage analytics preference: on. Events are collected only when analytics is enabled for this site.' : 'Usage analytics are off in this browser.';
  }
  for (const control of controls) control.addEventListener('change', () => {
    const desired = control.checked;
    const saved = setAnalyticsPreference(desired, storage);
    browserConsent = desired && saved;
    browserAnalytics.setConsent(browserConsent);
    updateControls(saved);
    if (saved && control.checked) browserAnalytics.initialize();
  });
  globalThis.addEventListener('storage', event => { if (event.key === 'shortstop-analytics') updateControls(); });
  updateControls();
  browserAnalytics.initialize();
}
