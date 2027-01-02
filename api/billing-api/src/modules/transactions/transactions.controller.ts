import { Controller, Get, Header, Param, Query, Req } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { pageNumber, transactionFilters } from './transaction-history';
import { TransactionsService } from './transactions.service';

@ApiTags('Transactions')
@Controller('transactions')
export class TransactionsController {
  constructor(private readonly transactionsService: TransactionsService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Get paginated transaction history' })
  async getTransactions(
    @Req() req: any,
    @Query('type') type?: string,
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const result = await this.transactionsService.getUserTransactions(req.user.sub, transactionFilters({ type, status, from, to }),
      pageNumber(limit, 20, 1, 100), pageNumber(offset, 0, 0, 999_999_999));
    return { status: 'success', data: result };
  }

  // Keep this above ':id', which would otherwise answer for it.
  @Get('export')
  @Header('Cache-Control', 'private, no-store')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="crimfig-transactions.csv"')
  @ApiOperation({ summary: 'Download the filtered transaction history as CSV' })
  async exportTransactions(
    @Req() req: any,
    @Query('type') type?: string,
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.transactionsService.exportUserTransactions(req.user.sub, transactionFilters({ type, status, from, to }));
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get single transaction receipt details' })
  async getTransaction(@Req() req: any, @Param('id') id: string) {
    const userId = req.user.sub;
    const tx = await this.transactionsService.getTransactionById(userId, id);
    return { status: 'success', data: tx };
  }
}
