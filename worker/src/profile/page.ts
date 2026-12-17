// worker/src/profile/page.ts
// The pages sign-in shows on shortstop.sh: the one-click approval, the error page with a plain link back to the app,
// and a notice with no link for a request whose destination is not yet known good. No script, no cookie, no remote image and
// no outside request: one style block, allowed by its hash, and on the approval page one form.

/** The one style block. Any change to it changes STYLE_HASH; a test recomputes the hash. */
export const STYLE = [
  ':root{color-scheme:light dark;--paper:#F1F4F9;--ink:#102036;--muted:#46566E;--rule:#D0D9E6;--well:#FFFFFF;--link:#164BC1;--on-link:#FFFFFF;--focus:#164BC1}',
  '@media (prefers-color-scheme:dark){:root{--paper:#080C14;--ink:#F1F6FF;--muted:#AAB9CE;--rule:#2A384D;--well:#111824;--link:#83B1FF;--on-link:#102036;--focus:#83B1FF}}',
  '@font-face{font-family:Shortstop Sans;src:url(/fonts/shortstop-sans-latin.woff2) format("woff2");font-weight:400 600;font-display:swap}',
  '*{box-sizing:border-box}',
  'html{-webkit-text-size-adjust:100%;text-size-adjust:100%}',
  'body{margin:0;background:var(--paper);color:var(--ink);caret-color:var(--link);font:1rem/1.6 "Shortstop Sans",ui-sans-serif,-apple-system,"Segoe UI",sans-serif}',
  '::selection{background:var(--link);color:var(--on-link)}',
  'main{max-width:34rem;margin:clamp(1rem,6vh,4rem) auto;padding:2rem;background:var(--well);border:1px solid var(--rule);border-radius:1.5rem;container-type:inline-size}',
  '.mark{margin:0 0 2.5rem;font-weight:600;letter-spacing:.01em}',
  'h1{margin:0 0 1rem;font-size:1.625rem;line-height:1.25;font-weight:600;text-wrap:balance}',
  '@container (max-width:12em){h1{font-size:1.25rem}}',
  '@media (max-width:40rem){main{margin:1rem;padding:1.25rem}}',
  '.mark{display:flex;align-items:center;gap:.5rem}.mark svg{flex:none}',
  'p{margin:0 0 1rem}',
  '.host{overflow-wrap:anywhere}',
  '.keeps{margin:1.5rem 0;padding:1rem 1.125rem;background:var(--well);border:1px solid var(--rule);border-radius:1rem}',
  '.keeps p:last-child{margin:0}',
  '.note{color:var(--muted);font-size:.9375rem}',
  '.code{font-variant-numeric:tabular-nums;overflow-wrap:anywhere}',
  'a{color:var(--link);text-underline-offset:.15em}',
  'form{margin:2rem 0 1.25rem}',
  'button{display:block;width:100%;min-height:3rem;padding:.75rem 1rem;border:0;border-radius:.625rem;background:var(--link);color:var(--on-link);font:inherit;font-weight:600;cursor:pointer}',
  '.back{display:inline-flex;align-items:center;min-height:2.75rem;font-weight:600}',
  ':focus-visible{outline:2px solid var(--focus);outline-offset:2px}',
  '@media (forced-colors:active){button{border:1px solid ButtonText}}',
].join('');

/** 'sha256-' and the base64 SHA-256 of STYLE: what the CSP allows. */
export const STYLE_HASH = 'sha256-GkAzu+yzAcrLCMJKa4Hqf6TKJFIYtAH+O/kEmMvCxO0=';

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/;
const EXACT_ORIGIN = /^(https:\/\/[a-z0-9.-]+|http:\/\/(localhost|127\.0\.0\.1))(:\d{1,5})?$/;

const escape = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

/**
 * The page's policy. form-action holds 'self' and the exact origin the approval redirects to: Chrome checks
 * form-action on the redirect that follows a form's POST. A host CSP cannot spell ([::1], an IPv6 literal) gets its
 * scheme instead; the page has one form and no script, so nothing else can post.
 */
export function pageCsp(formOrigin: string | null): string {
  let target = '';
  if (formOrigin !== null) {
    if (EXACT_ORIGIN.test(formOrigin)) target = ` ${formOrigin}`;
    else if (formOrigin.startsWith('https://')) target = ' https:';
    else if (formOrigin.startsWith('http://')) target = ' http:';
  }
  const formAction = formOrigin === null ? "'none'" : `'self'${target}`;
  return `default-src 'none'; style-src '${STYLE_HASH}'; font-src 'self'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`;
}

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store, no-transform',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
};

