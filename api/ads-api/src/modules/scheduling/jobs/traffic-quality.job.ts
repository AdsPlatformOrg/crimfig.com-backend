import { Inject, Injectable } from '@nestjs/common';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type * as schema from '@crimfig/database/schema';
import { DATABASE_TOKEN } from '../../database/database.module';
import { recordPublisherTrafficQualityObservations } from '../../../publisher-traffic-quality-observer';
import { recoverTrustScores } from '../../delivery/trust-score';
import type { CronExecutionContext, CronJobHandler, CronJobResult } from '../cron-job-registry';

@Injectable()
export class TrafficQualityJob implements CronJobHandler {
  readonly jobKey = 'ads.traffic.quality';

  constructor(
    @Inject(DATABASE_TOKEN)
    private readonly db: NodePgDatabase<typeof schema>,
  ) {}

  async execute(context: CronExecutionContext): Promise<CronJobResult> {
    await context.assertLeaseOwnership();
    const endAt = context.triggerTime ?? new Date();
    const hold = context.mode === 'ACTIVE';
    const observation = await recordPublisherTrafficQualityObservations(this.db as any, { endAt, hold });
    const trustScoresRecovered = hold ? await recoverTrustScores(this.db) : 0;

    const checkpoint = {
      lastObservedUntil: endAt.toISOString(),
      assessedCohorts: observation.assessedCohorts,
      flagged: observation.flagged,
      heldClicks: observation.heldClicks,
      trustScoresRecovered,
      mode: context.mode,
    };
    await context.saveCheckpoint(checkpoint);

    return {
      processedCount: observation.assessedCohorts,
      checkpoint,
      summary: {
        mode: context.mode,
        assessedCohorts: observation.assessedCohorts,
        flagged: observation.flagged,
        heldClicks: observation.heldClicks,
        trustScoresRecovered,
      },
    };
  }
}

