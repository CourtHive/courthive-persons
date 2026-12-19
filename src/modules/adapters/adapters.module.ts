// AdaptersModule — wires the registered ProviderAdapter implementations
// behind the PROVIDER_ADAPTERS DI token. New adapters land by adding a
// folder under `adapters/<provider>/`, registering the class here, and
// extending the factory's `inject`/return list. No dispatcher edits.

import { Module } from '@nestjs/common';

import { CsvImportAdapter } from './csv-import/csvImportAdapter';
import { ManualAdapter } from './manual/manualAdapter';
import { PROVIDER_ADAPTERS } from './ProviderAdapter';

@Module({
  providers: [
    ManualAdapter,
    CsvImportAdapter,
    {
      provide: PROVIDER_ADAPTERS,
      useFactory: (manual: ManualAdapter, csv: CsvImportAdapter) => [manual, csv],
      inject: [ManualAdapter, CsvImportAdapter],
    },
  ],
  exports: [PROVIDER_ADAPTERS, ManualAdapter, CsvImportAdapter],
})
export class AdaptersModule {}
