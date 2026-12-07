// Endpoints for Concordium devnet-p11-3, the protocol 11 devnet that
// @concordium/web-sdk 13.0.0-alpha.3 targets. Protocol-Level Locks exist only
// there until P11 reaches testnet/mainnet. Never point this package at mainnet.
//
// Why p11-3 and not the other P11 devnets:
// - devnet-p11-1 runs node 11.1.0 and does not answer getLockList.
// - devnet-p11-2 (the "Devnet P11" network on CCDExplorer) still uses the older
//   lock encoding (expiry outside the config, a `return` role), which alpha.3
//   no longer produces.
// - devnet-p11-3 runs node 11.2.3 and returns the `{ lock, config, funds }`
//   shape that alpha.3 decodes.
import { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { credentials } from '@grpc/grpc-js';

export const DEVNET = {
    name: 'devnet-p11-3',
    grpcHost: 'grpc.devnet-p11-3.concordium.com',
    grpcPort: 20000,
    genesisHash: '6c683fd93a03e3206ddefd4ee95a688fab4d75edf11cd2c12fa235aae8c74b4c',
    walletProxy: 'https://wallet-proxy.devnet-p11-3.concordium.com',
    // Concordium's allow-list faucet backend: mints and transfers 1000 tDKK / IMT
    // to an account that has never held the token.
    pltFaucet: 'https://faucet-api.devnet-p11-3.concordium.com',
    explorer: 'https://devnet-p11-3.ccdscan.io',
    // Test identity providers listed by this wallet proxy.
    personalIdp: 1,
    businessIdp: 2,
} as const;

// Lock ids, account addresses and transaction hashes link into CCDScan's drawer view.
export const explorer = {
    tx: (hash: string) => `${DEVNET.explorer}/?dcount=1&dentity=transaction&dhash=${hash}`,
    account: (address: string) => `${DEVNET.explorer}/?dcount=1&dentity=account&daddress=${address}`,
};

let shared: ConcordiumGRPCNodeClient | undefined;

export function devnetClient(): ConcordiumGRPCNodeClient {
    shared ??= new ConcordiumGRPCNodeClient(DEVNET.grpcHost, DEVNET.grpcPort, credentials.createSsl(), {
        timeout: 30_000,
    });
    return shared;
}

/** Refuses to run against any chain other than devnet-p11-3. */
export async function assertDevnet(client: ConcordiumGRPCNodeClient = devnetClient()) {
    const status = await client.getConsensusStatus();
    const genesis = status.genesisBlock.toString();
    if (genesis !== DEVNET.genesisHash) {
        throw new Error(`Connected node is not ${DEVNET.name} (genesis ${genesis}); refusing to continue.`);
    }
    if (status.protocolVersion < 11n) {
        throw new Error(`${DEVNET.name} reports protocol ${status.protocolVersion}; locks need protocol 11.`);
    }
    return status;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
