import { Module } from '@nestjs/common';

import { EventsController } from './events.controller';

// MergeEventRepository and MergeEventBus are provided by StorageModule
// (@Global), so EventsController can inject them without re-importing.

@Module({
  controllers: [EventsController],
})
export class EventsModule {}
