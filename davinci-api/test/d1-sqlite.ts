// Test adapter: Cloudflare D1's API on top of Node's built-in SQLite, so tests run real SQL.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import type { D1Database, D1PreparedStatement, D1Result } from '../src/index';

// Loaded via require: Vite's resolver does not know the newer `node:sqlite` builtin.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
type DatabaseSync = InstanceType<typeof DatabaseSync>;

export function createD1(): D1Database & { raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const stmt = (sql: string, args: unknown[] = []): D1PreparedStatement & { exec(): D1Result } => ({
    bind: (...v: unknown[]) => stmt(sql, v),
    exec() {
      const s = raw.prepare(sql);
      if (/^\s*select/i.test(sql)) return { results: s.all(...(args as never[])) as unknown[], meta: { changes: 0 } };
      const r = s.run(...(args as never[]));
      return { results: [], meta: { changes: Number(r.changes) } };
    },
    async run() {
      return this.exec();
    },
    async all<T>() {
      return this.exec() as D1Result<T>;
    },
  });
  return {
    raw,
    prepare: (sql) => stmt(sql),
    async batch(list) {
      raw.exec('BEGIN');
      try {
        const out = list.map((s) => (s as unknown as { exec(): D1Result }).exec());
        raw.exec('COMMIT');
        return out;
      } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
      }
    },
  };
}
