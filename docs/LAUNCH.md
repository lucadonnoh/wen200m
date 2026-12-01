# Launch runbook: MomentPool on Ethereum mainnet

The pool is **immutable and admin-less**. After the deploy transaction, nobody, including the
deployer, can pause it, change it, or move its money. Everything that matters therefore happens
**before** the deploy (checks), **right after** it (verification, publication), and **around the
crossing** (someone has to prove it in time). This runbook covers all three, plus what is left when
something goes wrong.

Related: [THREAT_MODEL.md](THREAT_MODEL.md) · [REHEARSAL.md](REHEARSAL.md) ·
[monitoring/README.md](../monitoring/README.md) · [README](../README.md) (rules, known limitations)

> **Before committing this file:** `.gitignore` ignores `docs/`. Remove that line (or use
> `git add -f docs/`), or these docs won't be in the tagged release.

## 0. Roles and timeline

| Role | Who | Needs |
|---|---|---|
| Deployer | the owner | a fresh address on a hardware wallet, about 0.01–0.1 ETH for gas |
| Provers (2+) | the owner plus one or two trusted people | a funded mainnet wallet (about 0.02 ETH), this runbook, `frontend/` installed |
| Monitor operators | the owner | two hosts with Node 18+ and two independent RPCs |
| Safe Harbor recovery signers | 2–3 people | a Safe multisig (section 7) |

| When | What |
|---|---|
| T−7 days | Freeze the code, tag it, run every check (section 1), rehearse (docs/REHEARSAL.md), decide the Safe Harbor terms |
| T−1 day | Fund and check the deployer; dry-run the deploy against mainnet |
| T | Deploy (2), verify the source (3), run the post-deploy check (4); publish only after it passes |
| T + 1h | Frontend live (5), monitors running (6), Safe Harbor adopted (7), announcement (8) |
| Gas limit ≥ 95% of 200M | Provers on call (10) |
| First 200M block | Prove it (10.2). Finalize 24h after the first proof. Winners claim |
| No 200M block by 2027-08-31 | Finalize after 2027-09-01 06:00 UTC (deadline + 30h); "not before" tickets win |

## 1. Pre-flight checks

Run every command from a **clean clone of the release tag**, not from a working copy. The bytecode
check in section 4 compares the chain against *this checkout's* build, so stray edits in `src/`
would show up as a mismatch.

### 1.1 Freeze, tag, clean clone

```sh
git status                                 # clean: everything that ships is committed (formal/, frontend/e2e/, these docs...)
git tag -s v1.0.0 -m "wen 200M? mainnet launch"   # signed tag; -a if you don't sign
git push origin v1.0.0
git clone --recurse-submodules <repo> wen200m-v1 && cd wen200m-v1 && git checkout v1.0.0
git submodule status                       # must match foundry.lock:
#   lib/solady     ca783f241435e5c4662b0175a1fae58f8cf7e3c5 (v0.1.27)
#   lib/forge-std  f3dae6e6ee381f25eb6a246f7da9b85c91a68219 (v1.17.0)
forge --version                            # record it; solc 0.8.30 / evm prague / 200 runs come from foundry.toml
```

The runtime bytecode depends only on `src/` and the Solady files it imports (the CBOR metadata hash
covers them, comments included). Docs, tests, scripts and the frontend don't change it.

### 1.2 Tests

```sh
forge fmt --check && forge build --sizes   # MomentPool runtime is 18,269 bytes (limit 24,576)
forge test                                 # 110 passed, 9 skipped (fork, Seaport and price-diff tests need the lines below) at commit 1082611
MAINNET_RPC_URL=<archive-ish RPC> forge test   # + fork tests: real header via EIP-2935, proveCrossingNow, Seaport + WETH
DIFF=true forge test --ffi --match-path test/MomentPool.diff.t.sol   # price curve vs exact maths
slither . --filter-paths "lib/|test/|script/"   # only the expected timestamp / loop notes
script/rehearse-sepolia-fork.sh            # full rehearsal (docs/REHEARSAL.md): must end "REHEARSAL PASSED"
(cd frontend && npm ci && ALLOW_TEST_BUILD=1 npm run build && (anvil --port 8546 & npm run smoke))   # a test build: the real one is in section 5
```

