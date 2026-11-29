import { fail } from '../lib/errors';

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Verify a Cloudflare Turnstile token server-side. Fails closed: a missing secret outside
 * `local`, a network error, or `success !== true` all reject. Locally (no secret) it accepts, so dev works offline.
 */
export async function verifyTurnstile(opts: { token: string; secret?: string; ip?: string; environment: string; fetchFn: FetchFn }): Promise<void> {
  if (!opts.secret) {
    if (opts.environment === 'local') return;
    throw fail('SERVER', 'Verification is not configured.');
  }
  const body = new URLSearchParams({ secret: opts.secret, response: opts.token });
  if (opts.ip) body.set('remoteip', opts.ip);
  let ok = false;
  try {
    const res = await opts.fetchFn('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
    ok = res.ok && ((await res.json()) as { success?: boolean }).success === true;
  } catch {
    ok = false;
  }
  if (!ok) throw fail('VALIDATION', 'Verification failed. Please try again.', 'turnstileToken');
}
