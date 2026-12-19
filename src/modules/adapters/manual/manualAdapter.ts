// ManualAdapter — placeholder for federations where no API or roster
// export exists. Reports zero capabilities; all resolution flows for
// this provider go through the manual review queue (Phase 3).

import { Injectable } from '@nestjs/common';

import { AdapterCapability, AdapterFor, ProviderAdapter } from '../ProviderAdapter';

@Injectable()
@AdapterFor('MANUAL')
export class ManualAdapter implements ProviderAdapter {
  readonly provider = 'MANUAL';
  readonly capabilities: AdapterCapability[] = [];
}
