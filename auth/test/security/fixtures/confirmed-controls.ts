import { sql } from 'drizzle-orm';
import { moneyActionDigest, type MoneyActionKind } from '@crimfig/shared';
import { ProgramControlsService } from '../../../../api/ads-api/src/modules/advertiser-milestones/program-controls.service';

/** Saves the confirmation an administrator's authenticator would create. PLAN-0191 tests cover the real code check. */
export async function confirmAction(db: any, actorId: string, requestId: string, kind: MoneyActionKind, details: any) {
  await db.execute(sql`INSERT INTO admin_action_confirmations(request_id,user_id,kind,digest,expires_at)
    VALUES(${requestId}::uuid,${actorId}::uuid,${kind},${moneyActionDigest(kind, details)},clock_timestamp()+interval '5 minutes')`);
}
/** The real service, called by a super admin who confirms every action. */
export class ConfirmedControls extends ProgramControlsService {
  constructor(private readonly testDb: any) { super(testDb); }
  async toggleSwitch(actorId: string, key: string, input: any) {
    if (input.enabled) await confirmAction(this.testDb, actorId, input.requestId, 'switch_on', { key, ...input });
    return super.toggleSwitch(actorId, key, input, true);
  }
  async transferBetweenReserves(actorId: string, input: any) {
    await confirmAction(this.testDb, actorId, input.requestId, 'reserve_transfer', input);
    return super.transferBetweenReserves(actorId, input);
  }
  async recordManualCommitment(actorId: string, input: any) {
    await confirmAction(this.testDb, actorId, input.requestId, 'seed_commitment', input);
    return super.recordManualCommitment(actorId, input);
  }
  async recordOperatingProceeds(actorId: string, input: any) {
    await confirmAction(this.testDb, actorId, input.requestId, 'operating_proceeds', input);
    return super.recordOperatingProceeds(actorId, input);
  }
}
