import { Controller, Get, Header } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AdsRoles } from '../security/ads-staff-grants';
import { AdminEnvKeysService } from './admin-env-keys.service';

@ApiTags('Admin Env Keys')
@ApiBearerAuth()
@AdsRoles('super_admin')
@Controller('admin/env-keys')
export class AdminEnvKeysController {
  constructor(private readonly keys: AdminEnvKeysService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'List the admins on each env key that names admins. Emails only, read-only.' })
  async list() {
    return { status: 'success', data: await this.keys.list() };
  }
}
