import type { Context } from 'hono';
import { getNow, getSession } from '../context';
import type { AppEnv } from '../env';
import { randomToken } from '../lib/crypto';
import { insertStmt } from '../lib/sql';

export const actorOf = (c: Context<AppEnv>): string => getSession(c).owner?.email ?? 'unknown';

/** An audit row as a batch statement, so the record and the change it describes commit together or not at all. */
export function auditStmt(c: Context<AppEnv>, action: string, entity: string, summary: string, id = `aud_${randomToken(9)}`): D1PreparedStatement {
  return insertStmt(c.env.DB, 'audit_log', { id, actor: actorOf(c), action, entity, summary: summary.slice(0, 500), request_id: c.get('requestId') ?? null, created_at: getNow(c).toISOString() });
}
