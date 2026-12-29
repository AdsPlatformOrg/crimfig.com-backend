import { Controller, Get, Header, Headers, UnauthorizedException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '@crimfig/shared';
import { timingSafeEqual } from 'crypto';

/** Tells the Ads API which account IDs this service is running with. Only these three keys, never other settings. */
@ApiTags('Internal Ecosystem')
@Public()
@Controller('ecosystem/admin-env-keys')
export class AdminEnvKeysController {
  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Internal: account IDs on the Billing env keys that name admins' })
  read(@Headers('x-internal-key') key: string) {
    const expected = process.env.INTERNAL_ECOSYSTEM_KEY;
    if (!expected || typeof key !== 'string' || Buffer.byteLength(key) !== Buffer.byteLength(expected) ||
        !timingSafeEqual(Buffer.from(key), Buffer.from(expected))) {
      throw new UnauthorizedException('Internal authorization required');
    }
    const worker = process.env.BILLING_REWARDS_WORKER_OPERATOR_ID;
    return {
      status: 'success',
      data: {
        // Both lists are checked when the service starts, so they always parse here.
        BILLING_SETTLEMENT_OPERATOR_IDS: JSON.parse(process.env.BILLING_SETTLEMENT_OPERATOR_IDS || '[]'),
        BILLING_REFUND_OPERATOR_IDS: JSON.parse(process.env.BILLING_REFUND_OPERATOR_IDS || '[]'),
        BILLING_REWARDS_WORKER_OPERATOR_ID: worker ? [worker] : [],
      },
    };
  }
}
