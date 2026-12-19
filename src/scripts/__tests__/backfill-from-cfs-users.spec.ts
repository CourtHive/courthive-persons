// Unit tests for the pure helpers in scripts/backfill-from-cfs-users.cjs.
//
// Covers two-pass classification (Tier-2.10 strong-match-only),
// alias extraction from users.data, canonical-field probing, CSV
// serialization, outcome tallying.

import path from 'path';

type UsersBackfillScript = {
  parseArgs: (argv: string[]) => any;
  extractAliases: (user: any, aliasKeys?: Array<{ dataKey: string; provider: string }>) => Array<{ provider: string; externalId: string }>;
  extractCanonicalFields: (user: any) => Record<string, string>;
  buildAliasOnlyFragment: (user: any) => any;
  buildFullFragment: (user: any, aliasKeys?: Array<{ dataKey: string; provider: string }>) => any;
  classifyOutcome: (passA: any, passB: any) => any;
  emptyOutcomes: () => any;
  tallyOutcome: (outcomes: any, user: any, classified: any) => void;
  csvHeader: () => string;
  csvRow: (args: { user: any; classified: any }) => string;
  escapeCsv: (value: any) => string;
  BACKFILL_SOURCE_TAG: string;
  USERS_ALIAS_PROVIDER: string;
};

