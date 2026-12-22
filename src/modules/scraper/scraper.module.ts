import { Module } from '@nestjs/common';
import { ScraperService } from './scraper.service';
import { ScraperController } from './scraper.controller';
import { CircularsModule } from '../circulars/circulars.module';
import { DatabaseModule } from '../../core/database/database.module';

@Module({
  imports: [CircularsModule, DatabaseModule],
  controllers: [ScraperController],
  providers: [ScraperService],
})
export class ScraperModule {}
