# 08. GPT-6.1 Sol, xhigh: contracts review, 2026-11-30

An AI review of the contracts (`src/`, the deploy script), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** 1 low
- **What changed:** `refundSeed(to)` pays a recipient the seeder names

---

Found **one low-severity issue**. No critical, high, or medium findings.

1. **Low — Seed refunds can be permanently stuck for contracts that reject ETH.**  
   [MomentPool.sol:529](../src/MomentPool.sol#L529)

   `refundSeed()` always sends ETH to `msg.sender`, with no option to select another recipient.

   **Example:** A non-upgradeable sponsor contract with no payable receiver calls `seed()` with 1 ETH. No tickets sell, and the pool finalizes with `winnerCount == 0`. Its `refundSeed()` call reverts with `ETHTransferFailed()`. The credit remains intact, but neither the sponsor nor its controller can redirect the refund. This locks that sponsor’s ETH without affecting other participants.

   **Suggested change:** Add `refundSeed(address payable recipient)`, debiting only `seedOf[msg.sender]` and retaining the reentrancy guard.

   **Verification:** Reproduced successfully in [AuditReview.t.sol:92](a scratch copy).

Checked and found correct:

- Settlement selects the closest eligible tickets; claims pay once, and the first successful claim fixes everyone’s share. Forced ETH before and after that snapshot behaves as documented.
- Seeds added after a proof enter the pot, or remain refundable when every ticket is late.
- Deadline, `finalizeAt`, and deadline + 30h boundaries are consistent. A block cannot admit both a first proof and no-proof finalization.
- Same-block purchases are late, purchase timestamps survive transfers, and the later-ticket binary search includes exactly the strict prefix bought before the target.
- Bitmap searches and clearing passed additional boundary fuzzing. The empty search across the maximum 512 groups used **1,241,493 gas**; late-ticket cleanup remains the documented remedy for large piles.
- Solady’s transfer paths enforce the freeze and owner-only rule, including both safe-transfer variants. Existing real-Seaport tests passed.
- Header decoding and canonical verification passed, including BLOCKHASH distances 256/257 and EIP-2935 distances 8191/8192, consistent with [EIP-2935](https://eips.ethereum.org/EIPS/eip-2935).
- Pricing, purchase validation, refunds, constructor bounds, deployment guard, and metadata showed no additional correctness issue.

All **85 existing tests passed**. Ten additional review tests passed across the applicable gas-limit configurations. Repository source, scripts, and tests were unchanged.

The scoped contracts retain permissionless settlement without an administrator; public ticket ownership and timely proof submission remain accepted tradeoffs. Used [ethskills security guidance](~/.codex/skills/ethskills/security/SKILL.md) and sent scrubbed feedback.
