import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../core/database/database.module';
import { BankProfileController } from './bank-profile.controller';
import { BankProfileService } from './bank-profile.service';

@Module({
  imports: [DatabaseModule],
  controllers: [BankProfileController],
  providers: [BankProfileService],
  exports: [BankProfileService],
})
export class BankProfileModule {}
