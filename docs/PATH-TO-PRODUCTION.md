# Path to production

Stubborn runs end to end on Concordium testnet today. This is what it takes to sell real tickets to real fans' agents on mainnet, in the order we would do it.

## Who goes first

Concordium is the Official AI Partner of the Danish national ice-hockey team through April 2027 and has announced two programmes with the federation: a **Verified Fan Programme** ("fans prove they qualify for exclusive experiences and ticket allocations") and an **Agentic Commerce Pilot** ("a fan's AI agent could monitor availability and purchase tickets on their behalf, carrying verified credentials at the protocol level"). Concordium's own update of 25 November lists the pilot as "announced and not yet running".

Stubborn is a working implementation of both programmes in one box office. The natural first deployment is a single home-match allocation: a block of seats (say the home end) sold only to verified fans' agents, alongside the federation's existing ticketing. Nothing about the fixtures, the arena or the branding in this repository refers to a real team; the venue and matches are fictional demo data.

## Component by component

| Piece | Testnet today | Mainnet |
|---|---|---|
| Agent Registry | CIS-8004 `<12802,0>`, CIS-8 `<12801,0>`; four agents registered by us | CIS-8004 `<10082,0>`, CIS-8 `<10081,0>` are live (5,590 active agents on 30 Nov 2026). The box office registers once; fans register through the Agent Registry app. No code change: the registry addresses are configuration. |
| Owner identity | Test identity providers (ip 0 personal, ip 2 business), created by script | Mainnet identity providers: Notabene (1), Digital Trust Solutions (2), Global FinReg (3). `MAINNET_POLICY` in `packages/core/src/rules.ts` accepts exactly those. Fans prove "over 18" and "lives in Denmark" from their own wallet or the Concordium ID App. |
| Box office identity | Test business identity with an LEI | A Global FinReg company identity for the club or its ticketing operator, with its LEI. Fans' agents already refuse to pay a box office whose owner is not a business. |
| Verified Fan and Ticket credentials | Two `credential_registry` instances (`<13276,0>`, `<13277,0>`) | The same audited `credential_registry` module is deployed on mainnet; two `InitContract` transactions from the box office account. The issuer key moves into an HSM or a wallet-as-a-service signer (Concordium already integrates Dfns). |
| Payments | x402 `exact` on `ccd:4221…0f27` in test CCD, fees paid by our facilitator's sponsor account | x402 on `ccd:9dd9ca4d19e9393877d2c44b70f89acb`, priced in a euro stablecoin (EURQ, MiCA-licensed, or EURR). The settlement asset is one setting (`ASSET=EURQ:6:EUR`). The facilitator can be ours (a CCD float for fees) or Concordium's hosted one. |
| Spending limits | The owner's mandate is enforced by the agent before it signs; the box office enforces the per-fan cap | Protocol-Level Locks reach mainnet on 27 January 2027 (Concordium roadmap). `packages/locks-preview` already builds a match-day escrow on the P11 devnet API: the fan's money stays in their own account, locked to the box office, released by the agent, cancelled if the match is called off. |
| Agent carries the owner's proof | The box office issues the Verified Fan credential to the agent after one owner proof | When Concordium's Agent ID Service ships (roadmap, December 2026), the box office adds its issuer to `trustedRegistries` and accepts it directly. Our own issuer keeps working for fans who enrolled before. |
| Record | Signed receipts in a hash chain, Merkle roots anchored with RegisterData every three minutes | Unchanged. Receipts hold account addresses and agent ids, never personal data. |
| Gate | Web scanner + rotating pass from the agent | A steward app on the venue's existing scanners: one HTTPS call per scan, about 0.3 s including the revocation check. Offline mode caches the revocation list for the match. |

## What one ticket costs to run

Measured on testnet transactions (Concordium's fees are pegged to the euro; converted at €0.00191 per CCD, 7 December 2026):

| Step | Energy | CCD | € |
|---|---|---|---|
| x402 payment (sponsored transfer, paid by the facilitator) | 635 | 6.74 | 0.013 |
| Ticket credential issued (CIS-4 `registerCredential`) | 1,988 | 21.09 | 0.040 |
| **Per ticket** | | **27.83** | **≈ 0.05** |
| Verified Fan enrolment (once per fan) | 1,922 | 20.39 | 0.039 |
| Receipt anchor (once per batch of receipts) | 560 | 5.94 | 0.011 |

A resale adds one revocation (the seller's credential) and one issuance. Fans never hold CCD: the facilitator pays the payment fee, the box office pays for credentials.

## Milestones

1. **One allocation, one match.** Mainnet registries and credential registries, a business identity for the operator, EURQ settlement, the steward app at two gates. Success: every seat in the allocation sold to a verified fan's agent, zero personal data stored, resale only at face value.
2. **The exchange.** Fan-to-fan resale at face value for the full season, agent to agent, with the box office revoking and re-issuing in one step.
3. **Locks.** Match-day escrow on Protocol-Level Locks once they are live on mainnet: payment held in the fan's own account until puck drop.
4. **Any agent.** The MCP server and agent kit published so fans' existing assistants can buy through the same checks.

## Honest limits

- **One person, many accounts.** A Concordium identity can open several accounts, and the zero-knowledge proofs do not reveal that two accounts share an identity. The per-fan cap therefore holds per agent and per credential, not per human. Closing that gap needs a uniqueness attribute (for example a keyed hash of the identity document, seen once by the issuer) or an identity-provider-level pseudonym; both are policy choices for the operator, not something we decide in code.
- **Testnet identities are not real KYC.** On testnet anyone can create a test identity with any date of birth. The box office's mainnet policy accepts only the real identity providers.
- **Locks are devnet-only.** Our escrow code targets the P11 devnet API (`@concordium/web-sdk` 13.0.0-alpha.3); the devnet identity provider currently requires an invitation login, so the preview has not run against the chain yet.
- **A screenshot window.** A gate pass is valid for its 15-second window and the one before it; a screenshot forwarded within that half-minute still verifies once. The single-entry rule stops it from being used twice.
