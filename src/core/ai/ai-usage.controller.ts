import { Controller, Get, Query, Req, ForbiddenException } from '@nestjs/common';
import { AiUsageService, AI_MODEL_PRICING } from './ai-usage.service';

@Controller('ai-usage')
export class AiUsageController {
  constructor(private readonly aiUsageService: AiUsageService) {}

  private assertAdmin(req: any) {
    const role = String(req?.user?.role || '').toUpperCase();
    if (role !== 'ADMIN') {
      throw new ForbiddenException('Only Admin users can access AI usage and cost reports.');
    }
  }

  @Get('summary')
  async getSummary(
    @Req() req: any,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('provider') provider?: string,
    @Query('model') model?: string,
    @Query('operation') operation?: string,
  ) {
    this.assertAdmin(req);
    return this.aiUsageService.getUsageSummary({
      startDate,
      endDate,
      provider,
      model,
      operation,
    });
  }

  @Get('models')
  getModels(@Req() req: any) {
    this.assertAdmin(req);
    return {
      config: this.aiUsageService.getActiveConfig(),
      pricingTable: AI_MODEL_PRICING,
    };
  }
}
