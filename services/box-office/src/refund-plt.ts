/** Refunds in a protocol-level token: a token transfer from the box office wallet, with the refund reason as memo. */
import { AccountAddress, TransactionHash, buildBasicAccountSigner } from '@concordium/web-sdk';
import { Token, TokenId, TokenAmount, CborMemo } from '@concordium/web-sdk/plt';
import { grpc, waitFinalized, type Sender } from '@stubborn/chain';

export async function tokenRefund(from: Sender, to: string, amount: bigint, tokenId: string, memo: string): Promise<string> {
  const token = await Token.fromId(grpc(), TokenId.fromString(tokenId));
  const signer = 'signer' in from ? from.signer : buildBasicAccountSigner(from.signKey);
  const hash = await Token.transfer(
    token,
    AccountAddress.fromBase58(from.address),
    {
      recipient: AccountAddress.fromBase58(to),
      amount: TokenAmount.create(amount, token.info.state.decimals),
      memo: CborMemo.fromString(memo),
    },
    signer,
  );
  return (await waitFinalized(typeof hash === 'string' ? TransactionHash.fromHexString(hash) : hash)).txHash;
}
