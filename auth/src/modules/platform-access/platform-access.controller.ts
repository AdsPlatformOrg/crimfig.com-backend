import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import {
  IsIn,
  IsISO8601,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  MaxLength,
  MinLength,
} from "class-validator";
import { Throttle, ThrottlerGuard } from "@nestjs/throttler";
import { JwtAuthGuard } from "../../guards/jwt-auth.guard";
import { PlatformAccessService } from "./platform-access.service";
import { ActionConfirmationService } from "./action-confirmation.service";
import {
  MONEY_ACTION_KINDS,
  type MoneyActionDetails,
  type MoneyActionKind,
} from "@crimfig/shared";
class ProposalDto {
  @IsUUID() requestId!: string;
  @IsUUID() targetUserId!: string;
  @IsString() @MaxLength(60) roleKey!: string;
  @IsIn(["ads", "auth", "billing", "auth_finance"]) scope!:
    "ads" | "auth" | "billing" | "auth_finance";
  @IsIn(["grant", "revoke"]) action!: "grant" | "revoke";
  @IsString() @MinLength(3) @MaxLength(500) reason!: string;
  @IsOptional() @IsISO8601() grantExpiresAt?: string;
  @IsString() @Length(6, 6) code!: string;
}
class DecisionDto {
  @IsIn(["approve", "reject"]) decision!: "approve" | "reject";
  @IsString() @Length(6, 6) code!: string;
}
class ActionConfirmationDto {
  @IsUUID() requestId!: string;
  @IsIn(MONEY_ACTION_KINDS) kind!: MoneyActionKind;
  @IsObject() details!: MoneyActionDetails;
  @IsString() @Length(6, 6) code!: string;
}
class MfaResetDecisionDto extends DecisionDto {
  @IsString() @MinLength(3) @MaxLength(500) reason!: string;
}
@ApiTags("Platform access")
@Controller({ path: "auth/platform-access", version: "1" })
@UseGuards(JwtAuthGuard, ThrottlerGuard)
export class PlatformAccessController {
  constructor(
    private readonly access: PlatformAccessService,
    private readonly confirmations: ActionConfirmationService,
  ) {}
  @Get("action-confirmations/status")
  @Header("Cache-Control", "no-store")
  async confirmationStatus(@Req() req: any) {
    return {
      status: "success",
      data: await this.confirmations.status(req.user.sub),
    };
  }
  @Post("action-confirmations")
  @Header("Cache-Control", "no-store")
  @Throttle({
    short: { limit: 3, ttl: 60000 },
    medium: { limit: 6, ttl: 60000 },
  })
  async confirmAction(@Req() req: any, @Body() body: ActionConfirmationDto) {
    return {
      status: "success",
      data: await this.confirmations.confirm(req.user.sub, body),
    };
  }
  @Get()
  @Header("Cache-Control", "no-store")
  async overview(@Req() req: any) {
    return {
      status: "success",
      data: await this.access.overview(req.user.sub),
    };
  }
  @Get("accounts")
  @Header("Cache-Control", "no-store")
  async accounts(@Req() req: any, @Query("search") search?: string) {
    return {
      status: "success",
      data: await this.access.findAccounts(req.user.sub, search),
    };
  }
  @Post("proposals")
  @Header("Cache-Control", "no-store")
  @Throttle({
    short: { limit: 3, ttl: 60000 },
    medium: { limit: 6, ttl: 60000 },
  })
  async propose(@Req() req: any, @Body() body: ProposalDto) {
    return {
      status: "success",
      data: await this.access.propose(req.user.sub, body),
    };
  }
  @Post("proposals/:id/decision")
  @Header("Cache-Control", "no-store")
  @Throttle({
    short: { limit: 3, ttl: 60000 },
    medium: { limit: 6, ttl: 60000 },
  })
  async decide(
    @Req() req: any,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() body: DecisionDto,
  ) {
    return {
      status: "success",
      data: await this.access.decide(req.user.sub, id, body),
    };
  }
  @Get("mfa-resets")
  @Header("Cache-Control", "no-store")
  async mfaResets(@Req() req: any) {
    return {
      status: "success",
      data: await this.access.mfaResets(req.user.sub),
    };
  }
  @Post("mfa-resets/:id/decision")
  @Header("Cache-Control", "no-store")
  @Throttle({
    short: { limit: 3, ttl: 60000 },
    medium: { limit: 6, ttl: 60000 },
  })
  async decideMfaReset(
    @Req() req: any,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() body: MfaResetDecisionDto,
  ) {
    return {
      status: "success",
      data: await this.access.decideMfaReset(req.user.sub, id, body),
    };
  }
}
