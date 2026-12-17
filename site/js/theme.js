// Shared document theme; the game owns its equivalent control.
const root = document.documentElement;
const button = document.getElementById('theme');
try { const saved = localStorage.getItem('shortstop-theme'); if (saved === 'light' || saved === 'dark') root.dataset.theme = saved; } catch {}
const dark = () => root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
const label = () => button?.setAttribute('aria-label', `Theme: ${dark() ? 'dark' : 'light'}. Switch to ${dark() ? 'light' : 'dark'}.`);
button?.addEventListener('click', () => { root.dataset.theme = dark() ? 'light' : 'dark'; try { localStorage.setItem('shortstop-theme', root.dataset.theme); } catch {} label(); });
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', label);
label();
