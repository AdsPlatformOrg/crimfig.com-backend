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
