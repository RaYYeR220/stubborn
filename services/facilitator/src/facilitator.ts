// Sponsoring x402 facilitator for Concordium: the stock `exact` scheme from
// @x402/concordium, with our sponsor account as fee payer, idempotent
// submission, and a finalization tracker that survives the node's early
// NOT_FOUND answers.

import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import {
  AccountAddress,
  BlockHash,
  TransactionHash,
  buildBasicAccountSigner,
  signMessage,
  verifyMessageSignature,
} from '@concordium/web-sdk';
import { Transaction } from '@concordium/web-sdk/transactions';
import { toConcordiumFacilitatorSigner, type FacilitatorConcordiumSigner } from '@x402/concordium';
import { ExactConcordiumScheme } from '@x402/concordium/exact/facilitator';
import { x402Facilitator } from '@x402/core/facilitator';
import type { PaymentPayload, PaymentRequirements, SettleResponse } from '@x402/core/types';
import type { FacilitatorConfig } from './config.ts';
import { pollUntilFinalized, readFinalizedPayment, TransactionRejectedError } from './finalization.ts';
import { submitIdempotently, type TransactionSender } from './submission.ts';
import type { Logger } from './log.ts';

/** Sponsor balance below which startup logs a warning, in microCCD. */
const LOW_BALANCE_MICRO_CCD = 10_000_000n;

export interface Facilitator {
  readonly core: x402Facilitator;
  readonly sponsor: string;
  readonly config: FacilitatorConfig;
  /** Checks node, network and sponsor key before serving. Throws on any mismatch. */
  preflight(): Promise<{ sponsorBalanceMicroCcd: bigint; genesis: string }>;
  /** Settles and maps "broadcast but not yet final" outcomes to the spec's `settlement_pending`. */
  settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse>;
}

/**
 * Wraps the stock signer: submission is idempotent and survives transport
 * errors (see submission.ts), and `waitForFinalization` polls block item
 * status by hash instead of calling the SDK helper that gives up on the first
 * NOT_FOUND (x402 #4492). Verification and sponsor signing stay stock.
 */
export function withReliableSettlement(
  base: FacilitatorConcordiumSigner,
  grpc: Pick<ConcordiumGRPCNodeClient, 'getBlockItemStatus'> & TransactionSender,
  log: Logger,
  defaultTimeoutMs: number,
): FacilitatorConcordiumSigner {
  return {
    ...base,
    async submitTransaction(signedTxJSON) {
      const finalized = Transaction.finalize(Transaction.signableFromJSON(signedTxJSON));
      const result = await submitIdempotently(grpc, finalized, {
        onRetry: ({ attempt, error }) => log.warn('submit.retry', { attempt, error }),
      });
      if (result.outcome !== 'accepted') {
        log.warn('submit.' + result.outcome, { transaction: result.hash, attempts: result.attempts, error: result.lastError });
      }
      if (result.localHash) log.warn('submit.hash_mismatch', { transaction: result.hash, localHash: result.localHash });
      return result.hash;
    },

    async waitForFinalization(txHash: string, timeoutMs = defaultTimeoutMs) {
      const started = Date.now();
      const result = await pollUntilFinalized(grpc, TransactionHash.fromHexString(txHash), {
        timeoutMs,
        onRetry: ({ attempt, reason, delayMs }) =>
          log.debug('finalization.poll', { transaction: txHash, attempt, reason, delayMs }),
      });

      if (result.kind === 'finalized') {
        let payment;
        try {
          payment = readFinalizedPayment(txHash, result.status);
        } catch (error) {
          if (error instanceof TransactionRejectedError) {
            log.warn('settle.rejected_on_chain', { transaction: txHash, rejectReason: error.rejectReason });
          }
          throw error;
        }
        log.info('settle.finalized', {
          transaction: txHash,
          blockHash: payment.blockHash,
          payer: payment.sender,
          payTo: payment.recipient,
          amount: payment.amount,
          asset: payment.asset,
          sponsor: payment.sponsor,
          sponsorCost: payment.sponsorCost,
          payerCost: payment.senderCost,
          energy: payment.energy,
          memo: payment.memo,
          polls: result.attempts,
          waitMs: Date.now() - started,
        });
        return {
          txHash,
          status: 'finalized' as const,
          sender: payment.sender,
          recipient: payment.recipient,
          amount: payment.amount,
          asset: payment.asset,
        };
      }

      if (result.status && result.status.status !== 'received') {
        log.warn('settle.not_final_at_deadline', { transaction: txHash, status: result.status.status, timeoutMs });
        return { txHash, status: 'committed' as const, sender: '' };
      }
      const seen = result.status?.status ?? result.lastError ?? 'not visible';
      throw new Error(`finalization_unconfirmed: ${seen} after ${timeoutMs}ms`);
    },
  };
}

