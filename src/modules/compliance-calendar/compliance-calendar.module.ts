import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../core/database/database.module';
import { ComplianceCalendarController } from './compliance-calendar.controller';
import { ComplianceCalendarService } from './compliance-calendar.service';

@Module({
  imports: [DatabaseModule],
  controllers: [ComplianceCalendarController],
  providers: [ComplianceCalendarService],
  exports: [ComplianceCalendarService],
})
export class ComplianceCalendarModule {}
