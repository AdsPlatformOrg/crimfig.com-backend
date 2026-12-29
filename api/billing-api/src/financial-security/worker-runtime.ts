import { createServer } from 'http';
import { Pool } from 'pg';

export function requiredSetting(name: string): string { const value = process.env[name]; if (!value) throw new Error(`Missing ${name}`); return value; }

/** Refuses to run with an administrator login or with any permission this process must not have. */
export async function assertLimitedRole(pool: Pool, forbidden: ReadonlyArray<readonly [table: string, privileges: string]>) {
  const role = (await pool.query('SELECT rolsuper,rolcreaterole,rolcreatedb,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0];
  if (!role || Object.values(role).some(Boolean)) throw new Error('Privileged runtime role rejected');
  for (const [table, privileges] of forbidden) {
    // A column grant such as UPDATE(state) also counts as write access.
    const { rows } = await pool.query(`SELECT has_table_privilege(current_user,$1,$2) OR
      has_any_column_privilege(current_user,$1,'INSERT,UPDATE') AS allowed`, [table, privileges]);
    if (rows[0]?.allowed !== false) throw new Error(`Unexpected write permission on ${table}`);
  }
}

export interface WorkerTask { name: string; everyMs: number; run: () => Promise<unknown> }
/** Each task runs on its own timer, one run at a time, so one failing task never stops another. Health needs all of them. */
export function startWorker(service: string, tasks: WorkerTask[], close: () => Promise<unknown>) {
  const lastSuccess = new Map(tasks.map(task => [task.name, 0])), running = new Set<string>();
  let stopped = false;
  const run = async (task: WorkerTask) => {
    if (running.has(task.name) || stopped) return;
    running.add(task.name);
    try { await task.run(); lastSuccess.set(task.name, Date.now()); } catch { console.error(`${service} ${task.name} failed; withdrawals stay held until it recovers.`); }
    finally { running.delete(task.name); }
  };
  const timers = tasks.map(task => { void run(task); return setInterval(() => void run(task), task.everyMs); });
  const server = createServer((req, res) => {
    const failing = tasks.filter(task => Date.now() - lastSuccess.get(task.name)! >= 45_000).map(task => task.name);
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Type', 'application/json');
    if (req.method !== 'GET' || req.url !== '/api/v1/health') { res.writeHead(404).end('{}'); return; }
    res.writeHead(failing.length ? 503 : 200).end(JSON.stringify({ status: failing.length ? 'unavailable' : 'ok', service, failing }));
  });
  const port = Number(process.env.FINANCIAL_AUTHORITY_PORT || process.env.PORT || 4102);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid worker port');
  server.listen(port, process.env.FINANCIAL_AUTHORITY_BIND_ADDRESS || '127.0.0.1');
  server.on('close', () => { stopped = true; timers.forEach(clearInterval); void close(); });
  return server;
}
