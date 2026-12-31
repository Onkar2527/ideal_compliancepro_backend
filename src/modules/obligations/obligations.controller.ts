import { Controller, Get, Post, Patch, Delete, Param, Query, Body, Req, BadRequestException, ForbiddenException } from '@nestjs/common';
import { ObligationsService } from './obligations.service';
import type { CreateObligationInput } from './obligations.service';

@Controller('obligations')
export class ObligationsController {
  constructor(private readonly obligationsService: ObligationsService) {}

  @Get()
  async list(
    @Req() req: any,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('circular_id') circularId?: string,
    @Query('authority_id') authorityId?: string,
    @Query('header_id') headerId?: string,
    @Query('priority') priority?: string,
    @Query('verification_status') verificationStatus?: string,
    @Query('citation_verified') citationVerified?: string,
    @Query('requires_cbs_change') requiresCbsChange?: string,
  ) {
    return this.obligationsService.list(
      {
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
        search,
        circularId: circularId ? Number(circularId) : undefined,
        authorityId: authorityId ? Number(authorityId) : undefined,
        headerId: headerId ? Number(headerId) : undefined,
        priority,
        verificationStatus,
        citationVerified,
        requiresCbsChange,
      },
      req?.user?.role,
    );
  }

  @Get('stats')
  async getStats(@Req() req: any) {
    return this.obligationsService.getStats(req?.user?.role);
  }

  @Get('circular/:circularId')
  async listByCircular(@Param('circularId') circularId: string, @Req() req: any) {
    return this.obligationsService.listByCircular(parseInt(circularId, 10), req?.user?.role);
  }

  @Post('circular/:circularId/generate')
  async generateForCircular(@Param('circularId') circularId: string) {
    return this.obligationsService.generateForCircular(parseInt(circularId, 10));
  }

  @Post('backfill-month')
  async backfillMonth(@Body() body?: { month?: string; limit?: number }) {
    return this.obligationsService.backfillMonth(body?.month, body?.limit || 5);
  }

  @Post()
  async create(@Body() body: CreateObligationInput) {
    if (!body?.circular_id || !body?.obligation_text?.trim()) {
      throw new BadRequestException('circular_id and obligation_text are required');
    }
    return this.obligationsService.create(body);
  }

  @Patch(':id')
  async update(@Param('id') id: string, @Body() body: Partial<CreateObligationInput>) {
    return this.obligationsService.update(parseInt(id, 10), body);
  }

  @Patch(':id/verify')
  async verify(
    @Param('id') id: string,
    @Body() body: { status?: 'CCO_VERIFIED' | 'CO_VERIFIED' | 'NEEDS_CLARIFICATION' | 'SUPERSEDED' },
    @Req() req: any,
  ) {
    const user = req?.user;
    const role = String(user?.role || '').toLowerCase().trim();
    if (role !== 'cco' && role !== 'cco_reviewer') {
      throw new ForbiddenException('Only CCO is allowed to verify or flag obligations.');
    }
    const verifiedBy = user?.username || user?.name || user?.email || 'CCO';
    return this.obligationsService.verify(parseInt(id, 10), verifiedBy, body?.status || 'CCO_VERIFIED');
  }

  @Delete(':id')
  async remove(@Param('id') id: string) {
    return this.obligationsService.remove(parseInt(id, 10));
  }
}
