// ProviderAdapter — the uniform contract for federation directory integrations.
//
// PersonService is the only place in the ecosystem that talks to federation
// identity systems. Adapters self-report which operations they support;
// PersonService consults them by capability during resolve(), manual review
// (Phase 3), scheduled roster sync, and reconciliation. The Phase 1 build
// ships with only `ManualAdapter` and `CsvImportAdapter`.

import 'reflect-metadata';

export type AdapterCapability = 'fetchByExternalId' | 'search' | 'pullRoster' | 'refresh';

export interface PersonFragment {
  externalId: string;
  standardFamilyName?: string;
  standardGivenName?: string;
  birthDate?: string;
  sex?: string;
  nationalityCode?: string;
  tennisId?: string;
  /** Adapter-specific source data, persisted in adapter_calls for audit. */
  rawPayload?: unknown;
}

export interface PersonSearchCriteria {
  familyName?: string;
  givenName?: string;
  birthDate?: string;
  sex?: string;
}

export interface PersonSearchResult {
  fragment: PersonFragment;
  confidence: number;
}

export interface ProviderAdapter {
  readonly provider: string;
  readonly capabilities: AdapterCapability[];

  fetchByExternalId?(externalId: string): Promise<PersonFragment | null>;
  search?(criteria: PersonSearchCriteria): Promise<PersonSearchResult[]>;
  pullRoster?(asOf: Date, cursor?: string): AsyncIterable<PersonFragment>;
  refresh?(externalId: string): Promise<PersonFragment | null>;
}

/** DI token for the array of registered adapters wired in `AdaptersModule`. */
export const PROVIDER_ADAPTERS = 'PROVIDER_ADAPTERS';

// Reflect-metadata key used by the @AdapterFor decorator. The decorator is a
// scaffold for future use — Phase 1 wires adapters explicitly via the
// PROVIDER_ADAPTERS factory rather than discovering them via metadata, but
// the marker is kept so future code can introspect adapter classes uniformly.
const ADAPTER_PROVIDER_KEY = Symbol('courthive-persons:adapter:provider');

export function AdapterFor(provider: string): ClassDecorator {
  return (target: any) => {
    Reflect.defineMetadata(ADAPTER_PROVIDER_KEY, provider, target);
  };
}

export function readAdapterProvider(target: any): string | undefined {
  return Reflect.getMetadata(ADAPTER_PROVIDER_KEY, target);
}
