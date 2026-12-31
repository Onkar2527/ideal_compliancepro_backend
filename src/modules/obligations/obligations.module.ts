import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../core/database/database.module';
import { AiModule } from '../../core/ai/ai.module';
import { PdfModule } from '../../core/pdf/pdf.module';
import { ObligationsController } from './obligations.controller';
import { ObligationsService } from './obligations.service';

@Module({
  imports: [DatabaseModule, AiModule, PdfModule],
  controllers: [ObligationsController],
  providers: [ObligationsService],
  exports: [ObligationsService],
})
export class ObligationsModule {}
