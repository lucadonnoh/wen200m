# wen 200M?

> When will Ethereum mainnet first produce a block with a gas limit of at least 200,000,000?

Guess the moment. A ticket is an NFT for one beacon slot, one exact block time. All ticket money
goes into one pot, and **the closest guess takes it**. There is no oracle, admin or upgrade path:
the moment is proven with block headers that the contract checks against Ethereum's own block
hashes.

The contracts are not externally audited. The internal reviews are in [`audits/`](audits/). Use at
your own risk.

## Deployment (Ethereum mainnet)

| | |
|---|---|
| Site | [gaslimit.fun](https://gaslimit.fun) |
| `MomentPool` | [`0x7e9Abf489e299ad6a2c9810A83199eb1ED4439b1`](https://etherscan.io/address/0x7e9Abf489e299ad6a2c9810A83199eb1ED4439b1#code), block 26534874, tag `v1.0.0` |
| Source | verified on [Sourcify](https://repo.sourcify.dev/1/0x7e9Abf489e299ad6a2c9810A83199eb1ED4439b1) (exact match) and Etherscan; [`verify-mainnet.txt`](verify-mainnet.txt) |

## Rules

- **Tickets:** one slot (12 s) each; the token id is the slot, and each slot sells once. Or the shared
  "not before Aug 31, 2027" ticket, which wins if nothing is closer.
- **Guesses:** at least 7 days after you buy, and before Aug 31, 2027 00:00 UTC.
- **Price:** 0.0005 ETH, doubling every week until Jan 30, 2027, then flat (about 0.18 ETH).
- **The moment:** the timestamp of the first block with `gasLimit >= 200M`.
- **Winner:** the ticket closest to the moment among those bought before it. Ties split the pot.

## Settlement

1. **Prove.** Anyone submits the first 200M block's header (`proveCrossing`, checked through
   `BLOCKHASH` or the EIP-2935 history, so within ~27 h), or calls `proveCrossingNow()` from such a
   block. Sales stop and tickets freeze. For 24 h, an earlier block can replace it.
2. **Finalize.** Anyone calls `finalize()`, which finds the winners on chain. With no proof, the pool
   finalizes 30 h after the deadline and the deadline counts as the moment.
3. **Claim.** Each winning ticket's owner calls `claim(tokenId)` for `pot / winners`.

Tickets bought at or after the proven block are late: they can't win, and their money stays in the
pot. Tickets trade as plain ERC-721s (the site uses Seaport) until the first proof; after
finalization only an unclaimed winner moves, and only by its owner.

## Known limitations

- A crossing must be proven while its block is in the ~27 h history window.
- Between the 200M block and its proof, the contract still sells (those tickets are late) and
  tickets still move. Cancel open offers as 200M approaches.
- The header format and the 12 s slot are hard-coded; a fork that changes them breaks header proofs
  (`proveCrossingNow()` still works).
- Unclaimed shares, rounding dust and forced ETH can't be recovered. Neither can late tickets' money
  if nobody bought in time.
- Don't list tickets on escrow-type marketplaces.

[docs/DESIGN.md](docs/DESIGN.md) has the full rules, settlement details, security notes and every
limitation.

## Assurance

Reviewed by AI models (Claude Fable nine times, GPT-6.1 Sol three times, Gemini twice) until no
review found anything of medium severity or above in the contracts: the reports are in
[`audits/`](audits/). Unit, fuzz and invariant tests (Foundry, Echidna, Medusa), mutation
testing, differential tests against real headers, and models in Lean, Coq, TLA+ and Kontrol
([`formal/`](formal/)). Launch and incident runbook: [docs/LAUNCH.md](docs/LAUNCH.md); threat model:
[docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).

## Develop

```sh
forge test                                     # unit, fuzz and invariant tests
MAINNET_RPC_URL=<rpc> forge test               # plus fork tests on real mainnet headers
cd frontend && npm ci && npm run dev           # the site (see frontend/README.md)
```
