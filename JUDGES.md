# Review in five minutes

No wallet, no install. Everything below runs on Concordium testnet.

1. **Run a purchase (1 min).** Open [stubborn-rayyer.vercel.app/demo](https://stubborn-rayyer.vercel.app/demo), keep “Fan in Aarhus”, pick `H1 · Home end`, press **Buy 1 at face value**. Watch each step stream in: the agent checks the box office against the Agent Registry, proves Verified Fan status for this payment, pays over x402 with the fee sponsored, and gets a ticket credential. Each step links to its transaction.
2. **Try to cheat it (1 min).** Press any red button, for example **Borrowed Verified Fan credential** or **Non-resident in the home end**. The box office refuses before any money moves, says why, and writes a signed receipt. The table underneath compares every attack with what a badge check alone would decide.
3. **Ask in plain words (30 s).** Pick “Fan in Odense, 16” and type “one seat in the Blue Line Lounge for Denmark v Sweden”. The agent tries, the box office refuses (18+ only), and the agent explains without buying anything else.
4. **Check a receipt yourself (30 s).** Open the [box office](https://stubborn-rayyer.vercel.app/box-office), click **receipt ↗** on any row. Your browser recomputes the hash, verifies the box office’s ed25519 signature, walks the Merkle path and compares the root with the one written on chain.
5. **Walk in (30 s).** Open the [gate](https://stubborn-rayyer.vercel.app/gate). The pass changes every 15 seconds. **Show at gate** admits once and shows the seat only; **Try a screenshot from a minute ago** is refused.
6. **Look at any agent (30 s).** [Check an agent](https://stubborn-rayyer.vercel.app/check) runs the box office’s registry checks on any token id in the Agent Registry.

For the chain alone: `pnpm install && pnpm verify:onchain` re-checks the agents, the credential registries, the recorded transactions and a sample receipt’s anchor.

| Where to look | What it shows |
|---|---|
| [PROOF.md](PROOF.md) | every contract, agent and transaction as a link |
| [CLAIMS.md](CLAIMS.md) | each claim we make and how it is evidenced |
| [docs/PATH-TO-PRODUCTION.md](docs/PATH-TO-PRODUCTION.md) | mainnet, component by component, with measured costs |
| `packages/core/src/rules.ts` | every check the box office runs, and the badge-only control |
| `services/box-office/src/office.ts` | the decision before payment, issuance after it, refunds, the gate |
| `packages/x402-ccd/src/extension.ts` | how the proof travels inside the x402 payment and what it is bound to |
| `packages/registry/src/deepcheck.ts` | the registry checks beyond the badge |
