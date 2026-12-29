import { sql } from 'drizzle-orm';

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
/** PLAN-0190: scores move only after a person decides. Delivery stops paid ads below 40. */
export const TRUST_SCORE = { start: 70, rejectedWebsite: -20, rejectedPromoter: -10, recovery: 10, recoveryDays: 30 } as const;
const tables = { website: sql`ads_promoter_websites`, promoter: sql`ads_promoters` } as const;
export type TrustEntity = keyof typeof tables;

/** Changes a score and writes its history. The same request can change an entity only once. */
export async function changeTrustScore(tx: any, change: {
  entity: TrustEntity; id: string; delta: number; requestId: string; reason: string; actorId: string | null; max?: number;
}): Promise<void> {
  const table = tables[change.entity];
  const [current] = rowsOf(await tx.execute(sql`SELECT trust_score FROM ${table} WHERE id = ${change.id}::uuid FOR UPDATE`));
  if (!current) return;
  const from = Number(current.trust_score);
  const to = Math.max(0, Math.min(change.max ?? 100, from + change.delta));
  const history = rowsOf(await tx.execute(sql`INSERT INTO ads_supply_state_history
      (entity_type, entity_id, dimension, from_state, to_state, actor_id, actor_role, reason, request_id)
    VALUES (${change.entity}, ${change.id}::uuid, 'trust_score', ${String(from)}, ${String(to)}, ${change.actorId}::uuid,
      ${change.actorId ? 'ads_admin' : 'system'}, ${change.reason}, ${change.requestId}::uuid)
    ON CONFLICT DO NOTHING RETURNING id`));
  if (history.length && to !== from) await tx.execute(sql`UPDATE ${table} SET trust_score = ${to}, updated_at = now() WHERE id = ${change.id}::uuid`);
}

/** Gives back exactly what an earlier decision took away. */
export async function restoreTrustScore(tx: any, decisionId: string, requestId: string, actorId: string, reason: string): Promise<void> {
  const taken = rowsOf(await tx.execute(sql`SELECT entity_type, entity_id, from_state::int - to_state::int AS points
    FROM ads_supply_state_history WHERE dimension = 'trust_score' AND request_id = ${decisionId}::uuid ORDER BY entity_type DESC`));
  for (const row of taken) {
    await changeTrustScore(tx, { entity: row.entity_type, id: row.entity_id, delta: Number(row.points), max: TRUST_SCORE.start, requestId, actorId, reason });
  }
}

/** A lowered score rises slowly while no new case is confirmed, so a restricted website is not stuck forever. */
export async function recoverTrustScores(db: any): Promise<number> {
  let recovered = 0;
  for (const entity of ['website', 'promoter'] as const) {
    const due = rowsOf(await db.execute(sql`SELECT e.id FROM ${tables[entity]} e
      WHERE e.trust_score < ${TRUST_SCORE.start} AND (SELECT max(h.created_at) FROM ads_supply_state_history h
        WHERE h.entity_type = ${entity} AND h.entity_id = e.id AND h.dimension = 'trust_score') < now() - make_interval(days => ${TRUST_SCORE.recoveryDays})
      ORDER BY e.id LIMIT 100`));
    for (const row of due) {
      await db.transaction(async (tx: any) => {
        // Recheck under the lock: another worker may have just recovered it.
        const [still] = rowsOf(await tx.execute(sql`SELECT e.id FROM ${tables[entity]} e WHERE e.id = ${row.id}::uuid AND e.trust_score < ${TRUST_SCORE.start} FOR UPDATE`));
        const [last] = rowsOf(await tx.execute(sql`SELECT max(created_at) < now() - make_interval(days => ${TRUST_SCORE.recoveryDays}) AS due, gen_random_uuid() AS request_id
          FROM ads_supply_state_history WHERE entity_type = ${entity} AND entity_id = ${row.id}::uuid AND dimension = 'trust_score'`));
        if (!still || !last?.due) return;
        await changeTrustScore(tx, { entity, id: row.id, delta: TRUST_SCORE.recovery, max: TRUST_SCORE.start, requestId: last.request_id, actorId: null, reason: '30 days without a new case' });
        recovered += 1;
      });
    }
  }
  return recovered;
}
