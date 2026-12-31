import { BadRequestException, Controller, Get, Post, Query, ServiceUnavailableException } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CrimfigRateService } from './crimfig-rate.service';
import { koboFor } from './crimfig-rate';

@ApiTags('Exchange Rates')
@Controller('exchange-rates')
export class ExchangeRateController {
  constructor(private readonly rates: CrimfigRateService) {}

  @Get('current')
  @ApiOperation({ summary: 'The CrimFig rate in naira per dollar: buy for payments to us, sell for withdrawals. Sell is null while withdrawals are paused' })
  async getCurrentRate() {
    const rate = await this.rates.payment(), sell = await this.rates.currentOrNull();
    if (!rate) throw new ServiceUnavailableException({ statusCode: 503, code: 'RATE_PAUSED', message: 'The CrimFig rate is not available right now. Try again later.' });
    return { status: 'success', data: { baseCurrency: 'USD', targetCurrency: 'NGN', buyRate: rate.buy, sellRate: sell?.sell ?? null, rateId: rate.rateId,
      fetchedAt: rate.fetchedAt, providerUpdatedAt: rate.providerUpdatedAt } };
  }

  @Post('refresh')
  @ApiOperation({ summary: 'Force refresh USD/NGN exchange rate from live providers' })
  async forceRefresh() {
    throw new ServiceUnavailableException('Manual provider refresh is unavailable pending operator rate-limit controls');
  }

  @Get('convert')
  @ApiOperation({ summary: 'Convert USD cents to naira for a payment or a withdrawal, or the kobo of a payment to USD' })
  @ApiQuery({ name: 'usdCents', required: false }) @ApiQuery({ name: 'ngnKobo', required: false })
  @ApiQuery({ name: 'for', required: false, enum: ['payment', 'withdrawal'], description: 'Required with usdCents' })
  async convert(@Query('usdCents') usdCents?: string, @Query('ngnKobo') ngnKobo?: string, @Query('for') use?: string) {
    if ((usdCents === undefined) === (ngnKobo === undefined)) throw new BadRequestException('Provide exactly one conversion amount');
    const raw = usdCents ?? ngnKobo!, amount = Number(raw);
    if (!/^\d{1,16}$/.test(raw) || !Number.isSafeInteger(amount)) throw new BadRequestException('Use non-negative integer minor units');
    if (usdCents !== undefined ? use !== 'payment' && use !== 'withdrawal' : use !== undefined && use !== 'payment') {
      throw new BadRequestException('Say whether this is for a payment or a withdrawal');
    }
    const fx = use === 'withdrawal' ? await this.rates.current() : await this.rates.payment();
    if (!fx) throw new ServiceUnavailableException({ statusCode: 503, code: 'RATE_PAUSED', message: 'The CrimFig rate is not available right now. Try again later.' });
    const micros = use === 'withdrawal' ? fx.sellMicros : fx.buyMicros, rate = use === 'withdrawal' ? fx.sell : fx.buy;
    const cents = usdCents !== undefined ? amount : Number(BigInt(amount) * 1_000_000n / micros), kobo = usdCents !== undefined ? koboFor(amount, micros) : amount;
    if (!Number.isSafeInteger(kobo)) throw new BadRequestException('This amount is too large');
    return { status: 'success', data: { usdCents: cents, usdAmount: cents / 100, ngnKobo: kobo, ngnAmount: kobo / 100, for: use ?? 'payment', rate, rateId: fx.rateId } };
  }

  @Get('history')
  @ApiOperation({ summary: 'Past CrimFig rates, newest first' })
  async getHistory(@Query('limit') limit?: string) {
    if (limit !== undefined && (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 100)) throw new BadRequestException('History limit must be between 1 and 100');
    return { status: 'success', data: await this.rates.history(limit === undefined ? 30 : Number(limit)) };
  }
}
