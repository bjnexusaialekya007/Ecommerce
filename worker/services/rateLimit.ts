import { fail } from '../lib/errors';

/**
 * Fixed-window counter in D1 (one atomic upsert per hit; no read-then-write race).
 * Throws RATE_LIMITED once `limit` is exceeded inside the window.
 */
export async function rateLimit(db: D1Database, key: string, limit: number, windowSec: number, now: Date): Promise<void> {
  const nowSec = Math.floor(now.getTime() / 1000);
  const windowStart = nowSec - (nowSec % windowSec);
  const row = await db
    .prepare('INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1 RETURNING count')
    .bind(key, windowStart)
    .first<{ count: number }>();
  if ((row?.count ?? 1) > limit) throw fail('RATE_LIMITED', 'Too many attempts. Please wait a few minutes and try again.');
}
