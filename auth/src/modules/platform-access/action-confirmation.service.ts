import { BadRequestException, ConflictException, Injectable } from "@nestjs/common";
import { sql } from "drizzle-orm";
import {
  MONEY_ACTION_POLICY,
  moneyActionDigest,
  type MoneyActionDetails,
  type MoneyActionKind,
} from "@crimfig/shared";
import { MfaService } from "../mfa/mfa.service";

const rows = (r: any): any[] => r.rows ?? r;

/** PLAN-0191. One authenticator code confirms one exact money action. The Ads API uses the saved confirmation once. */
@Injectable()
export class ActionConfirmationService {
  constructor(private readonly mfa: MfaService) {}

  async status(userId: string) {
    const { totpConfigured, enrollmentAvailable, adminActionsFrom } = await this.mfa.getMfaStatus(userId);
    const ready = !!adminActionsFrom && Date.parse(adminActionsFrom) <= Date.now();
    return {
      authenticator: !totpConfigured ? (enrollmentAvailable ? "missing" : "not_allowed") : ready ? "ready" : "waiting",
      readyFrom: adminActionsFrom,
    };
  }

  async confirm(
    userId: string,
    input: { requestId: string; kind: MoneyActionKind; details: MoneyActionDetails; code: string },
  ) {
    const digest = moneyActionDigest(input.kind, input.details);
    if (!digest) throw new BadRequestException("The action details are not valid");
    const saved = await this.mfa.confirmMoneyAction(userId, input.code, async (tx) => {
      // Confirming again replaces an unused confirmation, for example after it expired.
      const [row] = rows(
        await tx.execute(sql`INSERT INTO admin_action_confirmations AS c (request_id,user_id,kind,digest,created_at,expires_at)
          VALUES (${input.requestId}::uuid,${userId}::uuid,${input.kind},${digest},clock_timestamp(),clock_timestamp()+make_interval(mins=>${MONEY_ACTION_POLICY.confirmationMinutes}))
          ON CONFLICT (request_id) DO UPDATE SET kind=EXCLUDED.kind,digest=EXCLUDED.digest,created_at=EXCLUDED.created_at,expires_at=EXCLUDED.expires_at
          WHERE c.user_id=EXCLUDED.user_id AND c.used_at IS NULL RETURNING c.request_id,c.expires_at`),
      );
      return { row };
    });
    if (!saved.row) throw new ConflictException("This request was already used. Start the action again.");
    return { requestId: saved.row.request_id, expiresAt: new Date(saved.row.expires_at).toISOString() };
  }
}
