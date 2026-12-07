import { credentials } from '@grpc/grpc-js';
import { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';

export const TESTNET = {
  name: 'Testnet' as const,
  caip2: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
  grpcHost: 'grpc.testnet.concordium.com',
  grpcPort: 20000,
  explorer: 'https://ccdexplorer.io/testnet',
  walletProxy: 'https://wallet-proxy.testnet.concordium.com',
  registry: { cis8004: { index: 12802n, subindex: 0n }, cis8: { index: 12801n, subindex: 0n } },
  registryMcp: 'https://agent-registry-mcp.concordium.com/mcp',
};

let client: ConcordiumGRPCNodeClient | undefined;

/** Shared gRPC client for the Concordium testnet node (TLS). */
export function grpc(): ConcordiumGRPCNodeClient {
  client ??= new ConcordiumGRPCNodeClient(TESTNET.grpcHost, TESTNET.grpcPort, credentials.createSsl(), { timeout: 30_000 });
  return client;
}

export const explorer = {
  tx: (hash: string) => `${TESTNET.explorer}/transaction/${hash}`,
  account: (addr: string) => `${TESTNET.explorer}/account/${addr}`,
  instance: (index: bigint | number, subindex: bigint | number = 0) => `${TESTNET.explorer}/instance/${index}/${subindex}`,
};
