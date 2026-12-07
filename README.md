# Stubborn

**Box offices guess who’s a bot. Stubborn asks for proof.**

<!-- headline:start -->
**12 of 12 attacks refused before any money moved. A badge check alone lets 11 of them through.**
<!-- headline:end -->

Saturday morning, the Sweden match goes on sale. Mikkel asks his assistant for two seats behind the home goal. At the box office his agent and a scalper’s script look the same: software that wants seats and can pay. So the box office does what box offices do today. It guesses, puts up a wall (“our system thinks you are a robot… to keep things fair for fans”), and turns both of them away.

Stubborn is a box office for fans’ AI agents on Concordium. It does not guess. Before it sells a seat it asks the agent to prove, for that exact payment, that a verified person stands behind it and is allowed in that section, and it learns nothing else about them. The fan verifies once. Their agent buys at face value, resells only at face value, and walks them in with a pass that changes every fifteen seconds.

**Try it:** [stubborn-rayyer.vercel.app/demo](https://stubborn-rayyer.vercel.app/demo) — every button runs on Concordium testnet, no wallet needed. Send a fan’s agent to buy, ask it in plain words, or fire any of twelve attacks and watch them bounce.

**Watch it:** [the 3-minute demo](https://youtu.be/ggWQzWBZ6d8), recorded on the live site.

<!-- stats:start -->
10 tickets sold to verified fans’ agents · 1 resold at face value · 2 admitted at the gate · 79 attempts refused, each with a signed receipt · 18 receipt batches anchored on chain <sub>(`results/stats.json`, 2026-12-07)</sub>
<!-- stats:end -->

## What a fan gets

1. **Verify once.** The fan proves “over 18” and “lives in Denmark” from their own Concordium identity, as a zero-knowledge presentation. No name, no date of birth, no address leaves the wallet. The box office issues their agent a revocable **Verified Fan** credential that holds only those two facts.
2. **Buy at face value.** The agent checks the box office first (a registered agent, owned by a verified business, paid into its registered wallet), then pays over **x402**. The network fee is sponsored, so the fan never holds CCD. Every ticket is its own revocable credential, held by the agent.
3. **Walk in.** At the gate the fan’s phone shows a fresh zero-knowledge proof of the ticket for that gate and that moment. The steward learns the seat. A screenshot goes stale, a resold ticket is revoked, and a ticket works once.

Resale goes agent to agent, at face value or below: the buyer pays the seller’s agent directly, the box office revokes the old credential and issues a new one. A ticket bought to flip has nowhere to go.

## The checks, against a badge check alone

Every agent in Concordium’s Agent Registry carries the **Verified by Concordium** badge, and a counterparty can check it in one call. That tells you an accountable owner exists. It does not tell you whether this request comes from that agent, whether the proof was made for this payment, whether the owner may sit in the home end, or whether the money comes from the agent’s own wallet. Stubborn checks all of it, from finalized chain state and a fresh proof, before any money moves.

<!-- scoreboard:start -->
| Attack | Stubborn | Badge check only |
|---|---|---|
| Scalper bot with no agent behind it | refused by the box office: not in the Agent Registry | refuses |
| Bot claiming a real fan’s agent | refused by the box office: request not signed by the agent’s bound key | lets it through |
| Borrowed Verified Fan credential | refused by the box office: credential issued to another agent | lets it through |
| Replayed proof | refused by the box office: proof not made for this payment | lets it through |
| Paying from someone else’s wallet | refused by the box office: payer is not the agent’s registered wallet | lets it through |
| Non-resident in the home end | refused by the box office: home end is for residents | lets it through |
| Under 18 in the bar lounge | refused by the box office: lounge is 18+ | lets it through |
| Buying past the per-fan cap | refused by the box office: more than four per fan | lets it through |
| Reselling above face value | refused by the box office: above face value | lets it through |
| Screenshot of a gate pass | refused by the gate: pass from an earlier window | lets it through |
| Using a ticket after reselling it | refused by the gate: ticket revoked on resale | lets it through |
| Fake box office | refused by the fan agent: seller is not a verified business | lets it through |

<sub>Run against the live box office on Concordium testnet, 2026-12-07 16:10 UTC (`results/scoreboard.json`). Re-run any row from the Try it page.</sub>
<!-- scoreboard:end -->

## How it works

```mermaid
flowchart LR
  Owner([Fan's Concordium identity]) -- "ZK proof: 18+, lives in DK" --> BO
  subgraph Agent[Fan's agent]
    K[agent key K<br/>bound in CIS-8]
    FC[Verified Fan credential<br/>CIS-4]
    T[Ticket credentials<br/>CIS-4]
    W[payment wallet<br/>agentWallet]
  end
  Agent -- "signed request + fresh proof<br/>in the x402 payment" --> BO[Box office<br/>agent #1950, business identity]
  BO -- "deep checks" --> REG[(Agent Registry<br/>CIS-8004 · CIS-8)]
  BO -- "verify presentation" --> CR[(Credential registries<br/>Verified Fan · Ticket)]
  W -- "x402 exact, fee sponsored" --> FAC[Facilitator] --> CHAIN[(Concordium)]
  BO -- "issue / revoke tickets" --> CR
  BO -- "signed receipts → Merkle root<br/>RegisterData" --> CHAIN
  Gate[Gate] -- "rotating pass" --> BO
  W -. "match-day escrow (P11 devnet preview)" .-> LOCK[(Protocol-Level Locks)]
```

Solid lines run on testnet today. The dotted line is the Protocol-Level Locks preview (see [path to production](docs/PATH-TO-PRODUCTION.md)).

Concordium’s own series on agentic commerce asks the four questions a shop puts to an AI agent. Here is how Stubborn answers each one:

| The shop asks | Stubborn |
|---|---|
| Is someone accountable behind it? | Agent Registry deep check: Active, current owner on the CIS-2 ledger, Agent Card hash, the request signed by the agent’s **CIS-8**-bound key, the owner’s identity provider read from chain (business or person, still valid). |
| Is the owner old enough, and may they sit there? | A fresh zero-knowledge presentation from the agent’s Verified Fan credential, bound to this payment: 18+ for the lounge, residency for the home end, nothing revealed beyond a random fan id. |
| Can it pay? | x402 `exact` on Concordium, sponsored, paid from the agent’s registered **agentWallet** and checked against it. |
| How much may it spend? | The owner’s mandate (per ticket, per match) is enforced by the agent before it signs; the box office enforces four per fan. Protocol-Level Locks take this on chain when they launch. |

## Concordium components

| Component | How Stubborn uses it | Testnet |
|---|---|---|
| Concordium ID, zero-knowledge proofs | The owner’s one-time proof (account credential, range on date of birth, set membership on residence), verified on chain | identity providers 0 (personal), 2 (business) |
| Web3 ID credentials (CIS-4) | Verified Fan credential per agent; one Ticket credential per seat; holder- and issuer-revocable; issued with our WebAssembly issuer built from `concordium_base` | [`<13276,0>`](https://ccdexplorer.io/testnet/instance/13276/0) · [`<13277,0>`](https://ccdexplorer.io/testnet/instance/13277/0) |
| Agent Registry (CIS-8004) and Verified by Concordium badge | Box office and fans’ agents registered with Agent Cards; deep checks before every deal | [`<12802,0>`](https://ccdexplorer.io/testnet/instance/12802/0) — agents #1950–#1953 |
| CIS-8 key registry | Each agent’s ed25519 key bound to its owner; every request is signed with it | `<12801,0>` |
| Agent Registry MCP (hosted) | Fans’ agents ask Concordium’s MCP service `check_badge` on the box office as a second opinion; the badge-only column of the scoreboard uses the same service | `agent-registry-mcp.concordium.com` |
| A2A | Every Agent Card names a JSON-RPC endpoint: the box office answers what is on sale and how to buy; a fan’s agent takes requests in plain words and acts within its mandate | `/api/a2a/<agent>` |
| `agentWallet` | Each agent pays and is paid through its own account (opened from the owner’s identity); the box office checks the payer against it | |
| x402 (`@x402/concordium`) | Payments for sales and fan-to-fan resales, with a `concordium-credential-proof` extension carrying the proof inside the payment | `ccd:4221332d34e1694168c2a0c0b3fd0f27` |
| Sponsored transactions | Our facilitator pays every payment’s fee; fans never hold CCD | |
| RegisterData | Merkle roots of the receipt log, every three minutes | |
| Protocol-Level Locks | Match-day escrow, written against the P11 devnet API (preview) | |

Everything the claims above rest on is linked in [PROOF.md](PROOF.md). To re-check it yourself from the chain, with no keys:

```bash
pnpm install
pnpm verify:onchain
```

## Use it from your own agent

Any MCP-capable agent can act as a fan’s agent through the same checks:

```json
{ "mcpServers": { "stubborn": { "url": "https://34-88-95-218.sslip.io/mcp?persona=mikkel-agent" } } }
```

Tools: `list_matches`, `check_box_office`, `buy_tickets`, `my_tickets`, `list_resale_offers`, `resell_ticket`, `buy_resale`. For a local stdio server: `PERSONA=mikkel-agent pnpm --filter @stubborn/agent mcp`.

The agent kit (`packages/agent-kit`) is the same logic as a library: `new FanAgent({...}).buy({ eventId, section, quantity })`.

## Found along the way

Things we hit in Concordium’s stack while building this, reported upstream:

- `@concordium/web-sdk` 12.1.0 computes a hash the node never knows for sponsored (V1) transactions, reproduced on testnet: [concordium-node-sdk-js#728](https://github.com/Concordium/concordium-node-sdk-js/issues/728#issuecomment-7483684411).
- x402’s Concordium settle can report a finalized payment as failed (load-balancer NOT_FOUND window, 502 on submit): [x402#4492](https://github.com/x402-foundation/x402/issues/4492#issuecomment-7483703143).
- Identity in x402: our request-bound `concordium-credential-proof` extension as an implementation report for the proposal: [x402#4182](https://github.com/x402-foundation/x402/issues/4182#issuecomment-7483693979).
- On testnet the Agent Registry’s sponsor service answers 404 for the testnet network, so registration falls back to self-paid; reported to the Concordium team.

## Repository

| Path | What |
|---|---|
| `packages/core` | Venue, purchase rules (and the badge-only control), resale, receipts, Merkle batches, gate passes, request signing |
| `packages/chain` | Concordium client: credential registries, presentations (prove and verify), anchoring |
| `crates/issuer`, `packages/issuer` | Web3 ID credential issuer (Rust `concordium_base` → WebAssembly) |
| `packages/registry` | Agent Cards, registration, CIS-8 bindings, agent wallets, deep checks |
| `packages/x402-ccd` | x402 on Concordium: paywall with credential proofs, agent client with a spending cap |
| `packages/agent-kit` | A fan’s agent as a library |
| `packages/locks-preview` | Match-day escrow on Protocol-Level Locks (P11 devnet) |
| `services/box-office` | The box office |
| `services/facilitator` | x402 facilitator with a sponsor account |
| `services/agent` | Fans’ agents: runs, plain-language chat, attacks, MCP server |
| `apps/web` | The site: try it, box office console, gate, fans, receipt verifier, agent check |
| `scripts` | `verify:onchain`, results snapshot, README rendering |

## Run it

Node 22+, pnpm 12. Testnet accounts and keys go in `secrets/` (never committed); the scripts in `packages/registry/scripts` create and register them.

```bash
pnpm install
pnpm --filter @stubborn/facilitator start          # :4021
pnpm --filter @stubborn/box-office start           # :8787
pnpm --filter @stubborn/agent start                # :8788
NEXT_PUBLIC_API_URL=http://localhost:8787 pnpm --filter @stubborn/web dev
```

| Variable | Service | Meaning |
|---|---|---|
| `STUBBORN_SECRETS_DIR` | all | where account and agent keys live |
| `FACILITATOR_URL` | box office | x402 facilitator |
| `PUBLIC_URL` | box office, agents | public origin (x402 binds proofs to it) |
| `ASSET` | box office | settlement asset, `CCD` or a token as `ID:decimals:symbol` |
| `BOX_OFFICE_URL` | agents | where fans’ agents buy |
| `VENICE_API_KEY`, `LLM_MODEL` | agents | language model for plain-language requests (optional) |

## Honest limits

- One Concordium identity can open several accounts, and the proofs do not link them, so the per-fan cap holds per agent and credential, not per person. See [path to production](docs/PATH-TO-PRODUCTION.md) for the options.
- Testnet identities are test identities: anyone can create one with any date of birth. On mainnet the box office accepts only the real identity providers.
- Protocol-Level Locks run only on the P11 devnet, whose identity provider currently needs an invitation login; the escrow code is written against that API but has not run on chain yet.
- A pass is accepted in its fifteen-second window and the one before; the single-entry rule stops it being used twice.
- The venue and the fixtures are fictional demo data.

## License

MIT
