// Creates the three devnet-p11-3 accounts the escrow demo uses (resumable):
//   fan        owns the money; funded with tDKK from the devnet faucet
//   agent      the fan's agent; holds only CCD for fees, never the fan's tokens
//   box-office the only allowed recipient; business identity
// Usage: pnpm tsx scripts/create-accounts.ts
import { AccountAddress, TokenId } from '@concordium/web-sdk';

import { ensureDevnetAccount } from '../src/accounts.ts';
import { DEVNET, assertDevnet, devnetClient, explorer } from '../src/devnet.ts';
import { tokenBalance } from '../src/escrow.ts';

export const TOKEN = 'tDKK';

const t0 = Date.now();
const log = (msg: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

await assertDevnet();
const plan: Array<[string, number, string[]]> = [
    ['devnet-fan', DEVNET.personalIdp, [TOKEN]],
    ['devnet-agent', DEVNET.personalIdp, []],
    ['devnet-box-office', DEVNET.businessIdp, []],
];

for (const [name, ipIdentity, pltTokens] of plan) {
    const p = await ensureDevnetAccount(name, { ipIdentity, pltTokens, log });
    const address = AccountAddress.fromBase58(p.account!.address);
    const info = await devnetClient().getAccountInfo(address);
    const bal = await tokenBalance(address, TokenId.fromString(TOKEN));
    log(
        `${name}: ${p.account!.address}  CCD ${info.accountAmount.microCcdAmount / 1_000_000n}  ` +
            `${TOKEN} available ${bal.available} / locked ${bal.locked}  ${explorer.account(p.account!.address)}`
    );
}
process.exit(0);