Optional, on Foundry 1.10+: `forge test --symbolic --match-test prove_`, and short Echidna or
Medusa runs (`test/fuzz/`) to confirm the harness still runs on the tagged code.

### 1.3 Dates and parameters

The deploy script hard-codes the launch config. Check that it is still what you want **on the
actual launch day**:

| Parameter | Value | Check |
|---|---|---|
| threshold | 200,000,000 | mainnet always uses this, whatever the env says |
| startTime | the block time when the script runs | the price doubling starts here |
| capTime | 2027-01-30 00:00 UTC (1801267200) | the price is flat from here. **The later the launch, the lower the final price:** Dec 1 → 0.190 ETH, Dec 8 → 0.095, Dec 15 → 0.048, Jan 1 → 0.009. The script prints it; decide your cut-off date in advance |
| deadline | 2027-08-31 00:00 UTC (1819670400) | 1 s past a mainnet slot (off the grid, as the constructor requires). Sales close 7 days before it (2027-08-24) |
| minHorizon, doublingPeriod | 7 days | |
| basePrice | 0.0005 ETH | |
| genesisTime, slotSeconds | 1606824023, 12 | mainnet beacon genesis |

**The gas limit must be ≪ 200M.** It was 60M on 2026-11-30 (block 26,531,072). The script
refuses to run at ≥ 198M, but launching close to the crossing makes no sense anyway. Check:
`cast block latest -f gasLimit --rpc-url $MAINNET_RPC_URL`.

**Protocol schedule.** Check the current fork schedule (ethereum/pm, forkcast) for anything
before 2027-08-31 that changes how block headers are hashed, the order of their first 16 fields,
the EIP-2935 contract, or the 12 s slot time. Appended header fields (Glamsterdam) are fine: tested
with real Sepolia headers. Anything else is a known limitation (README). If a fork like that is
scheduled before the likely crossing, say so in the announcement.

### 1.4 Deployer

- Use a **fresh address on a hardware wallet** (Ledger: `--ledger`, Trezor: `--trezor`; pick the
  account with `--mnemonic-derivation-paths "m/44'/60'/0'/0/0"`). It has no powers after the
  deploy, but a fresh address makes the pool's address predictable, and it's never been near a
  phishing page.
- `cast code $DEPLOYER` must be `0x` (no EIP-7702 delegation). `cast nonce $DEPLOYER` should be `0`.
- Publish the expected address in advance if you like: `cast compute-address $DEPLOYER --nonce 0`.
- Fund it: the deploy took 4.11M gas in the rehearsal (Prague pricing). At 0.25 gwei base fee
  plus a 1–2 gwei tip that's about 0.005–0.01 ETH; at 20 gwei, about 0.08 ETH.
- Without a hardware wallet, use an encrypted keystore (`cast wallet import deployer --interactive`,
  then `--account deployer`). Never pass `--private-key` for mainnet.

## 2. Deploy

```sh
cd wen200m-v1                              # the clean clone at v1.0.0
export MAINNET_RPC_URL=<reliable RPC>      # your own node or a provider; not a rate-limited public one
export DEPLOYER=0x...

# Dry run: simulates against mainnet and prints the address and both prices. No transaction.
forge script script/DeployMomentPool.s.sol --rpc-url $MAINNET_RPC_URL --ledger --sender $DEPLOYER

# The deploy.
forge script script/DeployMomentPool.s.sol --rpc-url $MAINNET_RPC_URL --ledger --sender $DEPLOYER \
  --broadcast --priority-gas-price 2gwei
```

