// PREVIEW: match-day escrow on Protocol-Level Locks, Concordium devnet-p11-3.
//
//   1. the fan locks 2 tickets' worth of tDKK in their own account
//      (recipient: box office only; agent may Send; fan may Fund/Cancel; expiry: kick-off)
//   2. the fan's agent pays for one ticket straight out of the lock (LockSend)
//   3. the agent tries to pay someone else -> refused by the SDK pre-check and by the chain
//   4. the fan cancels -> the rest is ordinary available balance again
//
// Prerequisite: scripts/create-accounts.ts (devnet-fan, devnet-agent, devnet-box-office).
// Usage: pnpm tsx scripts/demo.ts [--ticket 150.00] [--kickoff-hours 72]
import fs from 'node:fs';
import path from 'node:path';

import { SECRETS_DIR, loadAccount } from '../src/accounts.ts';
import { DEVNET, assertDevnet, explorer } from '../src/devnet.ts';
import {
    cancelEscrow,
    createMatchEscrow,
    lockInfo,
    payFromEscrow,
    stringify,
    tokenBalance,
    type TxResult,
} from '../src/escrow.ts';
import { AccountAddress } from '@concordium/web-sdk';

const TOKEN = 'tDKK';
const args = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : fallback;
};
const ticketPrice = Number(arg('ticket', '150.00'));
const kickoff = new Date(Date.now() + Number(arg('kickoff-hours', '72')) * 3_600_000);

const t0 = Date.now();
const stamp = () => `[${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s]`;
const say = (msg: string) => console.log(`${stamp()} ${msg}`);
const b58 = (a: AccountAddress.Type) => AccountAddress.toBase58(a);

await assertDevnet();
const fan = loadAccount('devnet-fan');
const agent = loadAccount('devnet-agent');
const boxOffice = loadAccount('devnet-box-office');

const report: Record<string, unknown> = { network: DEVNET.name, token: TOKEN, startedAt: new Date().toISOString(), steps: [] };
const steps = report.steps as unknown[];

async function balances(label: string) {
    const rows = {
        fan: await tokenBalance(fan.address, TOKEN),
        boxOffice: await tokenBalance(boxOffice.address, TOKEN),
        agent: await tokenBalance(agent.address, TOKEN),
    };
    say(`balances ${label}`);
    for (const [who, b] of Object.entries(rows)) {
        const locks = b.locks.length ? `  locks ${b.locks.map((l) => `${l.lockId}=${l.amount}`).join(', ')}` : '';
        console.log(`         ${who.padEnd(10)} total ${b.balance.padStart(10)}  available ${b.available.padStart(10)}  locked ${b.locked.padStart(10)}${locks}`);
    }
    return rows;
}

function tx(label: string, r: TxResult) {
    say(`${label}: ${r.outcome} in ${(r.elapsedMs / 1000).toFixed(1)}s`);
    console.log(`         tx ${r.txHash}`);
    console.log(`         ${r.explorerUrl}`);
    if (r.rejectReason) console.log(`         reject reason ${stringify(r.rejectReason)}`);
    for (const e of r.events) console.log(`         event ${stringify(e)}`);
}

console.log(`PREVIEW: Protocol-Level Locks on ${DEVNET.name} (not testnet, not mainnet)`);
console.log(`fan        ${b58(fan.address)}  ${explorer.account(b58(fan.address))}`);
console.log(`agent      ${b58(agent.address)}  ${explorer.account(b58(agent.address))}`);
console.log(`box office ${b58(boxOffice.address)}  ${explorer.account(b58(boxOffice.address))}`);
steps.push({ step: 'start', balances: await balances('before') });

// 1. lock two tickets' worth in the fan's own account
const total = (ticketPrice * 2).toFixed(2);
say(`1. fan locks ${total} ${TOKEN} for 2 tickets; recipient = box office; expiry = kick-off ${kickoff.toISOString()}`);
const escrow = await createMatchEscrow({
    owner: fan,
    agent: agent.address,
    boxOffice: boxOffice.address,
    token: TOKEN,
    amount: total,
    expiry: kickoff,
    memo: 'Stubborn match-day escrow',
    metadata: { kind: 'match-day-escrow', tickets: 2, ticketPrice: ticketPrice.toFixed(2), kickoff: kickoff.toISOString() },
});
tx('LockCreate + LockFund', escrow);
say(`lock ${escrow.lockId}`);
console.log(`         ${stringify(await lockInfo(escrow.lockId))}`);
steps.push({ step: 'create', lockId: escrow.lockId, tx: escrow, lock: await lockInfo(escrow.lockId), balances: await balances('after create') });

// 2. the agent pays one ticket out of the lock
say(`2. agent pays ticket 1/2 (${ticketPrice.toFixed(2)} ${TOKEN}) to the box office via LockSend`);
const paid = await payFromEscrow({
    lockId: escrow.lockId,
    agent,
    to: boxOffice.address,
    amount: ticketPrice.toFixed(2),
    memo: `ticket 1/2 lock ${escrow.lockId}`,
});
tx('LockSend', paid);
steps.push({ step: 'pay', tx: paid, lock: await lockInfo(escrow.lockId), balances: await balances('after ticket 1') });

// 3. the agent tries to divert funds to an account that is not a recipient (itself)
say('3. agent tries to send the second ticket to itself (not a lock recipient)');
let precheck: string;
try {
    await payFromEscrow({ lockId: escrow.lockId, agent, to: agent.address, amount: ticketPrice.toFixed(2), memo: 'diverted' });
    precheck = 'NOT CAUGHT';
} catch (e: any) {
    precheck = `${e.name}: ${e.message}`;
}
say(`   SDK pre-check: ${precheck}`);
const diverted = await payFromEscrow({
    lockId: escrow.lockId,
    agent,
    to: agent.address,
    amount: ticketPrice.toFixed(2),
    memo: 'diverted',
    validate: false,
});
tx('LockSend to non-recipient (submitted anyway)', diverted);
if (diverted.outcome !== 'rejected') throw new Error('Chain accepted a LockSend to a non-recipient; the escrow guarantee does not hold.');
steps.push({ step: 'divert', precheck, tx: diverted, balances: await balances('after refused diversion') });

// 4. the match is cancelled: the fan cancels the lock
say('4. match cancelled: fan cancels the lock');
const cancelled = await cancelEscrow({ lockId: escrow.lockId, owner: fan, memo: 'match cancelled' });
tx('LockCancel', cancelled);
const after = await lockInfo(escrow.lockId);
say(`lock after cancel: ${after === null ? 'gone' : stringify(after)}`);
steps.push({ step: 'cancel', tx: cancelled, lock: after, balances: await balances('after cancel') });

report.finishedAt = new Date().toISOString();
report.totalMs = Date.now() - t0;
const out = path.join(SECRETS_DIR, 'locks-demo-last.json');
fs.writeFileSync(out, stringify(report));
say(`done; report written to ${out}`);
process.exit(0);
