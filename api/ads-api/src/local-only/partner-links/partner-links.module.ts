import { Controller, Get, Module } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

/** Phase 1 of PLAN-0217: an empty route that proves the lock. */
@ApiTags('Partner links')
@Controller('partner-links')
export class PartnerLinksController {
  @Get('status')
  @ApiOperation({ summary: 'Shows that partner links are running locally' })
  status() {
    return { status: 'success', data: { localOnly: true } };
  }
}

@Module({ controllers: [PartnerLinksController] })
export class PartnerLinksModule {}