- `startTime` and the gas-limit guard are fixed when the script **simulates**, not when the
  transaction is mined. Confirm on the device promptly. A few minutes' delay is harmless (the
  post-deploy check allows up to an hour); a stuck transaction is not, so use a sensible tip.
- The script refuses any chain but mainnet and anvil. `ALLOW_ANY_CHAIN`, `THRESHOLD` and `GENESIS`
  are ignored on chain 1.
- Record the pool address, the deploy transaction hash and block from the output and from
  `broadcast/DeployMomentPool.s.sol/1/run-latest.json` (`.receipts[0].contractAddress`,
  `.blockNumber`). Commit that file: it is the deploy record.
- Don't add `--verify` here. Verify separately (section 3), so a verifier outage can't confuse
  the deploy.

```sh
export POOL=0x...              # from the output
export DEPLOY_BLOCK=$(cast to-dec $(jq -r '.receipts[0].blockNumber' broadcast/DeployMomentPool.s.sol/1/run-latest.json))
```

## 3. Source verification (Etherscan V2 and Sourcify)

```sh
START=$(cast call $POOL "startTime()(uint64)" --rpc-url $MAINNET_RPC_URL)
ARGS=$(cast abi-encode "constructor((string,string,uint256,uint64,uint64,uint64,uint64,uint256,uint64,uint64,uint64))" \
  "(wen 200M?,WEN200M,200000000,$START,1819670400,604800,604800,500000000000000,1801267200,1606824023,12)")

# Etherscan (API V2: one key from etherscan.io works for every chain; Foundry selects the chain with --chain)
forge verify-contract $POOL src/MomentPool.sol:MomentPool --chain 1 \
  --verifier etherscan --etherscan-api-key $ETHERSCAN_API_KEY --constructor-args $ARGS --watch

# Sourcify (no key; it reads the constructor arguments from the creation transaction)
forge verify-contract $POOL src/MomentPool.sol:MomentPool --chain 1 --verifier sourcify --watch
```

- Alternatively, `--guess-constructor-args --rpc-url $MAINNET_RPC_URL` makes forge read the
  arguments from the creation code.
- Sourcify should report an **exact (full) match**: the metadata hash matches only if the sources
  are byte-identical to the tag. Etherscan should show "Exact Match". A "partial" or "similar"
  match means the build differs from the tag: find out why before announcing.
- Checked offline (2026-11-30, Foundry 1.5.1) with `--show-standard-json-input`: solc 0.8.30,
  optimizer on (200 runs), `evmVersion: prague`, `bytecodeHash: ipfs`, 11 sources (2 from `src/`,
  9 from Solady).

## 4. Post-deploy verification

```sh
POOL=$POOL DEPLOY_BLOCK=$DEPLOY_BLOCK forge script script/VerifyDeployment.s.sol --rpc-url $MAINNET_RPC_URL \
  | tee verify-mainnet.txt
```

It is read-only: it never broadcasts. It must end with `ALL CHECKS PASSED`. Any `FAIL` makes it
exit non-zero, and it reports every mismatch, not just the first. It checks:

1. **Bytecode.** The runtime code equals, byte for byte, a fresh build of this checkout deployed
   (inside the simulation) with the pool's own constructor config. That covers immutables,
   compiler settings, sources and Solady version. It also checks that the code differs from the
   bare artifact only at the artifact's zero placeholders for immutables.
2. **Parameters.** threshold, startTime (within an hour before the deploy block), deadline,
   minHorizon, doublingPeriod, basePrice, capTime, maxPrice (recomputed exactly), genesis and slot
   math, the deadline off the slot grid, `LATER_BASE`, `FINALIZATION_DELAY`, `NO_PROOF_DELAY`,
   name, symbol.
3. **Initial state.** Nothing sold, no balance, no crossing, not finalized, sales open, price
   within 1% of the base.
4. **Environment.** The EIP-2935 contract has the expected code; the gas limit is < 99% of the
   threshold. With `DEPLOY_BLOCK` set, the pool had no code the block before.

