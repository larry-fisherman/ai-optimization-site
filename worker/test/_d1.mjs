// Test helper: an in-memory SQLite (node:sqlite) behind D1's interface, with migrations/*.sql applied in order.
// Covers what the Worker uses: prepare().bind().first()/all()/run() and batch() (one transaction, as on D1).
// Not a *.test.mjs file, so the test runner does not pick it up on its own.
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

export function migrationFiles() {
  return readdirSync(MIGRATIONS_DIR).filter(n => /^\d{4}_.+\.sql$/.test(n)).sort();
}

const READS = /^\s*(?:SELECT|WITH|PRAGMA)\b/i;
const RETURNS = /\bRETURNING\b/i;

// D1 accepts null, numbers, strings and booleans (stored as 1 or 0) and refuses undefined.
function toSqlite(v) {
  if (v === undefined) throw new Error('D1_TYPE_ERROR: undefined is not a supported bind value');
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

class Statement {
  constructor(sqlite, sql, params = []) {
    this.sqlite = sqlite;
    this.sql = sql;
    this.params = params;
  }

  bind(...values) {
    return new Statement(this.sqlite, this.sql, values.map(toSqlite));
  }

  exec() {
    const stmt = this.sqlite.prepare(this.sql);
    if (READS.test(this.sql) || RETURNS.test(this.sql)) {
      const results = stmt.all(...this.params).map(row => ({ ...row }));
      const changed = RETURNS.test(this.sql) ? results.length : 0;
      return { success: true, results, meta: { changes: changed, last_row_id: 0 } };
    }
    const info = stmt.run(...this.params);
    return { success: true, results: [], meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }

  async first(column) {
    const row = this.exec().results[0];
    if (!row) return null;
    return column === undefined ? row : row[column];
  }

  async all() {
    return this.exec();
  }

  async run() {
    return this.exec();
  }
}

// Returns a fake env.DB. `db.sqlite` is the underlying DatabaseSync for direct checks in tests.
export function createD1({ migrate = true } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON'); // D1 enforces foreign keys
  if (migrate) {
    for (const name of migrationFiles()) sqlite.exec(readFileSync(join(MIGRATIONS_DIR, name), 'utf8'));
  }
  return {
    sqlite,
    prepare: sql => new Statement(sqlite, sql),
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const out = statements.map(s => s.exec());
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}
