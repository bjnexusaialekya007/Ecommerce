export type SqlRow = Record<string, string | number | null>;

export function insertStmt(db: D1Database, table: string, row: SqlRow): D1PreparedStatement {
  const cols = Object.keys(row);
  return db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...Object.values(row));
}

export function updateStmt(db: D1Database, table: string, id: string, fields: SqlRow): D1PreparedStatement {
  const cols = Object.keys(fields);
  return db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).bind(...Object.values(fields), id);
}
