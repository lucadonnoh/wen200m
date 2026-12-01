# 14. Gemini 4 Neon, xhigh: contracts review, 2026-12-01

An AI review of the contracts (`src/`, the deploy script), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** 1 low, 3 info
- **What changed:** None needed: unreachable with the launch config

---

No **critical**, **high**, or **medium** issues were found. For the intended mainnet launch configuration (`script/DeployMomentPool.s.sol`), the contracts are sound across settlement, accounting, bitmap/binary winner search, late-ticket exclusion, ERC-721 transfer restrictions, header verification, and reentrancy.

Below are the remaining **low** and **informational** findings (all outside the mainnet launch path, mostly constructor/library hardening), followed by what was checked and verified correct.

---

### Findings

#### 1. [Low] Constructor allows `startTime == 0`, breaking the `crossingTime == 0` and `boughtAt == 0` sentinels
- **Location:** [src/MomentPool.sol:168](../src/MomentPool.sol#L168) (interacts with [src/MomentPool.sol:92](../src/MomentPool.sol#L92), [src/MomentPool.sol:298](../src/MomentPool.sol#L298), [src/MomentPool.sol:334-349](../src/MomentPool.sol#L334-L349))
- **What's wrong:** `crossingTime == 0` is used everywhere (`salesOpen`, `_recordCrossing`, `isLate`, `voidLate`, `finalize`, `transferable`) as the sentinel for "no crossing proven yet," and `boughtAt(tokenId) == 0` is documented as "ticket does not exist." However, the constructor never rejects `c.startTime == 0` (the Coq model in [formal/coq/Model.v:48](../formal/coq/Model.v#L48) had to add `wf_startTime : 1 <= startTime c` as an assumption for this reason).
- **Concrete failure scenario:**
  - Deploy `MomentPool` with `genesisTime = 0`, `startTime = 0`, `capTime = 0`, `minHorizon = 24 hours`, `deadline = 48 hours + 1`, `slotSeconds = 12`. Constructor succeeds.
  - At `block.timestamp = 0`, `block.number = 1000`, `block.gaslimit >= threshold`: a user calls `buyLater()` (minting `id0` with `boughtAt(id0) == 0`, indistinguishable from a missing ticket), then someone calls `proveCrossingNow()`.
  - `_recordCrossing` passes `timestamp < startTime` (`0 < 0` is false), sees `crossingTime == 0`, sets `finalizeAt = 24 hours` and `crossingBlock = 1000`, emits `CrossingProven(1000, 0, ...)`, and writes `crossingTime = 0`.
  - Bad outcome: `salesOpen()` stays `true`, `transferable(id0)` stays `true` (not frozen), `isLate(id0)` stays `false`, `finalize()` at `24 hours` reverts `NotFinalizable()`, and a **later** qualifying block at `timestamp = 12` is accepted as a "first proof," overwriting both `crossingTime` (`12`) and `finalizeAt` (`12 + 24 hours`).
  - *(Not reachable on mainnet via `DeployMomentPool.s.sol`, which sets `startTime = uint64(block.timestamp)`.)*
- **Suggested fix:** Reject `c.startTime == 0` in the constructor at [src/MomentPool.sol:168](../src/MomentPool.sol#L168):
  ```solidity
  if (c.threshold == 0 || c.basePrice == 0 || c.doublingPeriod == 0 || c.slotSeconds == 0 || c.startTime == 0) {
      revert BadConfig();
  }
  ```
- **Verification:** **Ran it** (reproduced in a throwaway Foundry test on a copy in `/tmp`).

---

#### 2. [Info] Narrow `uint64` arithmetic overflows in constructor and `_recordCrossing` near `type(uint64).max`
- **Location:** [src/MomentPool.sol:170](../src/MomentPool.sol#L170), [src/MomentPool.sol:189](../src/MomentPool.sol#L189), [src/MomentPool.sol:342](../src/MomentPool.sol#L342)
- **What's wrong:**
  1. Line 189 computes `_lastSlot = (c.deadline - c.genesisTime + c.slotSeconds - 1) / c.slotSeconds - 1` in `uint64`. Because line 175 already enforces `(c.deadline - c.genesisTime) % c.slotSeconds != 0`, this expression is mathematically identical to `(c.deadline - c.genesisTime) / c.slotSeconds`, which cannot overflow. As written, `+ c.slotSeconds - 1` panics (`0x11`) on valid `uint64` deadlines within `slotSeconds - 1` of `type(uint64).max`.
  2. Line 170 computes `c.startTime + c.minHorizon` in `uint64`, panicking (`0x11`) rather than reverting `BadConfig()` if their sum exceeds `type(uint64).max`.
  3. Line 341 checks `block.timestamp >= uint256(deadline) + NO_PROOF_DELAY` in `uint256`, but line 342 computes `finalizeAt = uint64(block.timestamp) + FINALIZATION_DELAY` in `uint64` — if `deadline > type(uint64).max - NO_PROOF_DELAY`, a first proof near `deadline + NO_PROOF_DELAY` either overflows `uint64` (blocking first proofs early) or truncates `block.timestamp` if `block.timestamp > type(uint64).max`.
- **Concrete failure scenario:**
  - Constructor with `genesisTime = 0`, `startTime = type(uint64).max - 2 days`, `capTime = startTime`, `minHorizon = 24 hours`, `deadline = type(uint64).max`, `slotSeconds = 12` (off-grid since `(2^64 - 1) % 12 == 3`, spans `< 512` groups): constructor reverts with `Panic(0x11)` on line 189.
  - Constructor with `startTime = type(uint64).max - 1 hours`, `minHorizon = 24 hours`, `deadline = type(uint64).max`: reverts with `Panic(0x11)` on line 170 instead of `BadConfig()`.
  - *(Unreachable with realistic Unix timestamps; `uint64` max is ~584 billion years out.)*
- **Suggested fix:**
  - Line 170: compare in `uint256`: `if (c.deadline <= uint256(c.startTime) + c.minHorizon || c.genesisTime > c.startTime) revert BadConfig();`.
  - Line 189: simplify to `_lastSlot = (c.deadline - c.genesisTime) / c.slotSeconds;` (exact given line 175's non-zero remainder check).
  - Optionally reject `uint256(c.deadline) + NO_PROOF_DELAY + FINALIZATION_DELAY > type(uint64).max` in the constructor so line 342 can never overflow/truncate.
- **Verification:** **Ran** lines 170 and 189 in a throwaway Foundry test in `/tmp`; **reasoned out** line 342.

---

#### 3. [Info] `HeaderLib._readLen` reverts with empty data instead of `BadRlp()` on truncated length prefixes
- **Location:** [src/lib/HeaderLib.sol:91-94](../src/lib/HeaderLib.sol#L91-L94)
- **What's wrong:** `_readLen` slices `b[p:p + ll]` without checking `p + ll <= b.length` (the comment notes the slice reverts). When a long-string or long-list header's length bytes are truncated, callers get an empty calldata-OOB revert instead of `HeaderLib.BadRlp()`. Also `if (ll > 8) revert BadRlp();` on line 92 is unreachable dead code because `b0 <= 0xff` guarantees `b0 - 0xb7 <= 8` and `b0 - 0xf7 <= 8`.
- **Concrete failure scenario:** Calling `HeaderLib.decode(hex"f9")` (1 byte, declaring a 2-byte list length) reverts with 0 bytes of revert data rather than `HeaderLib.BadRlp.selector`. No security impact: `decode` is `internal` and malformed input still reverts.
- **Suggested fix:** Check `if (p + ll > b.length) revert BadRlp();` before slicing (and drop or keep the `ll > 8` guard as desired).
- **Verification:** **Ran it** (verified in a throwaway Foundry test in `/tmp`).

---

#### 4. [Info] Off-mainnet environment variable bounds in `DeployMomentPool.s.sol`
- **Location:** [script/DeployMomentPool.s.sol:30](../script/DeployMomentPool.s.sol#L30), [script/DeployMomentPool.s.sol:34](../script/DeployMomentPool.s.sol#L34), [script/DeployMomentPool.s.sol:37](../script/DeployMomentPool.s.sol#L37)
- **What's wrong:** On mainnet (`block.chainid == 1`), `THRESHOLD` and `GENESIS` env vars are completely ignored and all launch values are hard-coded. On non-mainnet chains (testnets/Anvil):
  - Line 30 casts `vm.envOr("GENESIS", ...)` directly to `uint64`, silently truncating values `>= 2^64`.
  - Line 34 computes `(deadline - genesis) % 12`, panicking on underflow if `GENESIS > DEADLINE`.
  - Line 37 computes `threshold * 99 / 100`, overflowing if `THRESHOLD > type(uint256).max / 99`.
- **Concrete failure scenario:** Rehearsing on a non-mainnet chain with a misconfigured `GENESIS` (e.g., milliseconds instead of seconds, or `> DEADLINE`) silently truncates or panics before reaching `BadConfig()`.
- **Suggested fix:** Only worth changing if you want cleaner errors during rehearsals (e.g., check `genesisRaw <= DEADLINE` before casting, and `block.gaslimit / 99 >= threshold / 100` or `mulDiv`). No change needed for mainnet safety.
- **Verification:** **Reasoned it out** (also ran `forge script` dry-run simulation without `--broadcast` for the launch parameters).

---

### What Was Checked and Found Correct

- **Settlement, winner bijection, and payout snapshot ([src/MomentPool.sol:392-561](../src/MomentPool.sol#L392-L561)):**
  - `isWinner(id)` partitions `{winningSlotBelow}` (if `belowWins`), `{winningSlotAbove}` (if `aboveWins`), and `{LATER_BASE + 1 .. LATER_BASE + laterCounted}` (if `laterWins`). The three sets are strictly disjoint (`winningSlotBelow <= s < s + 1 <= winningSlotAbove <= _lastSlot < LATER_BASE`, and `LATER_BASE` itself is never minted), so `winnerCount` always equals the exact number of winning token IDs — including on off-grid timestamps where a slot and `later` could tie (verified in `/tmp` test).
  - Every winning ticket paid `>= basePrice >= 1 wei`, and no ETH leaves before the first claim (`refundSeed` requires `winnerCount == 0`), so at the first claim `address(this).balance >= winnerCount * basePrice >= winnerCount`. Thus `payout = address(this).balance / winnerCount >= 1`, guaranteeing the `if (amount == 0)` snapshot guard can never re-trigger on subsequent claims even with `basePrice == 1 wei` (verified in `/tmp` test).
  - `claimed[tokenId]` is set before `safeTransferETH`; every winner can claim at most once; `seed()` reverts `AlreadyFinalized()` after finalization; `refundSeed(to)` requires `to != address(0)`, `finalized`, `winnerCount == 0`, zeroes `seedOf[msg.sender]` before paying, and is always covered by contract balance.
- **Timing boundaries ([src/MomentPool.sol:214-217](../src/MomentPool.sol#L214-L217), [src/MomentPool.sol:332-349](../src/MomentPool.sol#L332-L349), [src/MomentPool.sol:392-404](../src/MomentPool.sol#L392-L404)):**
  - When `crossingTime == 0`, `deadline + NO_PROOF_DELAY` cleanly partitions time with zero overlap and zero gap: strictly before it, first proofs are accepted and no-proof `finalize()` reverts; at or after it, first proofs revert `ProofWindowClosed()` and no-proof `finalize()` is enabled.
  - Replacement proofs require `timestamp < crossingTime` and `!finalized`, preserve `finalizeAt`, and stay enabled even past `deadline + NO_PROOF_DELAY` or `finalizeAt` until `finalize()` executes.
  - `salesOpen()` allows `buyLater()` at `block.timestamp == deadline - minHorizon` (slots require `< deadline`, so the last slot is buyable up to `deadline - 1 - minHorizon` on mainnet), and closes permanently once `crossingTime != 0` or `finalized`.
- **Two-level bitmap, binary search, and early stop ([src/MomentPool.sol:301-313](../src/MomentPool.sol#L301-L313), [src/MomentPool.sol:408-509](../src/MomentPool.sol#L408-L509)):**
  - `_markTaken` and `_clearTaken` preserve the invariant that bit `w & 255` in `_wordBits[w >> 8]` is set iff `_slotBits[w] != 0`.
  - `_upTo` (`i == 255` special-cased), `_below`, `LibBit.fls`/`ffs`, `lowest = _firstSlot >> 16` (`g <= lowest` prevents underflow at `g == 0`), and `highest = _lastSlot >> 16` (`g >= highest` handles `s + 1 = _lastSlot + 1` including across word and 65,536-slot group boundaries; tested at `_lastSlot = 65535` in `/tmp`).
  - Early-stop loop: when `hi` is late (`_getExtraData(hi) >= t`) and `slotTime(hi) - t >= bound`, `hi` cannot win and every `hi' > hi` has strictly larger distance `> bound`, so no subsequent slot can beat or tie `bound`. When `hi` is in-time at distance `== bound`, the loop doesn't enter and `hi` ties cleanly.
  - `_laterBoughtBefore(t)` uses upper-midpoint `(lo + hi + 1) >> 1` over `1..laterSold`, whose extraData timestamps are monotonically non-decreasing; terminates for all `laterSold >= 0` and returns the exact count `< t`.
- **Late-ticket handling ([src/MomentPool.sol:353-387](../src/MomentPool.sol#L353-L387), [src/MomentPool.sol:418-428](../src/MomentPool.sol#L418-L428)):**
  - `isLate`, `voidLate`, `_pickWinners` slot skipping, and `_laterBoughtBefore` all enforce the exact same boundary (`boughtAt >= crossingTime` is late).
  - No slot `<= s` can ever be late because `_buySlot` enforces `slotTime(slot) >= boughtAt + minHorizon` with `minHorizon >= 24 hours > 0`, giving `boughtAt < slotTime(slot) <= t`.
  - `voidLate` skips `id >= LATER_BASE` and already-cleared bits (resistant to batch front-running), creates no new storage slots, remains valid if `crossingTime` moves earlier, and can be called after `finalizeAt` as long as `!finalized`.
- **ERC-721 transfer rule and ETH rejection ([src/MomentPool.sol:568-604](../src/MomentPool.sol#L568-L604), [lib/solady/src/tokens/ERC721.sol](../lib/solady/src/tokens/ERC721.sol)):**
  - Checked every public/external function of Solady `ERC721`: all four `payable` functions (`approve`, `transferFrom`, `safeTransferFrom(3)`, `safeTransferFrom(4)`) are overridden to revert `NoEther()` on `msg.value != 0`; `setApprovalForAll` is non-payable.
  - All transfer entry points invoke `MomentPool.transferFrom` -> `super.transferFrom` -> `_beforeTokenTransfer` with the original `msg.sender`. Passing `from == address(0)` skips `_beforeTokenTransfer` and reverts `TransferFromIncorrectOwner()` in Solady; passing `from == msg.sender != owner` after finalization reverts `TransferFromIncorrectOwner()` in Solady; operators/approved spenders after finalization revert `NotTransferable()` in `_beforeTokenTransfer`.
  - Solady's `transferFrom` preserves the upper 96 bits (`extraData` = purchase timestamp) across transfers, including self-transfers (`from == to`).
- **`HeaderLib` RLP decoding and EIP-2935 ([src/lib/HeaderLib.sol:11-101](../src/lib/HeaderLib.sol#L11-L101)):**
  - Verified EIP-2935 address (`0x0000F90827F1C53a10cb7A02335B175320002935`) and disassembled its runtime bytecode (`VerifyDeployment.s.sol:51`): accepts 32-byte block number `N - 8191 <= number <= N - 1` and returns `sload(number % 8191)`, reverting otherwise. `canonicalHash` rejects `number >= block.number`, checks `blockhash` first, validates `ok && ret.length == 32 && hash != 0`.
  - Field indices (8 number, 9 gasLimit, 11 timestamp, 15 baseFee) match Ethereum execution headers; trailing fields (Glamsterdam and beyond) are ignored; `keccak256(rlp) == canonicalHash(h.number)` binds canonical encoding; `_toUint` safely handles `0..32` byte slices without underflow or trailing-byte bleed.
- **Pricing, `buyMany`, and reentrancy ([src/MomentPool.sol:199-294](../src/MomentPool.sol#L199-L294), [src/MomentPool.sol:537-561](../src/MomentPool.sol#L537-L561)):**
  - Verified Solady `expWad(0) == 1e18` exactly and monotonicity across all `k` range-reduction boundaries up to `MAX_EXP_WAD = 130e18`, so `price()` is monotonically non-decreasing in `[basePrice, maxPrice]`.
  - `buyMany` validates upfront `msg.value >= p * slots.length`, skips taken and repeated slots, reverts `SlotTaken(slots[0])` if `bought == 0`, reverts atomically on any unowned invalid slot, and refunds `msg.value - p * bought`.
  - All ETH-sending functions (`buy`, `buyMany`, `buyLater`, `claim`, `refundSeed`) are `nonReentrant` and update all state before external calls; mints use `_mintAndSetExtraDataUnchecked` (no receiver callback); reentering non-guarded functions (`proveCrossing*`, `seed`, `voidLate`, `transferFrom`, `finalize`) from `_refund`, `claim`, `refundSeed`, or `onERC721Received` cannot observe stale state or break invariants (reentering `proveCrossingNow` from `_refund` tested in `/tmp`).
- **Mainnet launch config & existing test suite ([script/DeployMomentPool.s.sol](../script/DeployMomentPool.s.sol)):**
  - Verified constants: `MAINNET_GENESIS = 1_606_824_023` (2020-12-01 12:00:23 UTC), `capTime = 1_801_267_200` (2027-01-30 00:00:00 UTC), `DEADLINE = 1_819_670_400` (2027-08-31 00:00:00 UTC), `(DEADLINE - MAINNET_GENESIS) % 12 == 1` (off-grid), 31 summary groups (`240..270`, well below 512), 99% gas-limit guard (`198M`), and `maxPrice ≈ 0.1902 ETH` at Dec 1 launch.
  - Ran offline `forge test` (110 passed, 0 failed, 9 skipped fork/FFI tests) and `forge script script/DeployMomentPool.s.sol` dry-run simulation (succeeded, 3.80M gas).
