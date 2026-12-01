# 12. GPT-6.1 Sol, xhigh: contracts review, 2026-11-30

An AI review of the contracts (`src/`, the deploy script), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** none
- **What changed:** –

---

No actionable critical, high, medium, or low findings in the reviewed working tree.

Checked and found correct:

- **Winner selection:** [MomentPool.sol:408](../src/MomentPool.sol#L408). The early stop cannot discard a winner or tie: it stops on a **late** slot at distance ≥ `bound`, and every subsequent slot is strictly farther away. A live slot exactly at `bound` is included when reached; a live slot farther away is correctly excluded. `bound == none`, deadline settlement, the last group, and `bestDistance`/`winnerCount`/`isWinner` behaved correctly. `slotTime(hi) - t` cannot underflow because the upward search starts at `floor((t-genesis)/slotSeconds) + 1`.
- **Late tickets and settlement:** [MomentPool.sol:332](../src/MomentPool.sol#L332). Earlier proofs preserve the original finalization time. Late slots cannot lie below the target. The later-ticket binary search correctly excludes purchases at the crossing timestamp, and Solady preserves purchase timestamps through transfers.
- **Seed refunds and claims:** [MomentPool.sol:553](../src/MomentPool.sol#L553). Refunds use only the caller’s seed, reject zero recipients, clear the balance before payment, and restore it if payment fails. Refund and claim callbacks cannot reenter payment functions. Finalized `winnerCount` makes refunds and claims mutually exclusive.
- **ERC721 transfers:** [MomentPool.sol:590](../src/MomentPool.sol#L590). Both safe-transfer overloads reach the guarded transfer path. Approved operators cannot move finalized winners. Ownership checks prevent bypassing the mint exemption.
- **Headers:** [HeaderLib.sol:35](../src/lib/HeaderLib.sol#L35). Canonical hashing, positional RLP decoding, appended fields, BLOCKHASH fallback, and EIP-2935 behaved correctly. Additional fork checks confirmed the inclusive 8,191-block boundary and rejection at 8,192 blocks, current blocks, and future blocks.
- Pricing, batch purchases/refunds, constructor bounds, metadata, and the [deployment guard](../script/DeployMomentPool.s.sol#L21) matched the stated behavior. Deployment succeeds at 197,999,999 gas and refuses at 198,000,000; mainnet ignores the environment threshold override.

The documented gas limitation remains. Search work is **O(traversed late slots + groups + log(laterSold))**; the optimization does not bound an uncompetitive pile. Cold-storage harness measurements under configured Prague rules were:

- 6,000 dense late slots, no live candidate: **20.09M gas**.
- 4,000 sparse late slots, no live candidate: **24.68M gas**.
- 6,000 late slots with a close lower winner: **111k gas**.
- Empty search spanning 512 groups: **1.235M gas**.

Large piles can therefore still require `voidLate`, as documented.

Validation: **all 91 existing tests passed**, including eight mainnet fork tests. An additional **5,000-case independent winner comparison** and targeted refund, boundary, and gas probes passed. Slither reported only expected equality, timestamp, and purchase-loop warnings.

Temporary probes: [ReviewProbe.t.sol](/tmp/wen200m-review-ItMJoj/test/ReviewProbe.t.sol), [HeaderWindowProbe.t.sol](/tmp/wen200m-review-ItMJoj/test/HeaderWindowProbe.t.sol). No repository files were changed.
