export type ClientErrorCode =
  | 'invalid_payment_required'
  | 'no_acceptable_requirement'
  | 'invalid_amount'
  | 'asset_mismatch'
  | 'amount_exceeds_max'
  | 'credential_proof_malformed'
  | 'credential_proof_unsupported'
  | 'credential_challenge_unbound'
  | 'credential_challenge_expired'
  | 'credential_proof_unavailable'
  | 'payment_creation_failed'
  | 'request_body_not_replayable';

/** Raised by the paying client when it refuses to pay. Nothing has been signed or sent when this is thrown. */
export class X402ClientError extends Error {
  constructor(
    readonly code: ClientErrorCode,
    message?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message ?? code);
    this.name = 'X402ClientError';
  }
}

/** The facilitator could not be reached, timed out, or answered with something unusable. */
export class FacilitatorUnavailableError extends Error {
  constructor(
    readonly operation: 'supported' | 'verify' | 'settle',
    message: string,
    readonly timedOut = false,
  ) {
    super(`${operation}: ${message}`);
    this.name = 'FacilitatorUnavailableError';
  }
}
