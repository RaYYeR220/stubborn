import assert from 'node:assert/strict';
import { test } from 'node:test';

import { newHolderKey } from '@stubborn/issuer';

import { STUBBORN_REGISTRIES, ticketValues } from '../src/credentials.ts';
import { type IssuedCredential, heldCredential, issuedCredentialFromJson, issuedCredentialToJson } from '../src/issue.ts';

test('issued credentials survive JSON transport and pair only with their holder key', () => {
    const holder = newHolderKey();
    const issued: IssuedCredential = {
        kind: 'ticket',
        credentialType: 'StubbornTicket',
        registry: STUBBORN_REGISTRIES.ticket,
        holderId: holder.public,
        values: ticketValues({ eventId: 'DEN-SWE-0412', section: 'S2', row: '7', seat: '14', zone: 'side', faceValue: 2n ** 60n, currency: 'CCD', tier: 'centre' }),
        randomness: { eventId: 'aa' },
        signature: 'bb',
        issuerPublicKey: 'cc',
        validFrom: new Date(0).toISOString(),
        txHash: 'dd',
    };
    const back = issuedCredentialFromJson(JSON.parse(issuedCredentialToJson(issued)));
    assert.deepEqual(back, issued);
    assert.equal(back.values.faceValue, 2n ** 60n, 'u64 beyond 2^53 is exact');
    assert.equal(heldCredential(back, holder).registry.index, 13277n);
    assert.throws(() => heldCredential(back, newHolderKey()), /does not match/);
});
