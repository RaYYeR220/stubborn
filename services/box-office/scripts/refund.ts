/**
 * Operator tool: refunds a settled payment the box office could not deliver for.
 * usage: tsx scripts/refund.ts <payer account> <amount in microCCD> <payment tx>
 */
import { AccountAddress, CcdAmount, DataBlob, Transaction, buildBasicAccountSigner } from '@concordium/web-sdk';
import { submit, waitFinalized, explorer } from '@stubborn/chain';
import { loadAgentSecrets } from '@stubborn/registry';

const [payer, amount, paymentTx] = process.argv.slice(2);
if (!payer || !amount || !paymentTx) throw new Error('usage: refund.ts <payer> <microCCD> <payment tx>');
const agent = loadAgentSecrets('boxoffice-agent');
const memo = Buffer.from(`refund:${paymentTx.slice(0, 16)}`, 'utf8');
const blob = Buffer.concat([Buffer.from([0x60 + memo.length]), memo]);
const hash = await submit({ address: agent.wallet!.address, signer: buildBasicAccountSigner(agent.wallet!.signKey) }, (header) =>
  Transaction.transfer({ amount: CcdAmount.fromMicroCcd(BigInt(amount)), toAddress: AccountAddress.fromBase58(payer) }, new DataBlob(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength) as ArrayBuffer))
    .addMetadata(header)
    .build(),
);
const r = await waitFinalized(hash);
console.log(JSON.stringify({ refunded: amount, to: payer, tx: r.txHash, explorer: explorer.tx(r.txHash) }));
process.exit(0);
