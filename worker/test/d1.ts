import fs from 'node:fs';
import { getPlatformProxy } from 'wrangler';
import { buildSeedStatements } from '../db/seed';

export interface TestDb {
  DB: D1Database;
  env: { ENVIRONMENT: 'local'; DB: D1Database };
  dispose: () => Promise<void>;
}

/** A fresh in-memory local D1 with every migration applied and the demo seed loaded. */
export async function createTestDb(seed = true): Promise<TestDb> {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({ persist: false });
  const DB = proxy.env.DB;
  for (const f of fs.readdirSync('migrations').filter((n) => n.endsWith('.sql')).sort()) {
    for (const stmt of fs.readFileSync(`migrations/${f}`, 'utf8').split('--> statement-breakpoint')) {
      if (stmt.trim()) await DB.prepare(stmt.trim()).run();
    }
  }
  if (seed) for (const s of buildSeedStatements()) await DB.prepare(s).run();
  return { DB, env: { ENVIRONMENT: 'local', DB }, dispose: proxy.dispose };
}
