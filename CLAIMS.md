# Claims

Each public claim, how strongly it is evidenced, and how to reproduce it.

- **VERIFIED-LIVE**: happens on testnet now; a link or a button shows it.
- **REPRODUCIBLE**: a script in this repository re-derives it.
- **MODELED**: computed from measurements, not observed at scale.
- **NOT CLAIMED**: we do not say this.

| Claim | Tier | Evidence |
|---|---|---|
| Fans prove “over 18” and “lives in Denmark” without revealing anything else | VERIFIED-LIVE | owner proofs verified in `Office.enroll`; Verified Fan credentials [`64b5e4f7…`](https://ccdexplorer.io/testnet/transaction/64b5e4f760309a698b4771ececad367034c6e99768084e87fdbfa3754358b466) and two more in [PROOF.md](PROOF.md); credentials hold `fanId, adult, homeFan, agentId, memberSince` only |
| Every purchase carries a fresh zero-knowledge proof bound to that exact payment | VERIFIED-LIVE · REPRODUCIBLE | `packages/x402-ccd/src/extension.ts` (challenge over network, payee, asset, amount, nonce, expiry, resource); the **Replayed proof** attack on /demo |
| The box office refuses before any money moves | VERIFIED-LIVE | refusals happen in the paywall’s verify step, before the facilitator settles (`packages/x402-ccd/src/paywall.ts`); refused attempts have no payment transaction |
| 12 of 12 attacks refused; a badge check alone lets 11 through | VERIFIED-LIVE · REPRODUCIBLE | `results/scoreboard.json`; re-run any row on /demo; the badge column calls Concordium’s hosted `check-badge` on the agent the attacker presents as |
| Payments are x402 on Concordium with the fee sponsored | VERIFIED-LIVE | [`faa16043…`](https://ccdexplorer.io/testnet/transaction/faa160437186f771cfbb47c3bab09f70bcb493a86211fe6ccc264f3408c03c17): payer’s fee 0, sponsor pays |
| Resale only at face value, paid agent to agent | VERIFIED-LIVE | listing above face refused (`resale.price`); resale payment [`44463427…`](https://ccdexplorer.io/testnet/transaction/44463427a61b6c5b89a1c0091945dff6d567c39521b3a921bc237d9dcb294be8) goes to the seller agent’s wallet |
| Tickets are revocable credentials; a resold ticket stops working at the gate | VERIFIED-LIVE | revoke [`65c3849a…`](https://ccdexplorer.io/testnet/transaction/65c3849aaef0cf5b29dc3b3a358e8ecbfea3c757517cfc91147b3aafd1bdfaa4); the **Using a ticket after reselling it** attack |
| The gate learns the seat and nothing about the person | VERIFIED-LIVE | gate presentations reveal `eventId, section, row, seat` only (`FanAgent.gatePass`) |
| Every sale, resale, entry and refusal is a signed receipt anchored on chain | VERIFIED-LIVE · REPRODUCIBLE | /receipts/<hash> verifies in the browser; `pnpm verify:onchain` |
| Fans’ agents refuse to pay a box office that is not a verified business | VERIFIED-LIVE | **Fake box office** attack; `FanAgent.checkBoxOffice` |
| A ticket costs about €0.05 in network fees | MODELED | measured energy of the payment and issuance transactions × the euro-pegged fee, see [path to production](docs/PATH-TO-PRODUCTION.md) |
| Protocol-Level Locks hold match-day payments in the fan’s account | NOT CLAIMED as running | code in `packages/locks-preview` against the P11 devnet API; not yet run on chain (the devnet identity provider needs an invitation login) |
| One ticket per person | NOT CLAIMED | the cap holds per agent and credential; one identity can open several accounts (see Honest limits in the README) |
| Real identity checks | NOT CLAIMED on testnet | testnet identity providers issue test identities; mainnet policy accepts only real providers |
