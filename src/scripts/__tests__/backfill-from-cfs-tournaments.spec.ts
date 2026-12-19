// Unit tests for the pure helpers in scripts/backfill-from-cfs-tournaments.cjs.
//
// The orchestration code (main, fetch, pg, fs) is intentionally not tested
// here — that's an integration concern. These tests cover the deterministic
// pieces: arg parsing, fragment construction, grouping, outcome tallying.

import path from 'path';

type BackfillScript = {
  parseArgs: (argv: string[]) => any;
  buildFragment: (participant: any, providerId: string) => any;
  groupParticipantsByProviderAndPersonId: (tournaments: any[]) => Map<string, any>;
  emptyOutcomes: () => any;
  tallyOutcome: (outcomes: any, key: string, result: any) => void;
  BACKFILL_SOURCE_TAG: string;
};

const scriptPath = path.join(__dirname, '..', '..', '..', 'scripts', 'backfill-from-cfs-tournaments.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const script: BackfillScript = require(scriptPath);

describe('backfill-from-cfs-tournaments — parseArgs', () => {
  it('defaults to empty providers, no dry-run, infinite limit', () => {
    const args = script.parseArgs(['node', 'script']);
    expect(args.orgIds).toEqual([]);
    expect(args.abbreviations).toEqual([]);
    expect(args.dryRun).toBe(false);
    expect(args.limit).toBe(Infinity);
    expect(args.since).toBeNull();
    expect(args.output).toBeNull();
    expect(args.batchSize).toBe(100);
  });

  it('parses --abbreviation as comma-separated', () => {
    const args = script.parseArgs(['node', 'script', '--abbreviation', 'ACME, FED , BETA']);
    expect(args.abbreviations).toEqual(['ACME', 'FED', 'BETA']);
  });

  it('repeats --org-id', () => {
    const args = script.parseArgs(['node', 'script', '--org-id', 'aaa-111', '--org-id', 'bbb-222']);
    expect(args.orgIds).toEqual(['aaa-111', 'bbb-222']);
  });

  it('parses --limit as integer', () => {
    const args = script.parseArgs(['node', 'script', '--limit', '50']);
    expect(args.limit).toBe(50);
  });

  it('throws on unknown arg', () => {
    expect(() => script.parseArgs(['node', 'script', '--mystery'])).toThrow(/Unknown argument/);
  });

  it('supports --dry-run flag', () => {
    const args = script.parseArgs(['node', 'script', '--dry-run']);
    expect(args.dryRun).toBe(true);
  });
});

describe('backfill-from-cfs-tournaments — buildFragment', () => {
  it('returns null when person.personId is missing', () => {
    expect(script.buildFragment({}, 'prov-1')).toBeNull();
    expect(script.buildFragment({ person: {} }, 'prov-1')).toBeNull();
    expect(script.buildFragment({ person: { personId: '' } }, 'prov-1')).toBeNull();
  });

  it('builds a fragment with the alias under personOtherIds', () => {
    const participant = {
      person: {
        personId: 'ext-42',
        standardFamilyName: 'Testfamily',
        standardGivenName: 'Una',
        birthDate: '1975-01-01',
        sex: 'M',
        nationalityCode: 'USA',
      },
    };
    const fragment = script.buildFragment(participant, 'prov-1');
    expect(fragment).toEqual({
      standardFamilyName: 'Testfamily',
      standardGivenName: 'Una',
      birthDate: '1975-01-01',
      sex: 'M',
      nationalityCode: 'USA',
      personOtherIds: [{ provider: 'prov-1', externalId: 'ext-42' }],
      source: script.BACKFILL_SOURCE_TAG,
    });
  });

  it('source tag is the literal cfs-backfill-tournaments', () => {
    expect(script.BACKFILL_SOURCE_TAG).toBe('cfs-backfill-tournaments');
  });
});

describe('backfill-from-cfs-tournaments — groupParticipantsByProviderAndPersonId', () => {
  it('dedupes the same (provider, personId) across tournaments within a batch', () => {
    const tournaments = [
      {
        tournament_id: 't1',
        provider_id: 'prov-1',
        participants: [
          { person: { personId: 'p1', standardFamilyName: 'A' } },
          { person: { personId: 'p2', standardFamilyName: 'B' } },
        ],
      },
      {
        tournament_id: 't2',
        provider_id: 'prov-1',
        participants: [
          { person: { personId: 'p1', standardFamilyName: 'A' } }, // dup
          { person: { personId: 'p3', standardFamilyName: 'C' } },
        ],
      },
    ];
    const groups = script.groupParticipantsByProviderAndPersonId(tournaments);
    expect(groups.size).toBe(3);
    expect(groups.has('prov-1|p1')).toBe(true);
    expect(groups.has('prov-1|p2')).toBe(true);
    expect(groups.has('prov-1|p3')).toBe(true);
  });

  it('keeps separate entries for the same personId under different providers', () => {
    const tournaments = [
      {
        tournament_id: 't1',
        provider_id: 'prov-A',
        participants: [{ person: { personId: 'shared-id' } }],
      },
      {
        tournament_id: 't2',
        provider_id: 'prov-B',
        participants: [{ person: { personId: 'shared-id' } }],
      },
    ];
    const groups = script.groupParticipantsByProviderAndPersonId(tournaments);
    expect(groups.size).toBe(2);
    expect(groups.has('prov-A|shared-id')).toBe(true);
    expect(groups.has('prov-B|shared-id')).toBe(true);
  });

  it('skips tournaments with no provider_id', () => {
    const tournaments = [
      {
        tournament_id: 't1',
        provider_id: null,
        participants: [{ person: { personId: 'p1' } }],
      },
    ];
    expect(script.groupParticipantsByProviderAndPersonId(tournaments).size).toBe(0);
  });

  it('skips participants without person.personId', () => {
    const tournaments = [
      {
        tournament_id: 't1',
        provider_id: 'prov-1',
        participants: [{ person: {} }, { person: { personId: 'p1' } }, {}],
      },
    ];
    expect(script.groupParticipantsByProviderAndPersonId(tournaments).size).toBe(1);
  });

  it('handles a tournament with no participants gracefully', () => {
    const tournaments = [
      { tournament_id: 't1', provider_id: 'prov-1', participants: [] },
      { tournament_id: 't2', provider_id: 'prov-1', participants: null },
    ];
    expect(script.groupParticipantsByProviderAndPersonId(tournaments).size).toBe(0);
  });
});

describe('backfill-from-cfs-tournaments — outcomes tallying', () => {
  it('emptyOutcomes returns a fresh zeroed object', () => {
    const out = script.emptyOutcomes();
    expect(out).toEqual({
      resolved: 0,
      minted: 0,
      candidate: 0,
      incomplete: 0,
      error: 0,
      details: [],
    });
  });

  it('tallyOutcome increments the matching status', () => {
    const out = script.emptyOutcomes();
    script.tallyOutcome(out, 'k1', { status: 'resolved', personId: 'P1' });
    script.tallyOutcome(out, 'k2', { status: 'minted', personId: 'P2' });
    script.tallyOutcome(out, 'k3', { status: 'resolved', personId: 'P3' });
    expect(out.resolved).toBe(2);
    expect(out.minted).toBe(1);
    expect(out.details).toEqual([]);
  });

  it('tallyOutcome stores details for candidate / incomplete / error', () => {
    const out = script.emptyOutcomes();
    script.tallyOutcome(out, 'k1', { status: 'candidate', candidates: [{ personId: 'X' }] });
    script.tallyOutcome(out, 'k2', { status: 'incomplete', missingFields: ['birthDate'] });
    script.tallyOutcome(out, 'k3', { status: 'error', error: 'HTTP 500' });
    expect(out.candidate).toBe(1);
    expect(out.incomplete).toBe(1);
    expect(out.error).toBe(1);
    expect(out.details).toHaveLength(3);
    expect(out.details[0].key).toBe('k1');
  });

  it('tallyOutcome falls back to error when result has an unknown status', () => {
    const out = script.emptyOutcomes();
    script.tallyOutcome(out, 'k1', { status: 'mystery' });
    script.tallyOutcome(out, 'k2', null);
    expect(out.error).toBe(2);
  });
});
