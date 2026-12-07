/* tslint:disable */
/* eslint-disable */

/**
 * Returns `{"secret": hex, "public": hex}` as a JSON string.
 */
export function newKey(): string;

/**
 * Takes a JSON [`SignRequest`] and returns a JSON [`SignedCredential`].
 */
export function signCredential(request_json: string): string;
