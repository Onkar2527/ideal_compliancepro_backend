import { Controller, Get, Post, Delete, Param, Query, Body, BadRequestException, Req, ForbiddenException } from '@nestjs/common';
import { ComplianceCalendarService } from './compliance-calendar.service';
import type { CalendarTemplate } from './compliance-calendar.service';

@Controller('compliance-calendar')
export class ComplianceCalendarController {
  constructor(private readonly calendarService: ComplianceCalendarService) {}

  @Get()
  async getMonthCalendar(@Query('year') year?: string, @Query('month') month?: string) {
    const now = new Date();
    const y = year ? Number(year) : now.getFullYear();
    const m = month ? Number(month) : now.getMonth() + 1;
    return this.calendarService.getMonthCalendar(y, m);
  }

  @Get('templates')
  async listTemplates() {
    return this.calendarService.listTemplates();
  }

  @Post('templates')
  async createTemplate(@Body() body: Partial<CalendarTemplate>, @Req() req: any) {
    const role = String(req?.user?.role || '').toLowerCase().trim();
    if (role !== 'admin' && role !== 'cco' && role !== 'cco_reviewer') {
      throw new ForbiddenException('Only Admin or CCO can add compliance calendar items.');
    }
    if (!body?.title?.trim()) {
      throw new BadRequestException('title is required');
    }
    return this.calendarService.createTemplate(body);
  }

  @Delete('templates/:id')
  async removeTemplate(@Param('id') id: string, @Req() req: any) {
    const role = String(req?.user?.role || '').toLowerCase().trim();
    if (role !== 'admin' && role !== 'cco' && role !== 'cco_reviewer') {
      throw new ForbiddenException('Only Admin or CCO can delete compliance calendar items.');
    }
    return this.calendarService.removeTemplate(parseInt(id, 10));
  }
}
