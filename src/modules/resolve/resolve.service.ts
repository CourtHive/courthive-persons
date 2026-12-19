// ResolveService — the strong/medium/weak match ladder + liberal mint
// policy. This is the pre-processing entrypoint every downstream caller
// (rankings, eventually sanctioning) hits before persisting a
// participant.
//
// Decision locked 2026-05-16: "liberal mint" — auto-mint when the
// fragment carries
//
//   - standardFamilyName
//   - standardGivenName
//   - birthDate OR birthYear   (see 2026-08-01 below)
//   - sex
//   - at least one personOtherIds[i] (provider + externalId)
//
// Otherwise return `'incomplete'` with `missingFields` and the operator
// enriches before re-submission. Fuzzy candidates (Phase 3) still go to
// the review queue regardless of fragment completeness.
//
// Decision 2026-08-01 (D-BY): some sources publish only a birth YEAR, not a
// full DOB — FERPA-gated ITA college rosters most notably. A `birthYear`
// alone now satisfies the birth requirement for minting; `birthDate` remains
// canonical when known. This does not weaken the strong/medium ladder: the
// exact medium match still keys on full `birthDate`, so a birthYear-only
// person relies on the alias (personOtherIds) path for cross-arrival identity
// until Phase 3 adds a birthYear-tolerant medium match.
//
// The ladder:
//   1. Strong:    alias hit (provider+externalId) OR tennisId hit
//   2. Medium:    exact (familyName, givenName, birthDate, sex)
//   3. Weak:      fuzzy candidates from repo.fuzzyCandidates()
//                 → returns 'candidate' (Phase 3 will populate; Phase 1
//                 returns an empty list so this branch never fires)
//   4. Otherwise: mint if liberal-mint preconditions met,
//                 else 'incomplete'

import { Injectable, Logger } from '@nestjs/common';

import { FuzzyCandidate, PersonRepository } from '../../storage/PersonRepository';

export interface PersonOtherId {
  provider: string;
  externalId: string;
}

export interface PersonFragmentInput {
  standardFamilyName?: string;
  standardGivenName?: string;
  birthDate?: string;
  /** Coarse birth year — accepted for minting when `birthDate` is not public (D-BY). */
  birthYear?: number;
  sex?: string;
  nationalityCode?: string;
  tennisId?: string;
  personOtherIds?: PersonOtherId[];
  /** Optional source tag persisted on minted aliases. */
  source?: string;
}

export type ResolveStatus = 'resolved' | 'minted' | 'candidate' | 'incomplete';

export interface ResolveResult {
  status: ResolveStatus;
  personId?: string;
  /**
   * Monotonic revision of the canonical Person row at the time of this
   * response. Present whenever `personId` is. Callers cache
   * `(personId, personRevision)` and refetch on mismatch.
   */
  personRevision?: number;
  candidates?: FuzzyCandidate[];
  missingFields?: string[];
}

const MINT_REQUIRED_FIELDS = ['standardFamilyName', 'standardGivenName', 'sex'] as const;

function findMissingForMint(fragment: PersonFragmentInput): string[] {
  const missing: string[] = [];
  for (const f of MINT_REQUIRED_FIELDS) {
    if (!fragment[f]) missing.push(f);
  }
  // birthDate OR birthYear satisfies the birth requirement (D-BY, 2026-08-01).
  // Reported as 'birthDate' when both are absent — that's the canonical field to supply.
  if (!fragment.birthDate && !fragment.birthYear) {
    missing.push('birthDate');
  }
  if (!fragment.personOtherIds || fragment.personOtherIds.length === 0) {
    missing.push('personOtherIds');
  }
  return missing;
}

@Injectable()
export class ResolveService {
  private readonly logger = new Logger(ResolveService.name);

  constructor(private readonly repo: PersonRepository) {}

