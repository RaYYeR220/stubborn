/**
 * Writes short records to the chain with a RegisterData transaction (at most 256 bytes) and reads them back.
 * The box office uses it to anchor each batch of receipts: the batch's Merkle root, its sequence range and the
 * last receipt's hash prefix, so any receipt can be proven against a finalized block.
 */
import { DataBlob, Transaction, TransactionHash, TransactionSummaryType, BlockHash } from '@concordium/web-sdk';
import { grpc } from './network.ts';
import { submit, waitFinalized, withRetry, type Sender, type TxResult } from './cis4.ts';

export type Anchored = TxResult & { blockTime?: string };

export async function registerData(sender: Sender, data: string): Promise<Anchored> {
  const bytes = Buffer.from(data, 'utf8');
  if (bytes.length > 256) throw new Error(`RegisterData holds at most 256 bytes, got ${bytes.length}`);
  const blob = new DataBlob(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  const hash = await submit(sender, (header) => Transaction.registerData({ data: blob }).addMetadata(header).build());
  const result = await waitFinalized(hash);
  let blockTime: string | undefined;
  try {
    const info = await withRetry(() => grpc().getBlockInfo(BlockHash.fromHexString(result.blockHash)));
    blockTime = info.blockSlotTime.toISOString();
  } catch {
    blockTime = undefined;
  }
  return { txHash: result.txHash, blockHash: result.blockHash, explorer: result.explorer, blockTime };
}

/** Reads back the data registered by a RegisterData transaction, or null if it is not one. */
export async function readRegisteredData(txHash: string): Promise<{ data: string; sender: string; blockHash: string } | null> {
  const status = await withRetry(() => grpc().getBlockItemStatus(TransactionHash.fromHexString(txHash)));
  if (status.status !== 'finalized') return null;
  const summary = status.outcome.summary as unknown as {
    type: string;
    transactionType?: string;
    sender?: { toString(): string };
    dataRegistered?: { data: string };
  } | null;
  if (!summary || summary.type !== TransactionSummaryType.AccountTransaction || summary.transactionType !== 'registerData' || !summary.dataRegistered) {
    return null;
  }
  return {
    data: Buffer.from(summary.dataRegistered.data, 'hex').toString('utf8'),
    sender: String(summary.sender),
    blockHash: BlockHash.toHexString(status.outcome.blockHash),
  };
}
