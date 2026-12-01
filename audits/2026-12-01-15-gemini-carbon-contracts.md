# 15. Gemini 4 Carbon, high: contracts review, 2026-12-01

An AI review of the contracts (`src/`, the deploy script), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** 2 low, 3 info
- **What changed:** None needed (deliberate choices or unreachable)

---

### Summary

No **critical**, **high**, or **medium** vulnerabilities were identified in [MomentPool.sol](../src/MomentPool.sol), [HeaderLib.sol](../src/lib/HeaderLib.sol), or [DeployMomentPool.s.sol](../script/DeployMomentPool.s.sol). Core settlement accounting, the two-level bitmap and binary winner searches (including the upward early stop), header canonicality verification, ERC-721 transfer restrictions, and reentrancy protections are sound.

Below are **2 Low** and **3 Informational** findings, ranked most severe first, followed by what was verified and found correct.

---

### Findings

#### 1. `seed()` remains open after sales close and after the crossing is proven, and accepts 0-ETH calls
- **Severity:** Low
- **Location:** [MomentPool.sol:272](../src/MomentPool.sol#L272) (`lines 272–276`)
- **What's wrong:**
  Unlike `buy`, `buyMany`, and `buyLater` (which require `salesOpen()`) and ERC-721 transfers (which freeze once `crossingTime != 0 || block.timestamp >= deadline`), `seed()` only checks `if (finalized) revert AlreadyFinalized();` and does not reject `msg.value == 0`.
  1. Once `salesOpen()` turns `false` (`crossingTime != 0` or `block.timestamp + minHorizon > deadline`), no further tickets can be bought, so a jackpot seed cannot incentivize guesses. Worse, during the 24h (`FINALIZATION_DELAY`) or 30h (`NO_PROOF_DELAY`) freeze window before `finalize()`, the winner(s) are already determined on-chain while `seed()` still accepts ETH.
  2. `seed{value: 0}()` succeeds and emits `Seeded(msg.sender, 0)`, permitting cheap zero-value event spam against off-chain indexers/monitors.
- **Concrete failure scenario:**
  - *Inputs & state:* Alice holds an in-time slot ticket at `CROSSING`. While the pool is open, a sponsor queues a Safe/DAO timelock transaction (or delayed mempool tx) calling `pool.seed{value: 5 ether}()`. Before that transaction lands, the 200M block occurs and is proven (`crossingTime = CROSSING`, `salesOpen() == false`, transfers frozen, Alice already guaranteed to win). During the 24h `FINALIZATION_DELAY`, the sponsor's `seed()` transaction executes.
  - *Bad outcome:* Instead of reverting with `SalesClosed()`, `seed()` accepts the `5 ETH`. Once `finalize()` runs (`winnerCount == 1`), `refundSeed` reverts with `NothingToRefund()`, and the sponsor's `5 ETH` is handed directly to the already-known winner without ever incentivizing play.
- **Suggested fix:**
  Require sales to be open and a non-zero value in `seed()`:
  ```solidity
  function seed() external payable {
      if (!salesOpen()) revert SalesClosed();
      if (msg.value == 0) revert NoEther();
      seedOf[msg.sender] += msg.value;
      emit Seeded(msg.sender, msg.value);
  }
  ```
- **Verification:** Ran and verified in a throwaway Foundry test in `/tmp`.

---

#### 2. `DeployMomentPool` 99% gas-limit guard (~132s max climb) + simulation-time `startTime` allows a pre-deployment crossing during signing/mempool delay
- **Severity:** Low
- **Location:** [DeployMomentPool.s.sol:37](../script/DeployMomentPool.s.sol#L37), [DeployMomentPool.s.sol:44](../script/DeployMomentPool.s.sol#L44)
- **What's wrong:**
  While `MomentPool`'s constructor deliberately omits a `block.gaslimit` check, `DeployMomentPool.run()` evaluates `block.gaslimit >= threshold * 99 / 100` and sets `startTime: uint64(block.timestamp)` during off-chain `forge script` simulation (`T_sim`), baking `T_sim` into the creation calldata. Under Ethereum's consensus bound (`+floor(parentGasLimit / 1024) - 1` per block), climbing 1% from `197,999,999` (`< 198,000,000`) to `>= 200,000,000` takes only **11 blocks (132 seconds)**—well within normal hardware-wallet review/signing (`--ledger`) plus mempool inclusion latency. Because `_recordCrossing` accepts any block with `timestamp >= startTime` (`T_sim`), blocks mined *after* simulation and *before* contract deployment (`T_sim <= ts < T_deploy`) qualify as valid crossings. (Mainnet is currently near ~60M—>4 hours of fastest climb away—so an immediate mainnet launch is unaffected, but the script's 99% guard is too tight for the boundary it is meant to enforce and for rehearsals run near 99%.)
- **Concrete failure scenario:**
  - *Inputs & state:* `DeployMomentPool` simulates at block `B` (`timestamp = T_sim`, `gasLimit = 197,999,999 < 198,000,000`). Confirming constructor args on a hardware wallet and getting mined takes 12 blocks (`144s`). Validators raise the gas limit each block, hitting `200,137,353` at block `B + 11` (`T_sim + 132`), and the creation tx mines at block `B + 12` (`T_sim + 144`).
  - *Bad outcome:* `MomentPool` deploys with `salesOpen() == true` and `startTime = T_sim`. Players buy tickets at `t >= T_sim + 144`. Someone then calls `proveCrossing` with the header of pre-deployment block `B + 11` (`T_sim + 132 >= startTime`). Every ticket ever minted has `boughtAt >= T_sim + 144 > crossingTime` (`isLate == true`), `finalize()` records `winnerCount = 0`, and **all ticket buyers' ETH is permanently stuck** in the contract.
- **Suggested fix:**
  Tighten the deploy-script guard to e.g. `threshold * 90 / 100` (~108 blocks / ~21.6 min of max climb) or `threshold * 95 / 100` (~53 blocks / ~10.6 min), and/or let `c.startTime == 0` default to `uint64(block.timestamp)` inside `MomentPool`'s constructor so blocks prior to the actual deployment block always fail `BeforeStart()`.
- **Verification:** Ran and verified in a throwaway Foundry test in `/tmp` and checked exact per-block consensus adjustment math.

---

#### 3. Asymmetric recipient handling between `claim(tokenId)` and `refundSeed(to)` exposes non-payable contract buyers and EIP-7702-delegated EOAs
- **Severity:** Info
- **Location:** [MomentPool.sol:537](../src/MomentPool.sol#L537) (`lines 537–547`), cf. [MomentPool.sol:553](../src/MomentPool.sol#L553) (`lines 553–560`)
- **What's wrong:**
  `refundSeed(address payable to)` sends ETH to a caller-chosen non-zero `to`, whereas `claim(uint256 tokenId)` hardcodes `SafeTransferLib.safeTransferETH(msg.sender, amount)`:
  1. Because `buy` / `buyMany` / `buyLater` mint via `_mintAndSetExtraDataUnchecked` (no `onERC721Received` check) and `_refund(0)` skips the ETH transfer when `msg.value == price()`, a contract without a payable `receive()` can cleanly purchase a ticket, win, and then fail `claim(tokenId)` with `ETHTransferFailed()`—stranding its payout unless the contract also has generic `transferFrom` functionality.
  2. Under Prague, an EOA carrying a malicious EIP-7702 sweeper delegation runs delegate code on ETH receipt and forwards incoming ETH. Calling `claim(tokenId)` from such an account routes the payout to the sweeper, whereas `claim(tokenId, to)` allows directing the payout to a clean address in one call (and [README.md:177](../README.md#L177) currently notes contract holders but does not warn about EIP-7702 delegations).
- **Concrete failure scenario:**
  - *Inputs & state:* A bespoke bidding/syndicate contract with no `receive()` calls `pool.buy{value: pool.price()}(slot)` and implements `pool.claim(id)` (but no arbitrary `transferFrom` rescue), and its slot wins. (Or an EOA winner with an unexpected EIP-7702 sweeper delegation calls `pool.claim(id)`.)
  - *Bad outcome:* The contract's `claim(id)` permanently reverts with `ETHTransferFailed()`, locking its share in the pool forever (or the EOA's payout is swept on receipt).
- **Suggested fix:**
  Add `claim(uint256 tokenId, address payable to)` (checking `if (to == address(0)) revert NoRecipient();` and emitting `Claimed(tokenId, to, amount)`) with `claim(uint256 tokenId)` forwarding to `claim(tokenId, payable(msg.sender))`—runtime bytecode is ~18.3 KB, well under the 24 KB limit—and note EIP-7702 delegations in [README.md](../README.md).
- **Verification:** Ran and verified in a throwaway Foundry test in `/tmp`.

---

#### 4. Constructor omits `startTime > 0` and upper `uint64` deadline bounds (`crossingTime == 0` sentinel collision & `finalizeAt` wraparound on extreme configs)
- **Severity:** Info
- **Location:** [MomentPool.sol:167](../src/MomentPool.sol#L167) (`lines 167–193`), [MomentPool.sol:341](../src/MomentPool.sol#L341) (`lines 341–342`)
- **What's wrong:**
  Unreachable with the mainnet launch config (`startTime ~ 1.8e9`, `deadline = 1_819_670_400`), but relevant to constructor self-containment for arbitrary `Config`s:
  1. **`startTime == 0` sentinel collision:** `c.genesisTime == 0, c.startTime == 0` passes the constructor, while `crossingTime == 0` is the sentinel for "no crossing proven yet". Proving a block at `timestamp == 0` leaves `crossingTime == 0`, keeping `salesOpen() == true` and allowing a *later* block to overwrite `crossingTime` and reset `finalizeAt`.
  2. **`deadline` near `type(uint64).max`:** Lines 341 and 398 explicitly widen `uint256(deadline) + NO_PROOF_DELAY` to avoid `uint64` overflow, yet line 342 computes `finalizeAt = uint64(block.timestamp) + FINALIZATION_DELAY` in `uint64`. If `c.deadline > type(uint64).max - NO_PROOF_DELAY`:
     - Proving during `[type(uint64).max - FINALIZATION_DELAY + 1, type(uint64).max]` reverts with `Panic(0x11)` overflow;
     - Proving during `[uint256(type(uint64).max) + 1, uint256(deadline) + NO_PROOF_DELAY - 1]` wraps `uint64(block.timestamp)` modulo `2^64` to `< 30 hours`, setting `finalizeAt <= block.timestamp` so `finalize()` can run **in the same block with zero delay**, bypassing the 24h replacement window.
- **Concrete failure scenario:**
  - *Inputs & state:* Deploy `MomentPool` with `genesisTime = max64 - 100 days`, `startTime = max64 - 90 days`, `capTime = startTime`, `deadline = max64 - 10 hours - 1` (passes all constructor checks). Qualifying blocks exist at `deadline - 3h` and `deadline - 1h`. At `block.timestamp = uint256(max64) + 5 hours` (`< uint256(deadline) + 30h`), a caller proves `deadline - 1h` and calls `finalize()` in the same transaction.
  - *Bad outcome:* `finalizeAt` wraps to `29h - 1`, `finalize()` succeeds immediately with 0s delay, and the earlier block (`deadline - 3h`) is locked out.
- **Suggested fix:**
  Add `if (c.startTime == 0 || c.deadline > type(uint64).max - NO_PROOF_DELAY - FINALIZATION_DELAY) revert BadConfig();` to the constructor.
- **Verification:** Ran and verified both cases in throwaway Foundry tests in `/tmp`.

---

#### 5. Invariant harness (`Handler` / `CryticTester`) omits `buyMany`, multi-item `voidLate` batches, `safeTransferFrom` callbacks, and sub-word slot spacing
- **Severity:** Info
- **Location:** [MomentPool.invariant.t.sol:58](../test/MomentPool.invariant.t.sol#L58) (`lines 58–193`), [CryticTester.sol:14](../test/fuzz/CryticTester.sol#L14)
- **What's wrong:**
  `Handler` (shared by Foundry, Echidna, and Medusa) leaves four stateful paths outside invariant coverage:
  1. `buyMany` (skipping taken/repeated slots and partial refund math `msg.value - p * bought`) is never called;
  2. `Handler.buy` spaces guesses by `(offsetSeed % 1500) * 1 hours` (`300` slots > `256`-slot word width), rarely packing multiple bought and voided neighbours inside a single `_slotBits` word during stateful runs;
  3. `Handler.voidLate` always passes a 1-element array, never fuzzing multi-element batches mixing `LATER_BASE` ids, duplicate ids, and already-voided slots;
  4. `Handler.transfer` only exercises `transferFrom` + `setApprovalForAll` between EOAs (never `approve` or `safeTransferFrom` to `IERC721Receiver` contracts), and `Handler.prove` skips `block.timestamp == pool.startTime()` (`<=` instead of `<`).
- **Concrete failure scenario:**
  - *Inputs & state:* No bug exists in the current contract on these paths; however, if `buyMany`, `voidLate`, or transfer hooks are modified before launch, all 9 invariant properties in Foundry/Echidna/Medusa will continue to pass without exercising the changed paths.
  - *Bad outcome:* Regression blindness in stateful fuzzing campaigns on batch buying, batch voiding, and `onERC721Received` callbacks.
- **Suggested fix:**
  Add `buyMany`, multi-item `voidLate`, fine-grained (1-slot) offset selection, `safeTransferFrom` to an `IERC721Receiver` actor, and `block.timestamp < pool.startTime()` to `Handler`.
- **Verification:** Built and ran an extended invariant + multi-config fuzz suite in `/tmp` covering all four paths (1,000 random-config fuzz runs + 256 stateful invariant runs / 16,384 calls, including a contract claiming inside `onERC721Received`); all invariants held.

---

### Checked and Found Correct

- **Settlement & payout snapshot ([MomentPool.sol:391](../src/MomentPool.sol#L391), [MomentPool.sol:537](../src/MomentPool.sol#L537)):** Every minted ticket pays `price() >= basePrice >= 1` wei (`expWad(x) >= 1e18` for `x >= 0`, verified across `k`-transitions) and no ETH leaves the pool prior to the first claim when `winnerCount > 0`. Thus `1 <= winnerCount <= ticketsSold` implies `payout = balance / winnerCount >= basePrice >= 1`, making `payout == 0` a strictly sound "unset" sentinel that snapshots once on the first claim and covers all `winnerCount` claims without shortfall. `claim` and `refundSeed` are mutually exclusive (`winnerCount != 0` vs `winnerCount == 0`).
- **Two-level bitmap, binary search, and upward early stop ([MomentPool.sol:301](../src/MomentPool.sol#L301), [MomentPool.sol:408](../src/MomentPool.sol#L408)):** `_markTaken` and `_clearTaken` preserve the exact invariant `_wordBits[g]` bit `b == 1 <=> _slotBits[(g << 8) | b] != 0`, guaranteeing `LibBit.fls` / `LibBit.ffs` never receive `0` (which would return `256`). Word/group masks (`_upTo`, `_below`) handle `0` and `255` without shift overflow; `g <= lowest` and `g >= highest` prevent `uint256` underflow or runaway group walks even when `s + 1 == _lastSlot + 1` crosses a group boundary at `t == deadline`. Because `slotTime(lo) <= t` and `slotTime(lo) >= boughtAt + minHorizon` (`minHorizon >= 24h`), slots at or before `s` are strictly in time (`boughtAt < t`). On the upward walk, stopping at a late slot with `slotTime(hi) - t >= bound` never drops a winner or tie because every slot `hi' > hi` has `slotTime(hi') - t > bound`. `_laterBoughtBefore` binary search `(lo + hi + 1) >> 1` terminates in `O(log laterSold)` steps and counts the exact `boughtAt < t` prefix given monotone purchase timestamps.
- **Late-ticket & replacement-proof monotonicity ([MomentPool.sol:332](../src/MomentPool.sol#L332), [MomentPool.sol:364](../src/MomentPool.sol#L364)):** Replacement proofs strictly decrease `crossingTime`, so any slot already cleared by `voidLate` (`boughtAt >= oldCrossingTime`) remains late under every subsequent earlier proof (`boughtAt > newCrossingTime`). `voidLate` creates no new storage slots, skips `>= LATER_BASE` and already-unmarked slots without reverting (preventing front-run griefing between concurrent voiders), and remains callable after `finalizeAt` until `finalized == true`.
- **Timing boundaries ([MomentPool.sol:337](../src/MomentPool.sol#L337), [MomentPool.sol:393](../src/MomentPool.sol#L393)):** `ProofWindowClosed` at `block.timestamp >= uint256(deadline) + NO_PROOF_DELAY` eliminates any race between a first proof (even with empty slots stretching the 8191-block window) and no-proof finalization, while still permitting earlier-header replacements of an existing proof until `finalize()` executes.
- **ERC-721 overrides, storage hitchhiking, and transfer rules ([MomentPool.sol:568](../src/MomentPool.sol#L568)):** All payable Solady ERC-721 entrypoints (`approve`, `transferFrom`, both `safeTransferFrom` overloads; `setApprovalForAll` is non-payable) revert on `msg.value != 0`. Every external transfer routes through `_beforeTokenTransfer`, enforcing free transfers while `crossingTime == 0 && block.timestamp < deadline`, a total freeze until `finalized`, and owner-direct (`msg.sender == from`) transfers of unclaimed winners thereafter. Solady's `ownershipSlot` (`xor(ownershipPacked, xor(from, to))`) preserves the 96-bit `extraData` purchase timestamp across transfers, including self-transfers, without colliding with `MomentPool` or `ReentrancyGuard` storage slots.
- **Reentrancy ([MomentPool.sol:231](../src/MomentPool.sol#L231), [MomentPool.sol:537](../src/MomentPool.sol#L537)):** All ETH-sending functions (`buy`, `buyMany`, `buyLater`, `claim`, `refundSeed`) are `nonReentrant` and complete all state mutations before transferring ETH; mints invoke no receiver callback; `safeTransferFrom`'s `onERC721Received` runs strictly after ownership and approval updates.
- **`HeaderLib` RLP decoding & EIP-2935 verification ([HeaderLib.sol:35](../src/lib/HeaderLib.sol#L35)):** `verify` binds `keccak256(rlp)` to `canonicalHash(h.number)` (checking `number < block.number`, `BLOCKHASH` first, then EIP-2935 `staticcall` requiring `ok && ret.length == 32 && hash != 0`). `decode` verifies a single top-level RLP list spanning `rlp.length`, handles `0`-length (`0x80`), single-byte (`< 0x80`), short-string (`<= 32` bytes), and long-string (`logsBloom`) items cleanly, and ignores trailing fields after index 15 (`BASE_FEE`) so Prague and Glamsterdam headers decode identically.
- **Pricing, batch buying, metadata, and launch parameters ([MomentPool.sol:199](../src/MomentPool.sol#L199), [MomentPool.sol:616](../src/MomentPool.sol#L616), [DeployMomentPool.s.sol:16](../script/DeployMomentPool.s.sol#L16)):** Constructor checks `maxPrice` at `capTime - startTime`, guaranteeing `_priceAfter` never overflows `expWad` or `mulWad` at runtime; `LATER_BASE = 2^64` cleanly separates `uint64` slot IDs from `LATER_BASE + 1..` tickets; `tokenURI` escapes `_name` via `LibString.escapeJSON` and base64-encodes both SVG and JSON; mainnet genesis (`1_606_824_023`), cap (`1_801_267_200`), and off-grid deadline (`1_819_670_400`, `1 mod 12` relative to genesis) match documented dates and rules.
