import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  IsBoolean,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';
import { AdsRoles } from '../security/ads-staff-grants';
import { ProgramControlsService } from './program-controls.service';

class ToggleSwitchDto {
  @IsBoolean() enabled: boolean;
  @IsString() @MinLength(3) @MaxLength(500) reason: string;
  @IsUUID() requestId: string;
}

@ApiTags('Admin Rewards Controls & Reserves')
@AdsRoles('super_admin', 'ads_finance')
@Controller('admin/rewards/controls')
export class AdminRewardsControlsController {
  constructor(private readonly controls: ProgramControlsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Get program switches, all reserves, transfer history, and silent safety alerts' })
  async overview(@Req() req: any) {
    const isSuperAdmin =
      Array.isArray(req?.platformRoles) && req.platformRoles.includes('super_admin');
    return { status: 'success', data: await this.controls.getAdminOverview(isSuperAdmin) };
  }

  @Post('switches/:key')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Enable or disable an audited program switch' })
  async toggleSwitch(
    @Req() req: any,
    @Param('key') key: string,
    @Body() body: ToggleSwitchDto,
  ) {
    return {
      status: 'success',
      data: await this.controls.toggleSwitch(
        req.user.sub, key, body, Array.isArray(req?.platformRoles) && req.platformRoles.includes('super_admin')),
    };
  }

  @Post('alerts/:id/acknowledge')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Acknowledge a silent platform safety alert' })
  async acknowledgeAlert(
    @Req() req: any,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return {
      status: 'success',
      data: await this.controls.acknowledgeAlert(req.user.sub, id),
    };
  }
}
