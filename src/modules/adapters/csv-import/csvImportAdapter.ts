// CsvImportAdapter — bulk roster import from a filesystem path. The
// canonical seeding mechanism before per-federation directory APIs come
// online. Reads UTF-8 CSV with a header row; column order is flexible as
// long as the expected names are present.
//
// Expected columns (case-insensitive, all optional except externalId):
//   externalId, standardFamilyName, standardGivenName,
//   birthDate (YYYY-MM-DD), sex, nationalityCode, tennisId
//
// Robust enough for hand-prepared exports — full RFC 4180 quoting + CRLF
// is handled; complex embedded-newlines-in-quoted-fields are not.

import { Injectable } from '@nestjs/common';
import { promises as fs } from 'fs';

import { AdapterCapability, AdapterFor, PersonFragment, ProviderAdapter } from '../ProviderAdapter';

export interface CsvImportOptions {
  /** Absolute path to the CSV roster file. */
  filePath: string;
  /** Override the adapter's provider tag (e.g. for one-off LTA exports). */
  providerOverride?: string;
}

const HEADER_ALIASES: Record<string, string> = {
  externalid: 'externalId',
  external_id: 'externalId',
  standardfamilyname: 'standardFamilyName',
  familyname: 'standardFamilyName',
  family_name: 'standardFamilyName',
  lastname: 'standardFamilyName',
  last_name: 'standardFamilyName',
  standardgivenname: 'standardGivenName',
  givenname: 'standardGivenName',
  given_name: 'standardGivenName',
  firstname: 'standardGivenName',
  first_name: 'standardGivenName',
  birthdate: 'birthDate',
  birth_date: 'birthDate',
  dob: 'birthDate',
  sex: 'sex',
  gender: 'sex',
  nationalitycode: 'nationalityCode',
  nationality_code: 'nationalityCode',
  nationality: 'nationalityCode',
  tennisid: 'tennisId',
  tennis_id: 'tennisId',
};

function normalizeHeader(raw: string): string | null {
  const key = raw.trim().toLowerCase().replace(/[\s-]/g, '');
  return HEADER_ALIASES[key] ?? null;
}

// Minimal CSV parser — handles quoted fields with embedded commas and
// doubled-quote escapes. Sufficient for federation roster exports.
export function parseCsv(content: string): string[][] {
  const rows: string[][] = [];
  let current: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  while (i < content.length) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"' && content[i + 1] === '"') {
        field += '"';
        i += 2;
        continue;
      }
      if (ch === '"') {
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      i++;
      continue;
    }
    if (ch === ',') {
      current.push(field);
      field = '';
      i++;
      continue;
    }
    if (ch === '\r' && content[i + 1] === '\n') {
      current.push(field);
      rows.push(current);
      current = [];
      field = '';
      i += 2;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      current.push(field);
      rows.push(current);
      current = [];
      field = '';
      i++;
      continue;
    }
    field += ch;
    i++;
  }
  // Trailing field/row
  if (field.length > 0 || current.length > 0) {
    current.push(field);
    rows.push(current);
  }
  return rows.filter((r) => r.length > 0 && !(r.length === 1 && r[0] === ''));
}

export function rowsToFragments(rows: string[][]): PersonFragment[] {
  if (rows.length === 0) return [];
  const headerRow = rows[0];
  const headers: (string | null)[] = headerRow.map(normalizeHeader);
  const fragments: PersonFragment[] = [];
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const fragment: Partial<PersonFragment> = {};
    for (let c = 0; c < row.length; c++) {
      const key = headers[c];
      if (!key) continue;
      const value = row[c]?.trim();
      if (!value) continue;
      (fragment as any)[key] = value;
    }
    if (fragment.externalId) {
      fragments.push(fragment as PersonFragment);
    }
  }
  return fragments;
}

@Injectable()
@AdapterFor('CSV_IMPORT')
export class CsvImportAdapter implements ProviderAdapter {
  readonly provider = 'CSV_IMPORT';
  readonly capabilities: AdapterCapability[] = ['pullRoster'];

  /**
   * Reads the CSV at `options.filePath` and yields one PersonFragment
   * per data row. The asOf argument is unused for filesystem-backed
   * imports — every row is treated as observed-now.
   */
  async *pullRoster(_asOf: Date, _cursor?: string, options?: CsvImportOptions): AsyncIterable<PersonFragment> {
    if (!options?.filePath) {
      throw new Error('CsvImportAdapter.pullRoster requires options.filePath');
    }
    const content = await fs.readFile(options.filePath, 'utf8');
    const rows = parseCsv(content);
    const fragments = rowsToFragments(rows);
    for (const fragment of fragments) {
      yield fragment;
    }
  }

  /** Convenience for tests and callers that prefer a buffered list. */
  async readAll(filePath: string): Promise<PersonFragment[]> {
    const content = await fs.readFile(filePath, 'utf8');
    return rowsToFragments(parseCsv(content));
  }
}
