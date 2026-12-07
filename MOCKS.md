# Real and simulated

| Piece | Real or simulated |
|---|---|
| Agent Registry, CIS-8 bindings, agent wallets, Agent Cards | real, Concordium testnet |
| Identities of the fans and the box office | real testnet identities from Concordium’s **test** identity providers (no real KYC; the attributes were chosen for the demo) |
| Zero-knowledge proofs (owner, Verified Fan, tickets, gate passes) | real, verified on chain |
| Credential registries, issuance and revocation | real, testnet |
| x402 payments and sponsorship | real, testnet CCD (a euro stablecoin is a configuration change: `ASSET`) |
| Receipts and anchors | real, RegisterData on testnet |
| The fans | three demo personas whose keys the deployment holds, so anyone can drive them without a wallet |
| The language model behind plain-language requests | real (Venice’s chat completions API); it only chooses tool calls, and every limit is enforced in code |
| The venue, fixtures, section prices | fictional demo data |
| “Badge check only” column | real: Concordium’s hosted `check-badge` service, called on the agent each attack presents as |
| Attack scenarios | real requests to the live box office, constructed the way an attacker would (a fresh key, a borrowed credential, a replayed proof, another wallet) |
| The gate scan | the pass is real; on the demo page the “phone” fetches it from the fan’s agent instead of being held up to a camera |
| Protocol-Level Locks escrow | written against the P11 devnet API; not run on chain yet |
