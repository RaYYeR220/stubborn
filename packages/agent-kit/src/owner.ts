/**
 * The owner's side of enrolment for an identity held in software (test identities, or a person's own wallet
 * export). Proves only what holds and what the box office asked: a date of birth at least N years ago and
 * residence in the home country. When neither holds, it still proves that the identity document is valid, so the
 * fan can join without revealing anything.
 */
import { getPastDate } from '@concordium/web-sdk';
import type { EnrollChallenge } from '@stubborn/core';
import { presentAccountCredential, unprovableStatements, accountStatement, type AccountPersona } from '@stubborn/chain/presentation';
import type { OwnerPresenter } from './fan.ts';

const MIN_DATE = '18000101';
const FAR_FUTURE = '99991231';

export function softwareOwner(persona: AccountPersona): OwnerPresenter {
  return {
    async present(challenge: EnrollChallenge) {
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const candidates = [
        (b: { addRange: (t: never, l: never, u: never) => void }) => b.addRange('dob' as never, MIN_DATE as never, getPastDate(challenge.asks.adult.minAge, 1) as never),
        (b: { addMembership: (t: never, s: never) => void }) => b.addMembership('countryOfResidence' as never, challenge.asks.homeFan.countries as never),
      ];
      const provable = candidates.filter((spec) => {
        const statement = accountStatement(persona.identityProviderIndex, spec as never).statement;
        return unprovableStatements(statement as never, persona.attributes).length === 0;
      });
      const statements = (b: never) => {
        for (const spec of provable) (spec as (x: never) => void)(b);
        if (provable.length === 0) (b as { addRange: (t: string, l: string, u: string) => void }).addRange('idDocExpiresAt', today, FAR_FUTURE);
      };
      const vp = await presentAccountCredential({ persona, statements: statements as never, challenge: challenge.challenge });
      return vp.toString();
    },
  };
}
