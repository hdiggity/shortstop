import type { AnalyticsEnv } from './mixpanel.ts';

export const createRequestAnalyticsId = (): string => `r_${crypto.randomUUID()}`;
export const createWebAnalyticsId = (): string => `w_${crypto.randomUUID()}`;

/** A dedicated random 32-byte base64 key, independent of auth/profile MAC keys. */
export function analyticsIdentityKey(secret: unknown): Uint8Array | null {
  if (typeof secret !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(secret)) return null;
  try {
    const bytes = Uint8Array.from(atob(secret), c => c.charCodeAt(0));
    return bytes.byteLength === 32 ? bytes : null;
  } catch { return null; }
}

export async function createProfileAnalyticsId(env: AnalyticsEnv, profileId: string, generation = ''): Promise<string | null> {
  const bytes = analyticsIdentityKey(env.ANALYTICS_ID_KEY);
  // Stable identities require the separate vendor erasure credential and an installed privacy workflow.
  if (!bytes || env.MIXPANEL_TRANSPORT_READY !== 'true' || env.ANALYTICS_PROFILE_ENABLED !== 'true' || env.ANALYTICS_PRIVACY_READY !== 'true' ||
      !env.MIXPANEL_GDPR_TOKEN || !env.MIXPANEL_PROJECT_TOKEN || typeof profileId !== 'string' ||
      profileId.length < 1 || profileId.length > 256 || typeof generation !== 'string' || generation.length > 80 ||
      (generation !== '' && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(generation))) return null;
  try {
    const key = await crypto.subtle.importKey('raw', Uint8Array.from(bytes), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const digest = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`shortstop:analytics:profile:v1\0${profileId.length}:${profileId}\0${generation}`));
    return `p_${Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')}`;
  } catch { return null; }
}
