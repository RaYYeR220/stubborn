# Proof

Every claim in the README, as a link you can open. All on Concordium **testnet** (`ccd:4221332d34e1694168c2a0c0b3fd0f27`). To re-check the lot from the chain with no keys: `pnpm verify:onchain`.

## Contracts

| What | Address |
|---|---|
| Agent Registry (CIS-8004, Concordium’s) | [`<12802,0>`](https://ccdexplorer.io/testnet/instance/12802/0) |
| CIS-8 key registry (Concordium’s) | [`<12801,0>`](https://ccdexplorer.io/testnet/instance/12801/0) |
| Verified Fan credentials (CIS-4, ours) | [`<13276,0>`](https://ccdexplorer.io/testnet/instance/13276/0) · created in [`3803c44d…`](https://ccdexplorer.io/testnet/transaction/3803c44d2bac1bb0e798a0bab85b15711296ecb95d8f7e0b3a0d84203d707786) |
| Ticket credentials (CIS-4, ours) | [`<13277,0>`](https://ccdexplorer.io/testnet/instance/13277/0) · created in [`7ea048d6…`](https://ccdexplorer.io/testnet/transaction/7ea048d63d3dc35e7b638a7069230e0f7c5c9d5ddbb3c4d9e5b2335ee22fd7f5) |

Both credential registries run Concordium’s standard `credential_registry` module (`9630530e…`); the box office’s business account is their issuer.

## Agents

| Agent | Badge | Owner | Payment wallet | Card |
|---|---|---|---|---|
| #1950 box office | `JyP9WsN1tgAeKCeEYCToj` | [business identity](https://ccdexplorer.io/testnet/account/3vTdVrny85CBMMw5zmcEDq2U2MCmNVP3hF4vqZ3vnVFn625hwh) | [`39Vq9q…`](https://ccdexplorer.io/testnet/account/39Vq9qbJVxa8voBmKajBtyVzvhP2GXV5wN1JQJgTkhmD4Z75Mg) | [json](https://stubborn-rayyer.vercel.app/agents/boxoffice-agent.json) |
| #1953 fan (18+, lives in DK) | `JyP9WveTgkfRoaMVnQTf3` | [person](https://ccdexplorer.io/testnet/account/44V1krwc8YDgGCVug6kmyNGpQSe4b5mbzE3LiTCNvsBGqYsTod) | [`33jXtf…`](https://ccdexplorer.io/testnet/account/33jXtfPa7PDr2rM4oSqeTsSpufVgkTqJyoo1KLCKcajex1bBfo) | [json](https://stubborn-rayyer.vercel.app/agents/mikkel-agent.json) |
| #1951 fan (18+, lives in SE) | `JyP9WtTVphfa9KsxmkufD` | [person](https://ccdexplorer.io/testnet/account/4YGj5mL9ii6Q6cm9yBub2ReyRQPS9QYJ5tATGxRMSo4R3A1uGD) | [`4BcPDe…`](https://ccdexplorer.io/testnet/account/4BcPDersYvagSraJRPfJR6LzZ1pgUCsRaJotQUu6theo8axJUz) | [json](https://stubborn-rayyer.vercel.app/agents/sofie-agent.json) |
| #1952 fan (16, lives in DK) | `JyP9WuYykjAVyT7jn8ZEe` | [person](https://ccdexplorer.io/testnet/account/4tDSHRA5YEMMDy2PpmaJGi9ubhHKUEcjTBXDQoDMYVxufXB9tb) | [`4FXdZZ…`](https://ccdexplorer.io/testnet/account/4FXdZZV7pVmQZ5KixAQGfwn7StfGSSeF5mRJE85JDdt9be3uUE) | [json](https://stubborn-rayyer.vercel.app/agents/teen-agent.json) |

Each card’s SHA-256 as served equals the `metadata_hash` committed in the registry; each agent’s key is bound to its owner in CIS-8; each payment wallet is a separate account opened from the owner’s identity.

## One match day, transaction by transaction

| Step | Transaction |
|---|---|
| Fan #1953 enrols: Verified Fan credential (18+ ✓, lives in DK ✓) | [`64b5e4f7…`](https://ccdexplorer.io/testnet/transaction/64b5e4f760309a698b4771ececad367034c6e99768084e87fdbfa3754358b466) |
| Fan #1951 enrols (18+ ✓, lives in DK ✕) | [`d1038633…`](https://ccdexplorer.io/testnet/transaction/d1038633fed284b2322109ea7add512e56248ddba3e5602a0769b8f7b95ef309) |
| Fan #1952 enrols (18+ ✕, lives in DK ✓) | [`64707797…`](https://ccdexplorer.io/testnet/transaction/6470779729191cb38120ae68fbfdac433a44bad7ae35d2fde27cb4661829353e) |
| #1953 pays 49 CCD for two home-end seats over x402 (fee sponsored, payer’s fee 0) | [`faa16043…`](https://ccdexplorer.io/testnet/transaction/faa160437186f771cfbb47c3bab09f70bcb493a86211fe6ccc264f3408c03c17) |
| Ticket H1 · 1 · 1 issued to #1953 | [`ee8eabd7…`](https://ccdexplorer.io/testnet/transaction/ee8eabd79de6fae2b7c1a47d29a0eeed4455c4c5d2a427250cc528af0f31c5b9) |
| Ticket H1 · 1 · 2 issued to #1953 | [`c42455d1…`](https://ccdexplorer.io/testnet/transaction/c42455d1b2e09310e1b9cc23dba0ffe59d640efdd820c714d35ffe05095fba2b) |
| #1951 pays 49.5 CCD for a side seat | [`bb594236…`](https://ccdexplorer.io/testnet/transaction/bb594236c86c9569e50c9dfec02e14c6a99bbb14d081f0e0f025e58810c238c3) → ticket [`389f7b10…`](https://ccdexplorer.io/testnet/transaction/389f7b10a91a77a070e3d5cd11835bd7abfc74a64c71696f435e6db125820f4a) |
| Resale at face value: #1952 pays 24.5 CCD **directly to #1953’s wallet** | [`44463427…`](https://ccdexplorer.io/testnet/transaction/44463427a61b6c5b89a1c0091945dff6d567c39521b3a921bc237d9dcb294be8) |
| … the seller’s ticket is revoked | [`65c3849a…`](https://ccdexplorer.io/testnet/transaction/65c3849aaef0cf5b29dc3b3a358e8ecbfea3c757517cfc91147b3aafd1bdfaa4) |
| … and the seat is issued to #1952 | [`7508891a…`](https://ccdexplorer.io/testnet/transaction/7508891a7dbec19c5100399f6e04094b3eac3c9292346cfd666606e06d273c99) |
| A purchase through the public deployment (#1951, away end) | [`e422508e…`](https://ccdexplorer.io/testnet/transaction/e422508e4b08eefc767d6140791584cfe31b451529b174e1f04a38782fa23eb0) → ticket [`4fdd52ab…`](https://ccdexplorer.io/testnet/transaction/4fdd52ab2feef4f2720f4dbdee743f836bb8621f1ea20834ff60e468ea53357b) |
| Receipt batches anchored (RegisterData) | [`b4dd8699…`](https://ccdexplorer.io/testnet/transaction/b4dd869954096858d6ba8ee679cf1eeb93b734e1e95295e5b6ac9773f33eaa36), [`9bbdcd44…`](https://ccdexplorer.io/testnet/transaction/9bbdcd443e9fc34865a1622adb3ff19b51173605693a4c95c9f4417a9caae236), [`556ffd31…`](https://ccdexplorer.io/testnet/transaction/556ffd3192db36df70f0aaece1f562f8c55ef863e3bef35bc6aad7a0fcbb9af2) and [all of them](https://stubborn-rayyer.vercel.app/box-office) |

Refusals move no money, so they have no payment transaction; each one is a signed receipt in the anchored log. Open any of them at `/receipts/<hash>` and your browser re-checks the hash, the signature, the Merkle path and the root on chain.

## When we got it wrong

Early in testing, one purchase settled but the tickets were not issued (a bug on our side). The buyer’s 49 CCD was returned in [`26e516a1…`](https://ccdexplorer.io/testnet/transaction/26e516a1fa0f581b252a664d8bb48d409a08a0f5b199e7a1da8d8990f9156b75) and another 49.5 CCD in [`347763c1…`](https://ccdexplorer.io/testnet/transaction/347763c19e32d1ba4f95bdbcec4b21e8213e53d5e8ecb935a8a75af715a44575). The box office now refunds by itself when it cannot deliver after payment, and records it in the receipt log.
