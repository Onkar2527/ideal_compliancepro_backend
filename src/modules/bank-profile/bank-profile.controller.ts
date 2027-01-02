import { Controller, Get, Put, Post, Body, Req, ForbiddenException } from '@nestjs/common';
import { BankProfileService } from './bank-profile.service';
import type { BankProfile } from './applicability.util';

@Controller('bank-profile')
export class BankProfileController {
  constructor(private readonly bankProfileService: BankProfileService) {}

  @Get()
  async getProfile() {
    return this.bankProfileService.getProfile();
  }

  @Put()
  async updateProfile(@Body() body: Partial<BankProfile>, @Req() req: any) {
    const role = String(req?.user?.role || '').toLowerCase().trim();
    if (role !== 'admin' && role !== 'cco' && role !== 'cco_reviewer') {
      throw new ForbiddenException('Only Admin or CCO can update Bank Profile.');
    }
    const updatedBy = req?.user?.username || req?.user?.name || 'Admin';
    const profile = await this.bankProfileService.updateProfile(body, updatedBy);
    return profile;
  }

  @Post('apply-applicability')
  async applyApplicability(@Body() body: { force?: boolean }, @Req() req: any) {
    const role = String(req?.user?.role || '').toLowerCase().trim();
    if (role !== 'admin' && role !== 'cco' && role !== 'cco_reviewer' && role !== 'co') {
      throw new ForbiddenException('Only Admin, CCO, or CO can apply applicability rules.');
    }
    return this.bankProfileService.applyApplicabilityToAll(body?.force !== false);
  }
}
