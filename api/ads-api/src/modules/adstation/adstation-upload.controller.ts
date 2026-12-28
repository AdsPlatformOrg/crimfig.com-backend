import { BadRequestException, Body, Controller, Post, Req, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { PromotersService } from '../promoters/promoters.service';
import { UploadsService } from '../uploads/uploads.service';
import { eligibleImageSizes } from '../uploads/image-ad-presets';
import { AdstationService } from './adstation.service';

@Controller('adstation/direct-creatives')
export class AdstationUploadController {
  constructor(
    private readonly adstation: AdstationService,
    private readonly promoters: PromotersService,
    private readonly uploads: UploadsService,
  ) {}

  @Post('prepared')
  @UseInterceptors(FilesInterceptor('files', 3, {
    limits: { fileSize: 300000, files: 3, fields: 1, fieldSize: 8192 },
  }))
  async upload(@Req() req: { user: { sub: string } }, @UploadedFiles() files: Express.Multer.File[], @Body('manifest') raw: string) {
    const userId = req.user.sub;
    const promoter = await this.promoters.getOrCreatePromoter(userId, 'WEBSITE');
    await this.adstation.requireDirectTerms(promoter.id);
    let manifest;
    try {
      manifest = JSON.parse(raw);
    } catch {
      throw new BadRequestException('Invalid image manifest.');
    }
    const image = await this.uploads.uploadPrepared(userId, files, manifest);
    return { status: 'success', data: { ...image, eligibleSizes: eligibleImageSizes(image.preparation.renditions) } };
  }
}