  async resolve(fragment: PersonFragmentInput): Promise<ResolveResult> {
    // 1. Strong match — alias hit on any provider in personOtherIds.
    //
    // A2 (2026-08-26): this rung used to return on the first hit WITHOUT
    // calling attachAliases, so a fragment carrying several alias keys had all
    // its other keys silently dropped — the person stayed unlinked under every
    // provider except the one that happened to match first, and the tally still
    // said `resolved`. Hit for real in a league backfill, where one
    // human arrived under two source-system personIds and the second was never
    // linked. The medium rung below always did back-fill; this one now matches.
    if (fragment.personOtherIds?.length) {
      for (const otherId of fragment.personOtherIds) {
        if (!otherId.provider || !otherId.externalId) continue;
        const hit = await this.repo.findByAlias(otherId.provider, otherId.externalId);
        if (hit) {
          await this.attachAliases(hit.personId, fragment);
          return { status: 'resolved', personId: hit.personId, personRevision: hit.personRevision };
        }
      }
    }

    // 1b. Strong match — tennisId hit. Same back-fill for the same reason: a
    // fragment that matched on tennisId still carries provider aliases worth
    // recording, and dropping them leaves the person unfindable by those keys.
    if (fragment.tennisId) {
      const hit = await this.repo.findByTennisId(fragment.tennisId);
      if (hit) {
        await this.attachAliases(hit.personId, fragment);
        return { status: 'resolved', personId: hit.personId, personRevision: hit.personRevision };
      }
    }

    // 2. Medium match — exact (familyName, givenName, birthDate, sex).
    if (fragment.standardFamilyName && fragment.standardGivenName && fragment.birthDate && fragment.sex) {
      const exactMatches = await this.repo.findByExactNameDOBSex({
        standardFamilyName: fragment.standardFamilyName,
        standardGivenName: fragment.standardGivenName,
        birthDate: fragment.birthDate,
        sex: fragment.sex,
      });
      if (exactMatches.length === 1) {
        const matched = exactMatches[0];
        // Backfill any provider aliases the fragment carries.
        await this.attachAliases(matched.personId, fragment);
        return { status: 'resolved', personId: matched.personId, personRevision: matched.personRevision };
      }
      if (exactMatches.length > 1) {
        // Ambiguous medium match — surface as candidates rather than
        // mint a duplicate. Phase 3 review will pick the right one.
        return {
          status: 'candidate',
          candidates: exactMatches.map((m) => ({ personId: m.personId, confidence: 0.9 })),
        };
      }
    }

    // 3. Weak match — fuzzy candidates (Phase 3 populates this).
    const fuzzy = await this.repo.fuzzyCandidates({
      standardFamilyName: fragment.standardFamilyName,
      standardGivenName: fragment.standardGivenName,
      birthDate: fragment.birthDate,
      sex: fragment.sex,
    });
    if (fuzzy.length > 0) {
      return { status: 'candidate', candidates: fuzzy };
    }

    // 4. No match — liberal mint or incomplete.
    const missingFields = findMissingForMint(fragment);
    if (missingFields.length > 0) {
      return { status: 'incomplete', missingFields };
    }

    const minted = await this.repo.insert({
      standardFamilyName: fragment.standardFamilyName,
      standardGivenName: fragment.standardGivenName,
      birthDate: fragment.birthDate,
      birthYear: fragment.birthYear,
      sex: fragment.sex,
      nationalityCode: fragment.nationalityCode,
      tennisId: fragment.tennisId,
    });
    await this.attachAliases(minted.personId, fragment);
    this.logger.log(`minted person ${minted.personId}`);
    return { status: 'minted', personId: minted.personId, personRevision: minted.personRevision };
  }

  /**
   * Idempotently record every (provider, externalId) the fragment carries
   * against `personId`.
   *
   * MUST assert the returned personId. `PersonRepository.addAlias` is an
   * `ON CONFLICT (provider, external_id) DO UPDATE SET source` upsert, which
   * does NOT re-point `person_id` — so when the alias is already owned by a
   * DIFFERENT person the statement succeeds, updates only `source`, and
   * returns that other person's row. It never throws. Trusting the call
   * without checking would silently report a link that does not exist, and a
   * caller that then treated the two as the same human would merge identities
   * by accident. The mismatch is a genuine collision: two persons claiming one
   * provider key, which is a review-queue question, not something to resolve
   * here.
   */
  private async attachAliases(personId: string, fragment: PersonFragmentInput): Promise<void> {
    if (!fragment.personOtherIds?.length) return;
    for (const otherId of fragment.personOtherIds) {
      if (!otherId.provider || !otherId.externalId) continue;
      try {
        const alias = await this.repo.addAlias({
          personId,
          provider: otherId.provider,
          externalId: otherId.externalId,
          source: fragment.source,
        });
        if (alias?.personId && alias.personId !== personId) {
          this.logger.warn(
            `alias ${otherId.provider}/${otherId.externalId} is already owned by person ` +
              `${alias.personId}; NOT re-pointed to ${personId}. Two persons claim one provider key — ` +
              'needs review.',
          );
        }
      } catch (err) {
        // Defensive: the upsert above should not raise on a conflict, so
        // anything landing here is an unexpected storage fault rather than the
        // benign already-owned case.
        this.logger.warn(`attachAliases failed (${otherId.provider}/${otherId.externalId}): ${(err as Error).message}`);
      }
    }
  }
}