function frame(title: string, body: string): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<meta name="referrer" content="no-referrer">',
    '<meta name="robots" content="noindex">',
    '<meta name="color-scheme" content="light dark">',
    '<meta name="theme-color" content="#F1F4F9" media="(prefers-color-scheme: light)">',
    '<meta name="theme-color" content="#080C14" media="(prefers-color-scheme: dark)">',
    `<title>${escape(title)}</title>`,
    `<style>${STYLE}</style>`,
    '</head>',
    '<body>',
    '<main>',
    '<p class="mark"><svg width="32" height="32" aria-hidden="true" viewBox="0 0 64 64"><path fill="currentColor" d="M20 8H56L44 20H24L20 24L24 28H44L56 40V44L44 56H8L20 44H40L44 40L40 36H20L8 24V20Z"/></svg> Shortstop</p>',
    body,
    '</main>',
    '</body>',
    '</html>',
  ].join('\n');
}

/**
 * The one-click approval. `host` is where the approval sends the person (the redirect's host, with its port on this
 * computer); `handle` is the pending request's handle; `formOrigin` is the redirect's origin, which the CSP allows.
 */
export function pageHtml(host: string, handle: string, formOrigin: string): string {
  const local = LOOPBACK.test(host);
  const who = local ? 'An app on this computer' : escape(host);
  const heading = local
    ? 'Connect an app on this computer to Shortstop?'
    : `Connect <span class="host">${escape(host)}</span> to Shortstop?`;
  const asks = local
    ? `<p>An app running on this computer, at <span class="host">${escape(host)}</span>, asked to connect. Allow it only if you started connecting from that app just now.</p>`
    : `<p><span class="host">${who}</span> asked to connect to your Shortstop profile.</p>`;
  return frame('Connect to Shortstop', [
    `<h1>${heading}</h1>`,
    asks,
    '<div class="keeps">',
    '<p>Connecting keeps your chosen favourites and settings, learns sports interests from user turns your app sends, and remembers recent game or topic context across apps you link. Learning starts on; you can pause or clear it. No full questions, transcripts, email or password are stored.</p>',
    '<p>When enabled, separate usage analytics sends fixed tool/outcome counts and a pseudonym to Mixpanel, never questions or private sports interests. Turn it off with analytics: off; this leaves sports learning independent. Opt-out or deletion queues asynchronous vendor erasure.</p>',
    '<p><a href="/privacy">What Shortstop keeps</a></p>',
    '</div>',
    '<form method="post" action="/oauth/approve">',
    `<input type="hidden" name="handle" value="${escape(handle)}">`,
    '<button type="submit">Allow</button>',
    '</form>',
    `<p class="note">You go back to <span class="host">${escape(formOrigin)}</span>. Not expecting this? Close this page and nothing is connected.</p>`,
  ].join('\n'));
}

/** The approval page as a response: 200, the CSP above, framing refused. */
export function approvalPage(host: string, handle: string, formOrigin: string): Response {
  return new Response(pageHtml(host, handle, formOrigin), {
    status: 200,
    headers: { ...HEADERS, 'content-security-policy': pageCsp(formOrigin) },
  });
}

const REASONS: Record<string, string> = {
  invalid_request: 'The app sent a sign-in request Shortstop cannot use: a part was missing or not allowed.',
  unsupported_response_type: 'The app asked for a kind of sign-in Shortstop does not offer.',
  invalid_target: 'The app asked to connect to something other than Shortstop.',
  invalid_scope: 'The app asked for access Shortstop does not give.',
  access_denied: 'The connection was not allowed.',
  temporarily_unavailable: 'Shortstop is busy right now. Wait a minute, then start again from the app.',
  server_error: 'Something went wrong on Shortstop. Start again from the app.',
};

/** A link only to an http or https address: anything else gets no link. */
function hrefOf(back: string): string | null {
  try {
    const url = new URL(back);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

/** 400, a plain link back to the app carrying the error, and no Location: an error never redirects on its own. */
export function errorPage(host: string, back: string, error: string): Response {
  const href = hrefOf(back);
  const local = LOOPBACK.test(host);
  const name = local ? 'the app on this computer' : host;
  const body = [
    `<h1>${local ? 'The app on this computer could not connect' : `<span class="host">${escape(host)}</span> could not connect`}</h1>`,
    `<p>${escape(REASONS[error] ?? 'The app sent a sign-in request Shortstop cannot use.')}</p>`,
    href === null ? '' : `<p><a class="back" href="${escape(href)}">Go back to ${escape(name)}</a></p>`,
    `<p class="note">Error code: <span class="code">${escape(error)}</span></p>`,
  ].filter(Boolean).join('\n');
  return new Response(frame('Could not connect to Shortstop', body), {
    status: 400,
    headers: { ...HEADERS, 'content-security-policy': pageCsp(null) },
  });
}

/** A page with no link, for a request whose app or return address is not known good, and for limits. */
export function noticePage(status: number, title: string, words: string, extra: Record<string, string> = {}): Response {
  const body = [`<h1>${escape(title)}</h1>`, `<p>${escape(words)}</p>`].join('\n');
  return new Response(frame(title, body), {
    status,
    headers: { ...HEADERS, 'content-security-policy': pageCsp(null), ...extra },
  });
}
