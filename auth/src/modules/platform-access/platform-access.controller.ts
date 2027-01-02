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
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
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
import { SkipThrottle, Throttle, ThrottlerGuard } from "@nestjs/throttler";
import { JwtAuthGuard } from "../../guards/jwt-auth.guard";
import { ACCESS_CHOICES, type AccessChoice } from "@crimfig/database/schema";
import { PlatformAccessService } from "./platform-access.service";
import { ActionConfirmationService } from "./action-confirmation.service";
import { ApprovalComputersService } from "./approval-computers.service";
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
const CHOICES = Object.keys(ACCESS_CHOICES) as AccessChoice[];
class AccessChangeDto {
  @IsUUID() requestId!: string;
  @IsUUID() targetUserId!: string;
  @IsIn(["grant", "revoke"]) action!: "grant" | "revoke";
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(CHOICES.length) @ArrayUnique() @IsIn(CHOICES, { each: true }) choices!: AccessChoice[];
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
class ComputerRequestDto {
  @IsUUID() requestId!: string;
  @IsString() @MaxLength(200) publicKey!: string;
  @IsString() @Length(86, 86) signature!: string;
}
class ComputerDecisionDto {
  @IsIn(["approve", "refuse"]) decision!: "approve" | "refuse";
  @IsOptional() @IsString() @Length(6, 6) code?: string;
  @IsOptional() @IsString() @MaxLength(20) keyIdEnding?: string;
}
class ComputerRemovalDto {
  @IsOptional() @IsString() @Length(6, 6) code?: string;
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
    private readonly computers: ApprovalComputersService,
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
  @Get("approval-computers")
  @Header("Cache-Control", "no-store")
  async approvalComputers(@Req() req: any) {
    return {
      status: "success",
      data: await this.computers.list(req.user.sub),
    };
  }
  @Post("approval-computers")
  @Header("Cache-Control", "no-store")
  @Throttle({
    short: { limit: 3, ttl: 60000 },
    medium: { limit: 6, ttl: 60000 },
  })
  async requestComputer(@Req() req: any, @Body() body: ComputerRequestDto) {
    return {
      status: "success",
      data: await this.computers.request(req.user.sub, body),
    };
  }
  @Post("approval-computers/:id/decision")
  @Header("Cache-Control", "no-store")
  @Throttle({
    short: { limit: 3, ttl: 60000 },
    medium: { limit: 6, ttl: 60000 },
  })
  async decideComputer(
    @Req() req: any,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() body: ComputerDecisionDto,
  ) {
    return {
      status: "success",
      data: await this.computers.decide(req.user.sub, id, body),
    };
  }
  @Post("approval-computers/:id/cancel")
  @Header("Cache-Control", "no-store")
  @Throttle({
    short: { limit: 3, ttl: 60000 },
    medium: { limit: 6, ttl: 60000 },
  })
  async cancelComputer(
    @Req() req: any,
    @Param("id", new ParseUUIDPipe()) id: string,
  ) {
    return {
      status: "success",
      data: await this.computers.cancel(req.user.sub, id),
    };
  }
  @Post("approval-computers/:id/removal")
  @Header("Cache-Control", "no-store")
  @Throttle({
    short: { limit: 3, ttl: 60000 },
    medium: { limit: 6, ttl: 60000 },
  })
  async removeComputer(
    @Req() req: any,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() body: ComputerRemovalDto,
  ) {
    return {
      status: "success",
      data: await this.computers.remove(req.user.sub, id, body.code),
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
  /** Every page load in all three apps asks this. The limits count everyone behind one address together, so they would block the menus. */
  @Get("me")
  @SkipThrottle({ short: true, medium: true })
  @Header("Cache-Control", "private, no-store")
  async me(@Req() req: any) {
    return { status: "success", data: await this.access.me(req.user.sub) };
  }
  @Get("accounts")
  @Header("Cache-Control", "no-store")
  async accounts(@Req() req: any, @Query("search") search?: string) {
    return {
      status: "success",
      data: await this.access.findAccounts(req.user.sub, search),
    };
  }
  @Post("changes")
  @Header("Cache-Control", "no-store")
  @Throttle({
    short: { limit: 3, ttl: 60000 },
    medium: { limit: 6, ttl: 60000 },
  })
  async change(@Req() req: any, @Body() body: AccessChangeDto) {
    return {
      status: "success",
      data: await this.access.change(req.user.sub, body),
    };
  }
  @Post("changes/:id/decision")
  @Header("Cache-Control", "no-store")
  @Throttle({
    short: { limit: 3, ttl: 60000 },
    medium: { limit: 6, ttl: 60000 },
  })
  async decideChange(
    @Req() req: any,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() body: DecisionDto,
  ) {
    return {
      status: "success",
      data: await this.access.decideChange(req.user.sub, id, body),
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