If anyone buys or seeds before you run it, the fresh-state checks fail. That's expected: rerun with
`EXPECT_FRESH=false` (code and parameters still have to pass), and look at what happened.

**Don't announce the address until this passes**, and keep `verify-mainnet.txt` with the
release. Tested: passes on a fresh local and Sepolia-fork deploy, and fails (exit 1) on a tampered
metadata byte, a tampered constant, a wrong base price, a wrong expected threshold, an address
without code, and a used pool.

## 5. Frontend

Build from the same tag. In `frontend/.env.production.local` (it overrides a dev `.env.local`, which
Vite also reads when building), or the host's build environment:

```sh
VITE_POOL_ADDRESS=$POOL
VITE_CHAIN_ID=1
VITE_DEPLOY_BLOCK=$DEPLOY_BLOCK            # ticket history is read from here
VITE_RPC_URL=<dedicated RPC>               # or a same-origin proxy path that holds the token (frontend/README.md)
# VITE_MAINNET_RPC_URL=                    # defaults to VITE_RPC_URL on mainnet
VITE_WALLETCONNECT_PROJECT_ID=<your own Reown project>   # add the site's domain to its allowlist
```

```sh
cd frontend && npm ci && npm run abi && git diff --exit-code src/abi.ts   # the ABI and bytecode match the tag's build
npm run build && shasum -a 256 dist/index.html dist/assets/*              # publish these hashes
```