/** True when a settle failure means "broadcast, outcome not known yet" rather than "failed". */
export function isPendingSettlement(result: SettleResponse): boolean {
  if (result.success || !result.transaction) return false;
  const reason = result.errorReason ?? '';
  return reason === 'finalization_timeout' || reason.startsWith('finalization_failed: finalization_unconfirmed');
}

export function normalizeSettleResult(result: SettleResponse): SettleResponse {
  if (isPendingSettlement(result)) {
    return { ...result, errorReason: 'settlement_pending', errorMessage: result.errorReason };
  }
  if (!result.success && result.errorReason?.startsWith('finalization_failed: transaction_rejected_on_chain')) {
    return { ...result, errorReason: 'invalid_transaction_state', errorMessage: result.errorReason };
  }
  return result;
}

export function createFacilitator(config: FacilitatorConfig, log: Logger): Facilitator {
  const creds = config.grpc.useTls ? credentials.createSsl() : credentials.createInsecure();
  const grpc = new ConcordiumGRPCNodeClient(config.grpc.host, config.grpc.port, creds, { timeout: 15_000 });

  const stock = toConcordiumFacilitatorSigner(config.sponsor.address, config.sponsor.privateKey, {
    host: config.grpc.host,
    port: config.grpc.port,
    useTls: config.grpc.useTls,
    network: config.network,
  });
  const signer = withReliableSettlement(stock, grpc, log, config.finalizationTimeoutMs);

  const scheme = new ExactConcordiumScheme({
    signer,
    requireFinalization: true,
    finalizationTimeoutMs: config.finalizationTimeoutMs,
    maxExpiryOffsetSeconds: config.maxExpiryOffsetSeconds,
  });

  const core = new x402Facilitator().register(config.network, scheme);

  if (config.allowedPayTo) {
    const allowed = new Set(config.allowedPayTo);
    const gate = async ({ requirements }: { requirements: PaymentRequirements }) =>
      allowed.has(requirements.payTo)
        ? undefined
        : { abort: true as const, reason: 'pay_to_not_allowed', message: 'this facilitator does not sponsor payments to that account' };
    core.onBeforeVerify(gate).onBeforeSettle(gate);
  }

  return {
    core,
    sponsor: config.sponsor.address,
    config,

    async preflight() {
      const consensus = await grpc.getConsensusStatus();
      const genesis = BlockHash.toHexString(consensus.genesisBlock);
      const expected = config.network.split(':')[1];
      if (!genesis.startsWith(expected)) {
        throw new Error(`node genesis ${genesis} does not match network ${config.network}`);
      }

      const sponsorAddress = AccountAddress.fromBase58(config.sponsor.address);
      const info = await grpc.getAccountInfo(sponsorAddress);
      const probe = `x402 facilitator key check ${Date.now()}`;
      const signature = await signMessage(sponsorAddress, probe, buildBasicAccountSigner(config.sponsor.privateKey));
      if (!(await verifyMessageSignature(probe, signature, info))) {
        throw new Error(`sponsor key does not control account ${config.sponsor.address}`);
      }

      const balance = info.accountAvailableBalance.microCcdAmount;
      if (balance < LOW_BALANCE_MICRO_CCD) {
        log.warn('sponsor.low_balance', { sponsor: config.sponsor.address, balanceMicroCcd: balance });
      }
      return { sponsorBalanceMicroCcd: balance, genesis };
    },

    async settle(payload, requirements) {
      return normalizeSettleResult(await core.settle(payload, requirements));
    },
  };
}
