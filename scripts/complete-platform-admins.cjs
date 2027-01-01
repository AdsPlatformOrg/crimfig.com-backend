/* global require, process, console, __dirname */
// PLAN-0224. Gives the missing parts to people who have only part of Platform Admin (decided by JED, 2027-01-01).
//   node scripts/complete-platform-admins.cjs            counts only, saves nothing
//   node scripts/complete-platform-admins.cjs --apply    saves. Run it only after the PLAN-0224 backend is live
//   node scripts/complete-platform-admins.cjs --undo     removes what --apply added. Run it before going back to the old backend
// It never gives Manage admin access or Approve withdrawals, and never prints names, IDs or the database address.
const { createRequire } = require("node:module");
const path = require("node:path");
const load = createRequire(path.resolve(__dirname, "../database/package.json"));
const { Client } = load("pg");
const SOURCE = "plan0224-completion";
const PARTS = [["super_admin", "ads"], ["super_admin", "billing"], ["platform_admin", "auth"]];
const live = "g.state='active' AND g.valid_from<=clock_timestamp() AND (g.expires_at IS NULL OR g.expires_at>clock_timestamp())";

async function emails(client, user, kind, run) {
  for (const [audience, to] of [["account", user], ["security", null]])
    await client.query(
      "INSERT INTO security_email_outbox(event_key,kind,user_id,detail) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [`admin-access:${SOURCE}:${run}:${user}:${audience}`, kind, to, JSON.stringify({ access: "Platform Admin", audience })],
    );
}
async function complete(client, apply) {
  const stats = { completed: 0, alreadyComplete: 0, skippedWithdrawalsWithoutBilling: 0, skippedRemovedBefore: 0 };
  const { rows: people } = await client.query(
    `SELECT g.user_id,min(g.expires_at) AS ends FROM platform_user_role_grants g JOIN users u ON u.id=g.user_id
     WHERE u.status='ACTIVE' AND ${live} AND ((g.role_key='super_admin' AND g.scope IN ('ads','billing','auth')) OR (g.role_key='platform_admin' AND g.scope='auth'))
     GROUP BY g.user_id ORDER BY g.user_id`,
  );
  for (const { user_id: user, ends } of people) {
    const { rows: all } = await client.query(
      `SELECT g.role_key,g.scope,(${live}) AS live FROM platform_user_role_grants g WHERE g.user_id=$1 AND g.role_key IN ('super_admin','platform_admin') FOR UPDATE`,
      [user],
    );
    const has = (role, scope) => all.some((g) => g.live && g.role_key === role && g.scope === scope);
    const missing = PARTS.filter(([role, scope]) => !has(role, scope));
    if (!missing.length) { stats.alreadyComplete++; continue; }
    // Approving withdrawals needs both, so adding Billing would quietly switch on a money power.
    if (has("super_admin", "auth_finance") && !has("super_admin", "billing")) { stats.skippedWithdrawalsWithoutBilling++; continue; }
    // A part that was removed or ended was taken away on purpose.
    if (missing.some(([role, scope]) => all.some((g) => g.role_key === role && g.scope === scope)) ||
      (!has("super_admin", "auth") && all.some((g) => g.role_key === "super_admin" && g.scope === "auth"))) { stats.skippedRemovedBefore++; continue; }
    stats.completed++;
    if (!apply) continue;
    for (const [role, scope] of missing) {
      const { rows: [grant] } = await client.query(
        "INSERT INTO platform_user_role_grants(user_id,role_key,scope,state,expires_at,source) VALUES($1,$2,$3,'active',$4,$5) RETURNING version,expires_at",
        [user, role, scope, ends, SOURCE],
      );
      await client.query(
        "INSERT INTO platform_role_audit(target_user_id,role_key,scope,action,reason,after_state,source) VALUES($1,$2,$3,'completed','Completed automatically, PLAN-0224',$4,$5)",
        [user, role, scope, JSON.stringify({ state: "active", version: grant.version, expiresAt: grant.expires_at }), SOURCE],
      );
    }
    // Someone with Ads and Billing and the strong Accounts role sees no difference, so no email.
    if (missing.some(([role]) => role === "super_admin") || !has("super_admin", "auth")) await emails(client, user, "admin_access_given", "given");
  }
  return stats;
}
async function undo(client) {
  // A row that an admin changed later has another source and stays.
  const { rows } = await client.query(
    "UPDATE platform_user_role_grants SET state='revoked',version=version+1,updated_at=clock_timestamp() WHERE source=$1 AND state='active' RETURNING user_id,role_key,scope",
    [SOURCE],
  );
  for (const row of rows)
    await client.query(
      "INSERT INTO platform_role_audit(target_user_id,role_key,scope,action,reason,after_state,source) VALUES($1,$2,$3,'completion undone','Automatic completion undone, PLAN-0224','{\"state\":\"revoked\"}',$4)",
      [row.user_id, row.role_key, row.scope, SOURCE],
    );
  for (const user of new Set(rows.map((row) => row.user_id))) await emails(client, user, "admin_access_removed", "undone");
  return { removedRows: rows.length };
}
(async () => {
  const mode = process.argv[2] ?? "";
  if (!process.env.DATABASE_URL || !["", "--apply", "--undo"].includes(mode) || process.argv.length > 3)
    throw Error("DATABASE_URL and at most one of --apply or --undo are needed");
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DB_SSL === "true" ? { rejectUnauthorized: true } : false,
    connectionTimeoutMillis: 8000, statement_timeout: 10000, application_name: "plan0224-completion",
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('platform-role-administration',0))");
    const stats = mode === "--undo" ? await undo(client) : await complete(client, mode === "--apply");
    await client.query(mode ? "COMMIT" : "ROLLBACK");
    console.log(JSON.stringify({ saved: Boolean(mode), ...stats }));
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
})().catch((error) => {
  console.error("Nothing was changed. " + (error.code ? "Database error " + error.code : error.message));
  process.exit(1);
});