`npm run build` refuses anything but a mainnet page: chain 1, a pool address, a deploy block, and
no dev-server proxy RPC paths (so an anvil `.env.local` can't ship by accident). The built page
carries a Content-Security-Policy `<meta>` (scripts only from the site and the pinned WalletConnect
build). Clickjacking protection only works as a header: have the host send
`Content-Security-Policy: frame-ancestors 'none'` (or `X-Frame-Options: DENY`).

- Load the site and check that the pool address, the deploy block, the price and the pot (0)
  match the chain, and that a buy simulates.
- Add the absolute `og:image` / `twitter:image` URLs (frontend/README.md, "Before launch").
- If you also pin `dist/` on IPFS, publish the CID next to the hashes, so people can check the
  site they load is the release.

## 6. Monitoring

Follow [monitoring/README.md](../monitoring/README.md). Briefly:

```sh
RPC_URL=<rpc1>,<rpc2> POOL=$POOL DEPLOY_BLOCK=$DEPLOY_BLOCK WEBHOOK_FORMAT=ntfy WEBHOOK_URL=https://ntfy.sh/<random> \
  node monitoring/monitor.mjs --once       # first pass: indexes the events, exit 0 on a fresh pool
```

- Run two instances on different hosts with different RPCs (a systemd service plus a cron job).
- Send one test alert through each webhook before launch.
- The alerts that need a person: `UNPROVEN CROSSING`, `EARLIER BLOCK PROVABLE`, `MISSED`,
  `SOLVENCY`, `finalize() is due but needs ... gas`, and a stale RPC.

## 7. SEAL Safe Harbor (v3)

**Why it fits here.** With no pause, upgrade or admin, the only way to save the pot from a live
exploit is for someone to use the same bug first and move the ETH somewhere safe. Without an
agreement, a whitehat who does that takes legal risk and has no agreed reward. The SEAL Whitehat
Safe Harbor agreement fixes in advance the scope, the bounty, where rescued funds go, and how to
contact you.

**The trade-off to accept and disclose.** In a rescue, the asset recovery address holds the pot.
For an otherwise trustless pool, that address briefly makes you a custodian. Publish, with the
adoption, a commitment to pay rescued funds out according to the pool's on-chain state at the
rescue block: the winners the contract would have found, or the ticket buyers pro rata if the
game can't be settled. Make the recovery address a multisig with known signers.

Facts below are from SEAL's docs and repo as read on 2026-11-30: the
[on-chain adoption guide](https://frameworks.securityalliance.org/safe-harbor/on-chain-adoption-guide),
the [self-adoption guide](https://frameworks.securityalliance.org/safe-harbor/self-adoption-guide),
the [overview](https://frameworks.securityalliance.org/safe-harbor/overview) and
[security-alliance/safe-harbor](https://github.com/security-alliance/safe-harbor) (release v3.0,
`registry-contracts/`). **Recheck the addresses, struct fields and exhibits against those pages on
the day.** A few details (the `Contact` fields, the exact enum names, and who owns the agreement
by default) weren't clear from the docs.

1. **Decide the terms** (SEAL's FAQ suggests the cap be no higher than any existing bug bounty):
   - scope: chain `eip155:1`, one account (the pool's address), child-contract scope "None";
   - bounty: for example 10% of what's rescued, capped at a USD amount you choose;
   - `retainable: true` (the whitehat keeps the bounty and returns the rest; then no aggregate cap
     may be set);
   - identity: Anonymous or Pseudonymous (diligence requirements only apply to Named);
   - contact: an address that is watched 24/7 around the crossing (email plus Signal/Telegram).
2. **Create the recovery address.** A Safe (e.g. 2-of-3) that can receive ETH. Free apart from gas.
3. **Off-chain documents.**
   - Read the agreement (`documents/agreement.pdf` in the repo; v3.0 IPFS CID
     `bafkreiernns2f4nv2uzvwtzjc2jboyivsu2mixz33y3xo7cvtllsuao6jy`).
   - Fill in the adoption exhibits that the current version asks for.
   - Add the user adoption text (Exhibit D, "User Adoption Procedures") to the site's terms.
   - Publish an Agreement Fact Page (scope, bounty, contact, recovery address, the payout
     commitment above), e.g. `SECURITY.md` in the repo plus a page on the site.
4. **On-chain adoption.** Use either SEAL's free self-adoption tool
   (https://safeharbor.securityalliance.org/adoption, which can also export JSON for Foundry), or
   the Foundry script in their repo (`registry-contracts/script/AdoptSafeHarbor.s.sol`, with
   `registry-contracts/agreementDetails.json` filled in from
   `registry-contracts/examples/agreementDetails.json`, plus `AGREEMENT_OWNER` and
   `ADOPT_TO_REGISTRY=true`). Either way it makes two calls:
   - `AgreementFactory.create(AgreementDetails details, address chainValidator, address owner, bytes32 salt)`,
     callable from any address. Set `owner` to the multisig, so terms can be updated before an
     incident.
   - `SafeHarborRegistry.adoptSafeHarbor(address agreement)`. This is the binding call. SEAL says
     it must come from an address that legally represents the protocol. For an admin-less
     contract, use the address you publicly control (the multisig, or the deployer), and say so on
     the fact page.
   - v3 addresses, the same on every EVM chain: SafeHarborRegistry
     `0x326733493E143b8904716E7A64A9f4fb6A185a2c`, AgreementFactory
     `0xcf317fE605397bC3fae6DAD06331aE5154F277fF`, ChainValidator (proxy)
     `0xd01C76ccE414d9B0a294abAFD94feD2e0B88675D`.
5. **Check it.** `getAgreement(<adopter>)` on the registry returns your agreement, and
   `getDetails()` on the agreement matches the fact page.
6. **Timing.** Adopt at launch, before the pot grows. Terms can only change *before* an exploit.

SEAL also offers free guided onboarding (limited places) and the SEAL 911 emergency channel for
live incidents (see securityalliance.org).

## 8. Publish

- Put the pool address and deploy block in the README, on the site, and in the announcement, with
  the Etherscan and Sourcify links, the frontend build hashes / IPFS CID, and the Safe Harbor fact
  page.
- Say plainly: no admin, no upgrades, **not audited by a human** (AI reviews and the test suite
  are listed in the README), and link the known limitations.
- Warn about clones: only this address is the pool. Name and symbol are not unique.

## 9. Incident response without an admin

**What nobody can do**, including you: pause, upgrade, change parameters, stop sales, refund,
block addresses, move the pot, extend the deadline, or fix a bug in place.

**What anyone can do** (permissionless, so you can too): `proveCrossing`, `proveCrossingNow`,
`voidLate`, `finalize`. Winners must `claim` and seeders must `refundSeed` themselves; you can only
help them.

**What you control:** the site, the announcements, the Safe Harbor process, and a possible future
version (which can't take over this pool's money).

| Severity | Example | Response |
|---|---|---|
| S1: funds at risk | a bug that lets someone drain or misdirect the pot | 1. Confirm (fork it locally; don't post details). 2. Contact SEAL 911 and any trusted whitehats; with Safe Harbor adopted, a rescue to the recovery address is covered. 3. Site: banner, hide the buy and trade buttons (the contract still accepts direct calls; say so). 4. Announce: what is affected, what users should do (stop buying, cancel Seaport offers, don't approve anything), and what can't be done. 5. After a rescue: pay out per the published commitment, and write a post-mortem |
| S2: settlement at risk | crossing unproven, a later block proven, a late pile, `finalize` too heavy | Section 10. Every fix is a permissionless call |
| S3: frontend or RPC | hijacked domain, malicious build, lying RPC | Take the site down (or replace it with a static notice), publish the pool address and Etherscan "Write contract" instructions, rotate RPC tokens, rebuild from the tag and compare hashes |
| S4: protocol | a fork changes header hashing or the field layout | Header proofs stop; `proveCrossingNow()` still works from a qualifying block. Prepare a sender that submits `proveCrossingNow()` as soon as the latest block's gas limit is ≥ 200M (it reverts cheaply otherwise), and announce that the proven moment may be later than the true one (README, known limitations) |
| S5: cosmetic | forced ETH, dust, an unclaimed share | Nothing to do. All are documented in the README |

**Communication.** Use one canonical channel (the site banner, mirrored on X/Farcaster/Discord),
with timestamps. Keep exploit details private until funds are safe. Always include the pool
address, so people can check claims against the chain.

## 10. Near the 200M crossing

### 10.1 Before

- The monitor warns at 90 / 95 / 98 / 99 / 99.5% of the threshold. From 95%, keep two provers on
  call, with funded wallets and `frontend/` installed (`npm ci`).
- Dry-run the no-site fallback on current mainnet blocks:
  `RPC_URL=$MAINNET_RPC_URL npx tsx scripts/header-rlp.ts $(($(cast block-number)-5))` must print a
  header and "(matches)".
- Remind players: cancel open Seaport offers (tickets still move between the 200M block and its
  proof), and don't buy once a 200M block exists (late tickets can't win).

### 10.2 The first block with gasLimit ≥ 200M (call it X)

The contract can't see X until someone proves it. Until then sales are open, and every ticket
bought at or after X is late (it can't win; its money joins the pot).

1. **Close sales now, if the current block qualifies:**
   `cast send $POOL "proveCrossingNow()" --rpc-url $MAINNET_RPC_URL --ledger`.
   It records whichever block it lands in (≥ X), and reverts `BelowThreshold` if that block's own
   gas limit has dipped below 200M. The site's Prove button does the next step directly.
2. **Prove the true moment, X itself:** the site's Prove button (it finds the earliest provable
   qualifying block and rebuilds its header), or without the site:
   ```sh
   cd frontend
   H=$(RPC_URL=$MAINNET_RPC_URL npx tsx scripts/header-rlp.ts <X>)   # exits non-zero if X is out of the window
   cast send $POOL "proveCrossing(bytes)" $H --rpc-url $MAINNET_RPC_URL --ledger
   ```
   Don't use `cast block <X> --raw` (Foundry 1.5.1 drops Glamsterdam's header fields; the hash
   won't match). An earlier block always replaces a later one, so step 1 never gets in the way.
3. **Deadline for step 2:** X must still be among the last 8191 blocks, which is about **27.3h**
   at one block per 12 s, longer if slots are missed. The monitor counts down
   (`UNPROVEN CROSSING ... N blocks left`). After that, X can't be proven, and the earliest
   provable block moves later (README, known limitations).
4. **Confirm:** `cast call $POOL "crossingBlock()(uint64)"` equals the earliest qualifying block
   at or after `startTime`, and the monitor shows no `EARLIER BLOCK PROVABLE`. If someone proved a
   later block, submit the earlier header before `finalizeAt` (24h after the *first* proof).

### 10.3 Late piles and finalize

- Late tickets need no action: `finalize()` skips them. Only thousands of late slots sitting just
  above the moment, with nothing bought in time closer, can make `finalize()` heavy (README,
  security notes).
- Check: `cast estimate $POOL "finalize()" --rpc-url $MAINNET_RPC_URL` once it is due. If it's near
  10M gas (the per-transaction cap is 16,777,216), void first:
  ```sh
  RPC_URL=$MAINNET_RPC_URL POOL=$POOL node monitoring/monitor.mjs --list-late --batch 500
  cast send $POOL "voidLate(uint256[])" "[<one line of the output>]" --rpc-url $MAINNET_RPC_URL --ledger
  ```
  The site sizes these batches by gas estimate once 1,000 or more are waiting.
- `voidLate` works only between the proof and finalization. `finalize()` has no deadline, so a pile
  delays settlement but can't lock the pot.

### 10.4 Finalize and claim

- From `finalizeAt` (24h after the first proof), anyone can call `cast send $POOL "finalize()"`.
  Check the `Finalized` event: the target, the distance, and the winner count.
- Announce the winners (`winningSlotBelow` / `winningSlotAbove` / `laterWins` with
  `laterCounted`). Each winning ticket's owner calls `claim(tokenId)`. Shares are fixed by the
  first claim, and there is no deadline.
- **Tell winners to check their wallet first:** the payout goes to whoever calls `claim`. If that
  account has an EIP-7702 delegation they didn't set up (`cast code <address>` starts with
  `0xef0100`), the delegate's code receives the ETH and may forward it, as a sweeper did in the
  rehearsal. They can move the unclaimed winning ticket to a clean wallet first (owners can move
  an unclaimed winner after finalization) and claim from there. If the key itself may have leaked
  (sweepers usually mean it has), the thief can do the same, so it's a race: send the transfer
  through a private RPC (e.g. Flashbots Protect).
- If no ticket can win, seeders call `refundSeed(to)`.

### 10.5 No crossing by the deadline

From 2027-08-31 00:00 UTC, tickets are frozen. At **2027-09-01 06:00 UTC** (deadline + 30h)
anyone can finalize with the deadline as the target, and from then on a *first* proof is refused.
The "not before" tickets bought in time win, unless a slot is closer.

## Appendix: quick reference

```sh
R=$MAINNET_RPC_URL
cast call $POOL "salesOpen()(bool)" --rpc-url $R
cast call $POOL "price()(uint256)" --rpc-url $R
cast call $POOL "crossingTime()(uint64)" --rpc-url $R; cast call $POOL "crossingBlock()(uint64)" --rpc-url $R
cast call $POOL "finalizeAt()(uint64)" --rpc-url $R; cast call $POOL "finalized()(bool)" --rpc-url $R
cast call $POOL "winnerCount()(uint256)" --rpc-url $R; cast call $POOL "payout()(uint256)" --rpc-url $R
cast balance $POOL --rpc-url $R
cast call $POOL "isWinner(uint256)(bool)" <tokenId> --rpc-url $R
cast call $POOL "isLate(uint256)(bool)" <tokenId> --rpc-url $R
```
