// ImportService — bulk roster import. Reads a CSV via CsvImportAdapter
// and dispatches each fragment through the resolver, accumulating a
// per-status summary. Dedup against existing aliases is implicit:
// resolve() short-circuits to 'resolved' on the first alias hit.

import { Injectable, Logger } from '@nestjs/common';

import { CsvImportAdapter } from '../adapters/csv-import/csvImportAdapter';
import { ResolveService } from '../resolve/resolve.service';

export interface BulkImportArgs {
  filePath: string;
  /**
   * Provider tag stamped on every minted alias. Required when the CSV
   * is a federation roster export and `externalId` semantics belong to
   * that federation.
   */
  provider: string;
  source?: string;
}

export interface BulkImportSummary {
  total: number;
  resolved: number;
  minted: number;
  candidate: number;
  incomplete: number;
  errors: number;
  incompleteSamples: { externalId: string; missingFields: string[] }[];
}

@Injectable()
export class ImportService {
  private readonly logger = new Logger(ImportService.name);

  constructor(
    private readonly csv: CsvImportAdapter,
    private readonly resolver: ResolveService,
  ) {}

  async bulkImport(args: BulkImportArgs): Promise<BulkImportSummary> {
    const summary: BulkImportSummary = {
      total: 0,
      resolved: 0,
      minted: 0,
      candidate: 0,
      incomplete: 0,
      errors: 0,
      incompleteSamples: [],
    };

    const fragments = await this.csv.readAll(args.filePath);

    for (const fragment of fragments) {
      summary.total++;
      try {
        const personOtherIds = fragment.externalId
          ? [{ provider: args.provider, externalId: fragment.externalId }]
          : [];
        const result = await this.resolver.resolve({
          standardFamilyName: fragment.standardFamilyName,
          standardGivenName: fragment.standardGivenName,
          birthDate: fragment.birthDate,
          sex: fragment.sex,
          nationalityCode: fragment.nationalityCode,
          tennisId: fragment.tennisId,
          personOtherIds,
          source: args.source,
        });
        if (result.status === 'resolved') summary.resolved++;
        else if (result.status === 'minted') summary.minted++;
        else if (result.status === 'candidate') summary.candidate++;
        else if (result.status === 'incomplete') {
          summary.incomplete++;
          if (summary.incompleteSamples.length < 25) {
            summary.incompleteSamples.push({
              externalId: fragment.externalId,
              missingFields: result.missingFields ?? [],
            });
          }
        }
      } catch (err) {
        summary.errors++;
        this.logger.warn(`bulk-import row failed (${fragment.externalId}): ${(err as Error).message}`);
      }
    }
    return summary;
  }
}
