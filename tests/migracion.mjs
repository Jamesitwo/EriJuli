// Una base creada con la versión anterior (una sola cuenta de Gmail por persona) se actualiza sin perder datos.
// Uso:  npm run test:migracion
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = mkdtempSync(path.join(tmpdir(), 'erijuli-mig-'));
const DB = path.join(TMP, 'vieja.db');
let pass = 0, fail = 0; const fails = [];
const ok = (c, n, x = '') => { if (c) pass++; else { fail++; fails.push(n + (x ? ' → ' + x : '')); } };

// 1. Base "vieja": el esquema completo, pero gmail_connections con user_id UNIQUE y las columnas de la revisión automática
{
  const d = new DatabaseSync(DB);
  const schema = readFileSync(path.join(ROOT, 'src/schema.sql'), 'utf8')
    .replace(/CREATE TABLE IF NOT EXISTS gmail_connections \([\s\S]*?\);/, `CREATE TABLE IF NOT EXISTS gmail_connections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL DEFAULT '',
  access_token TEXT NOT NULL DEFAULT '',
  refresh_token TEXT NOT NULL DEFAULT '',
  token_expiry INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  auto_minutes INTEGER NOT NULL DEFAULT 30,
  last_sync_at TEXT,
  last_sync_error TEXT NOT NULL DEFAULT ''
);`);
  d.exec(schema);
  d.prepare("INSERT INTO users (email, password_hash) VALUES ('vieja@erijuli.co', 'x')").run();
  d.prepare("INSERT INTO gmail_connections (user_id, email, access_token, refresh_token, token_expiry, auto_minutes, last_sync_at) VALUES (1, 'juan@gmail.com', 'a', 'r', 5, 60, '2026-11-30 10:00:00')").run();
  d.close();
}

// 2. Arranca la app sobre esa base (corre las migraciones)
const r = spawnSync(process.execPath, ['--no-warnings', '-e', "require('./src/db'); console.log('ok')"], { cwd: ROOT, env: { ...process.env, DATABASE_PATH: DB }, encoding: 'utf8' });
ok(r.status === 0 && /ok/.test(r.stdout), 'La app arranca sobre una base de la versión anterior', r.stderr);

// 3. Revisa el resultado
{
  const d = new DatabaseSync(DB);
  const sql = d.prepare("SELECT sql FROM sqlite_master WHERE name = 'gmail_connections'").get().sql;
  ok(!/user_id INTEGER NOT NULL UNIQUE/.test(sql) && /UNIQUE \(user_id, email\)/.test(sql), 'gmail_connections ahora admite varias cuentas', sql);
  const row = d.prepare('SELECT * FROM gmail_connections WHERE user_id = 1').get();
  ok(row && row.email === 'juan@gmail.com' && row.access_token === 'a' && row.auto_minutes === 60 && row.last_sync_at === '2026-11-30 10:00:00', 'La cuenta conectada y su configuración se conservan', JSON.stringify(row));
  d.prepare("INSERT INTO gmail_connections (user_id, email) VALUES (1, 'otra@gmail.com')").run();
  ok(d.prepare('SELECT COUNT(*) n FROM gmail_connections WHERE user_id = 1').get().n === 2, 'Se puede agregar una segunda cuenta');
  let dup = false; try { d.prepare("INSERT INTO gmail_connections (user_id, email) VALUES (1, 'otra@gmail.com')").run(); } catch { dup = true; }
  ok(dup, 'La misma cuenta no se repite');
  ok(d.prepare("SELECT 1 FROM pragma_table_info('processed_emails') WHERE name = 'connection_id'").get(), 'Los correos procesados recuerdan su cuenta');
  d.close();
}
// 4. Volver a arrancar no rompe nada (las migraciones son idempotentes)
const r2 = spawnSync(process.execPath, ['--no-warnings', '-e', "require('./src/db'); console.log('ok')"], { cwd: ROOT, env: { ...process.env, DATABASE_PATH: DB }, encoding: 'utf8' });
ok(r2.status === 0, 'Arrancar de nuevo no repite la migración', r2.stderr);

try { rmSync(TMP, { recursive: true, force: true }); } catch { /* temporal */ }
console.log(`\nEriJuli · actualización de la base\n  Correctas: ${pass}\n  Fallas:    ${fail}`);
fails.forEach((x) => console.log('  ✗ ' + x));
process.exit(fail ? 1 : 0);