const scriptPath = path.join(__dirname, '..', '..', '..', 'scripts', 'backfill-from-cfs-users.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const script: UsersBackfillScript = require(scriptPath);

describe('backfill-from-cfs-users — parseArgs', () => {
  it('defaults: not dry, infinite limit, default output, default batch size', () => {
    const args = script.parseArgs(['node', 'script']);
    expect(args.dryRun).toBe(false);
    expect(args.limit).toBe(Infinity);
    expect(args.output).toBe('backfill-users.csv');
    expect(args.batchSize).toBe(200);
    expect(args.strictStrong).toBe(false);
    expect(args.aliasKeys).toEqual([{ dataKey: 'tennisId', provider: 'tennisId' }]);
  });

  it('adds each --alias-key to tennisId, in order', () => {
    // CLI arguments under test, not a credential: gitleaks' generic rule reads `--alias-key ... a=B` as one.
    const args = script.parseArgs(['node', 'script', '--alias-key', 'memberNo=FED', '--alias-key', 'rating=RATINGS']); // gitleaks:allow
    expect(args.aliasKeys).toEqual([
      { dataKey: 'tennisId', provider: 'tennisId' },
      { dataKey: 'memberNo', provider: 'FED' },
      { dataKey: 'rating', provider: 'RATINGS' },
    ]);
  });

  it.each(['memberNo', '=FED', 'memberNo=', 'member No=FED'])('refuses a malformed --alias-key %j', (spec) => {
    expect(() => script.parseArgs(['node', 'script', '--alias-key', spec])).toThrow(/--alias-key expects/);
  });

  it('parses --strict-strong flag', () => {
    const args = script.parseArgs(['node', 'script', '--strict-strong']);
    expect(args.strictStrong).toBe(true);
  });

  it('parses --limit and --batch-size as integers', () => {
    const args = script.parseArgs([
      'node', 'script',
      '--limit', '500',
      '--batch-size', '50',
    ]);
    expect(args.limit).toBe(500);
    expect(args.batchSize).toBe(50);
  });

  it('throws on unknown arg', () => {
    expect(() => script.parseArgs(['node', 'script', '--unknown'])).toThrow(/Unknown argument/);
  });
});

describe('backfill-from-cfs-users — extractAliases', () => {
  it('always emits the (cfs-users, user_id) alias when user_id is present', () => {
    const aliases = script.extractAliases({ user_id: 'uuid-abc', email: 'x@y.com', data: {} });
    expect(aliases).toEqual([{ provider: 'cfs-users', externalId: 'uuid-abc' }]);
  });

  it('returns empty when user_id is absent', () => {
    expect(script.extractAliases({ data: {} })).toEqual([]);
    expect(script.extractAliases(null as any)).toEqual([]);
  });

  it('probes only tennisId from users.data by default', () => {
    const aliases = script.extractAliases({
      user_id: 'uuid-1',
      data: { tennisId: 'TEN-42', memberNo: '12345' },
    });
    expect(aliases).toEqual([
      { provider: 'cfs-users', externalId: 'uuid-1' },
      { provider: 'tennisId', externalId: 'TEN-42' },
    ]);
  });

  it('records each named key under its stated provider', () => {
    const aliases = script.extractAliases(
      { user_id: 'uuid-1', data: { tennisId: 'TEN-42', memberNo: '12345', rating: 'R-99' } },
      [
        { dataKey: 'tennisId', provider: 'tennisId' },
        { dataKey: 'rating', provider: 'RATINGS' },
        { dataKey: 'memberNo', provider: 'FED' },
      ],
    );
    expect(aliases).toEqual([
      { provider: 'cfs-users', externalId: 'uuid-1' },
      { provider: 'tennisId', externalId: 'TEN-42' },
      { provider: 'RATINGS', externalId: 'R-99' },
      { provider: 'FED', externalId: '12345' },
    ]);
  });
});

describe('backfill-from-cfs-users — extractCanonicalFields', () => {
  it('returns an empty object when users.data is empty', () => {
    expect(script.extractCanonicalFields({ data: {} })).toEqual({});
  });

  it('prefers standardFamilyName over lastName when both present', () => {
    const fields = script.extractCanonicalFields({
      data: { standardFamilyName: 'Person', lastName: 'PersonAlias' },
    });
    expect(fields.standardFamilyName).toBe('Person');
  });

  it('maps lastName / firstName / dateOfBirth / gender / nationality', () => {
    const fields = script.extractCanonicalFields({
      data: {
        firstName: 'Some',
        lastName: 'Person',
        dateOfBirth: '1975-01-01',
        gender: 'M',
        nationality: 'USA',
      },
    });
    expect(fields).toEqual({
      standardFamilyName: 'Person',
      standardGivenName: 'Some',
      birthDate: '1975-01-01',
      sex: 'M',
      nationalityCode: 'USA',
    });
  });

  it('omits keys when the source field is missing', () => {
    const fields = script.extractCanonicalFields({ data: { firstName: 'C' } });
    expect(fields).toEqual({ standardGivenName: 'C' });
  });
});

describe('backfill-from-cfs-users — buildAliasOnlyFragment / buildFullFragment', () => {
  it('alias-only fragment carries no canonical fields', () => {
    const fragment = script.buildAliasOnlyFragment({
      user_id: 'uuid-1',
      data: { firstName: 'Some', lastName: 'Person', dateOfBirth: '1975-01-01', sex: 'M' },
    });
    expect(fragment).toEqual({
      personOtherIds: [{ provider: 'cfs-users', externalId: 'uuid-1' }],
      source: script.BACKFILL_SOURCE_TAG,
    });
    expect(fragment.standardFamilyName).toBeUndefined();
    expect(fragment.birthDate).toBeUndefined();
  });

  it('full fragment carries alias + canonical fields when available', () => {
    const fragment = script.buildFullFragment(
      {
        user_id: 'uuid-1',
        data: { firstName: 'Some', lastName: 'Person', dateOfBirth: '1975-01-01', sex: 'M', rating: 'R-99' },
      },
      [{ dataKey: 'rating', provider: 'RATINGS' }],
    );
    expect(fragment.standardFamilyName).toBe('Person');
    expect(fragment.standardGivenName).toBe('Some');
    expect(fragment.birthDate).toBe('1975-01-01');
    expect(fragment.sex).toBe('M');
    expect(fragment.personOtherIds).toContainEqual({ provider: 'cfs-users', externalId: 'uuid-1' });
    expect(fragment.personOtherIds).toContainEqual({ provider: 'RATINGS', externalId: 'R-99' });
  });
});

describe('backfill-from-cfs-users — classifyOutcome (Tier-2.10)', () => {
  it("Pass A 'resolved' → alias (auto-link)", () => {
    const out = script.classifyOutcome({ status: 'resolved', personId: 'P1' }, null);
    expect(out).toEqual({ matchSource: 'alias', status: 'resolved', personId: 'P1' });
  });

  it("Pass A 'incomplete' + Pass B 'resolved' → medium (manual review)", () => {
    const out = script.classifyOutcome(
      { status: 'incomplete' },
      { status: 'resolved', personId: 'P-medium' },
    );
    expect(out).toEqual({ matchSource: 'medium', status: 'resolved', personId: 'P-medium' });
  });

  it("Pass A 'incomplete' + Pass B 'minted' → mint (auto-link)", () => {
    const out = script.classifyOutcome(
      { status: 'incomplete' },
      { status: 'minted', personId: 'P-new' },
    );
    expect(out).toEqual({ matchSource: 'mint', status: 'minted', personId: 'P-new' });
  });

  it("Pass A 'incomplete' + Pass B 'candidate' → candidate (manual review)", () => {
    const out = script.classifyOutcome(
      { status: 'incomplete' },
      { status: 'candidate', candidates: [{ personId: 'X' }, { personId: 'Y' }] },
    );
    expect(out.matchSource).toBe('candidate');
    expect(out.candidates).toHaveLength(2);
  });

  it("Pass A 'incomplete' + Pass B 'incomplete' → incomplete (manual review)", () => {
    const out = script.classifyOutcome(
      { status: 'incomplete' },
      { status: 'incomplete', missingFields: ['birthDate'] },
    );
    expect(out.matchSource).toBe('incomplete');
    expect(out.missingFields).toEqual(['birthDate']);
  });

  it('strict-strong mode (Pass A incomplete, Pass B null) → incomplete', () => {
    const out = script.classifyOutcome({ status: 'incomplete', missingFields: ['sex'] }, null);
    expect(out.matchSource).toBe('incomplete');
    expect(out.missingFields).toEqual(['sex']);
  });

  it('Pass A error short-circuits', () => {
    const out = script.classifyOutcome({ status: 'error', error: 'HTTP 500' }, null);
    expect(out).toEqual({ matchSource: 'error', status: 'error', error: 'HTTP 500' });
  });
});

describe('backfill-from-cfs-users — outcomes + CSV', () => {
  it('emptyOutcomes shape', () => {
    const out = script.emptyOutcomes();
    expect(out).toEqual({
      alias: 0,
      medium: 0,
      mint: 0,
      candidate: 0,
      incomplete: 0,
      error: 0,
      rows: [],
    });
  });

  it('tallyOutcome increments the matching bucket', () => {
    const out = script.emptyOutcomes();
    const user = { user_id: 'u1', email: 'a@b.com' };
    script.tallyOutcome(out, user, { matchSource: 'alias', status: 'resolved', personId: 'P1' });
    script.tallyOutcome(out, user, { matchSource: 'mint', status: 'minted', personId: 'P2' });
    script.tallyOutcome(out, user, { matchSource: 'medium', status: 'resolved', personId: 'P3' });
    expect(out.alias).toBe(1);
    expect(out.mint).toBe(1);
    expect(out.medium).toBe(1);
    expect(out.rows).toHaveLength(3);
  });

  it('csvHeader matches the documented column order', () => {
    expect(script.csvHeader()).toBe(
      'user_id,email,status,match_source,personId,candidates_count,missing_fields,error\n',
    );
  });

  it('csvRow includes user fields and classification', () => {
    const row = script.csvRow({
      user: { user_id: 'u1', email: 'a@b.com' },
      classified: { matchSource: 'alias', status: 'resolved', personId: 'P-1' },
    });
    expect(row).toBe('u1,a@b.com,resolved,alias,P-1,,,\n');
  });

  it('csvRow escapes commas + quotes inside email', () => {
    const row = script.csvRow({
      user: { user_id: 'u1', email: 'a,b"x@y.com' },
      classified: { matchSource: 'mint', status: 'minted', personId: 'P-1' },
    });
    expect(row).toContain('"a,b""x@y.com"');
  });

  it('csvRow serializes missing_fields as pipe-joined', () => {
    const row = script.csvRow({
      user: { user_id: 'u1', email: 'a@b.com' },
      classified: { matchSource: 'incomplete', status: 'incomplete', missingFields: ['birthDate', 'sex'] },
    });
    expect(row).toContain('birthDate|sex');
  });

  it('escapeCsv quotes values with comma, quote, or newline', () => {
    expect(script.escapeCsv('plain')).toBe('plain');
    expect(script.escapeCsv('with,comma')).toBe('"with,comma"');
    expect(script.escapeCsv('with"quote')).toBe('"with""quote"');
    expect(script.escapeCsv('with\nnewline')).toBe('"with\nnewline"');
    expect(script.escapeCsv(null)).toBe('');
    expect(script.escapeCsv(undefined)).toBe('');
  });
});
