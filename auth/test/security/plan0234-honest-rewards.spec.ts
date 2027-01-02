import { AdvertiserMilestonesService } from '../../../api/ads-api/src/modules/advertiser-milestones/advertiser-milestones.service';
import { readMilestoneEvidence } from '../../../api/ads-api/src/modules/advertiser-milestones/milestone-evidence';
import { CfigService } from '../../../api/ads-api/src/modules/cfig/cfig.service';
import { RewardsController } from '../../../api/billing-api/src/modules/rewards/rewards.controller';
import { PgDialect } from 'drizzle-orm/pg-core';

jest.mock('../../../api/ads-api/src/modules/advertiser-milestones/milestone-evidence', () => ({ readMilestoneEvidence: jest.fn() }));
const id = '00000000-0000-4000-8000-000000000001';
const text = (query: any) => new PgDialect().sqlToQuery(query).sql;
const chain = (result: any[]): any => {
  const step: any = Promise.resolve(result);
  for (const name of ['from', 'where', 'orderBy', 'limit']) step[name] = () => step;
  return step;
};

describe('PLAN-0234 phase 1: what a user is never sent', () => {
  it('keeps the pot balance and the cost of each reward from advertisers', async () => {
    (readMilestoneEvidence as jest.Mock).mockResolvedValue({
      totalCampaigns: 1, fundingVerified: true, tenureMonths: 0, complianceClean: true,
      campaigns: [{ id: 'one', completed: true, eligible: true, clearedSpendCents: 500 }],
    });
    const db: any = {
      select: () => chain([]),
      execute: async (query: any) => {
        const sql = text(query);
        if (sql.includes('program_feature_switches')) return { rows: [{ key: 'x', enabled: true, is_locked_off: false }] };
        if (sql.includes('advertiser_promo_budget')) return { rows: [{ remaining_promo_budget_cents: 4321 }] };
        return { rows: [] };
      },
    };
    db.transaction = (work: any) => work(db);
    const answer = JSON.stringify(await new AdvertiserMilestonesService(db).getAdvertiserAchievements(id));
    expect(answer).toContain('A1_FIRST_CAMPAIGN');
    expect(answer).not.toMatch(/4321|promotionalReserve|maxPromoterEarnings|reserve_pacing/);
  });

  const cfig = (started: boolean) => new CfigService({
    execute: async (query: any) => {
      const sql = text(query);
      if (sql.includes('program_feature_switches')) return { rows: [{ enabled: true }] };
      if (sql.includes('cfig_finalizations')) return { rows: [{ started }] };
      if (sql.includes('event_id')) return { rows: [{ id, kind: 'reject', reason: 'Private staff note' }] };
      return { rows: [{ pending: '0', available: '0', invalid: '0', converted: '0' }] };
    },
  } as any);

  it('keeps budgets and funding notes from publishers, and shows them to Platform Admin', async () => {
    const own = await cfig(false).balances(id);
    expect(JSON.stringify(own)).not.toMatch(/Budget|maxOutstanding|fund/i);
    expect(own).toMatchObject({ earningStarted: false, housePolicy: { impressionsPerCfig: 5000, clicksPerCfig: 25 } });
    expect(await cfig(true).balances(id)).toMatchObject({ earningStarted: true });
    expect(await cfig(false).balances()).toMatchObject({ housePolicy: { monthlyBudgetUsdCents: 5000 } });
  });

  it('keeps the staff reason out of a publisher history, and in the admin one', async () => {
    const own = await cfig(true).history(id, 1);
    expect(own.items).toEqual([{ id, kind: 'reject' }]);
    expect((await cfig(true).history(undefined, 1)).items[0].reason).toBe('Private staff note');
  });

  it.each([true, false])('says points have started only when an approved amount can pay them (%s)', async started => {
    const db: any = {
      select: () => chain([]),
      execute: async (query: any) => ({ rows: [text(query).includes('reward_program_allocations') ? { started } : { enabled: true }] }),
    };
    const points = { getOrCreateUserBalance: async () => ({ availablePoints: 0, pendingPoints: 0, reservedPoints: 0 }) };
    const controller = new (RewardsController as any)(db, points);
    expect(await controller.getMyRewards({ user: { sub: id } })).toMatchObject({ earningStarted: started });
  });
});
