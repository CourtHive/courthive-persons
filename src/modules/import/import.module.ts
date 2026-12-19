import { Module } from '@nestjs/common';

import { AdaptersModule } from '../adapters/adapters.module';
import { ImportController } from './import.controller';
import { ImportService } from './import.service';
import { ResolveModule } from '../resolve/resolve.module';

@Module({
  imports: [AdaptersModule, ResolveModule],
  controllers: [ImportController],
  providers: [ImportService],
  exports: [ImportService],
})
export class ImportModule {}
