import { track } from './analytics.js';

// Explicit actions only; no click text, URL, referrer, coordinates or form contents are collected.
document.addEventListener('click', event => {
  const target = event.target instanceof Element ? event.target.closest('a,button') : null;
  if (!target) return;
  if (target.id === 'theme') { void track('theme_change'); return; }
  const href = target.getAttribute('href');
  if (href === '#connect') void track('install_open');
  else if (href === '/openapi.json') void track('api_open');
  else if (href === 'https://github.com/hdiggity/shortstop/blob/main/docs/install.md') void track('docs_open');
});
