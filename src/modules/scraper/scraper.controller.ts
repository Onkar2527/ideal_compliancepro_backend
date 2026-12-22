import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { ScraperService } from './scraper.service';

@Controller('scraper')
export class ScraperController {
  constructor(private readonly scraperService: ScraperService) {}

  @Post('rbi')
  async scrapeRbi(
    @Body() body: { start_date?: string; end_date?: string; from_date?: string; to_date?: string },
    @Query('start_date') qStart?: string,
    @Query('end_date') qEnd?: string,
  ) {
    const start = body?.start_date || body?.from_date || qStart;
    const end = body?.end_date || body?.to_date || qEnd;
    return this.scraperService.triggerRbiScrapeRange(start, end);
  }

  @Get('rbi/status')
  async getRbiStatus() {
    return this.scraperService.getRbiStatus();
  }
}
