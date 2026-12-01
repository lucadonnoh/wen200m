// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {MomentPool} from "../src/MomentPool.sol";

/// Kontrol cheatcodes (same selectors as runtimeverification/kontrol-cheatcodes), declared inline
/// so the harness needs no extra dependency.
interface KontrolCheats {
    function symbolicStorage(address) external;
    function infiniteGas() external;
}

/// Receives a payout and tries to claim the same ticket again from inside the transfer.
contract Reenterer {
    MomentPool immutable pool;
    uint256 public tokenId;
    bool public reentered; // the inner claim was attempted
    bool public reenteredOk; // ... and succeeded (must never happen)

    constructor(MomentPool p) {
        pool = p;
    }

    function setTokenId(uint256 id) external {
        tokenId = id;
    }

    function doClaim() external returns (bool ok) {
        (ok,) = address(pool).call(abi.encodeCall(MomentPool.claim, (tokenId)));
    }

    receive() external payable {
        if (reentered) return;
        reentered = true;
        (bool ok,) = address(pool).call(abi.encodeCall(MomentPool.claim, (tokenId)));
        reenteredOk = ok;
    }
}

/// Money-safety proofs for MomentPool, run by Kontrol on the compiled bytecode.
///
/// Every proof starts from the launch-config pool deployed in setUp, then makes ALL of the pool's
/// storage symbolic (`kevm.symbolicStorage`), so each proof covers every reachable state and any
/// unreachable one the assumptions don't exclude. Only the assumptions written in each proof
/// constrain that state. Immutables live in the bytecode, so they keep the launch values.
///
/// A proof passes when every execution path either violates an assumption or satisfies every
/// assertion. Calls under test are low-level, so a revert is an ordinary outcome, not a failure.
contract MomentPoolKontrol is Test {
    KontrolCheats constant kevm = KontrolCheats(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint64 constant GENESIS = 1_606_824_023; // mainnet beacon genesis
    uint64 constant SLOT = 12;
    uint64 constant T0 = 1_796_083_200; // 2026-12-01 00:00 UTC
    uint64 constant DEADLINE = 1_819_670_400; // 2027-08-31 00:00 UTC
    uint64 constant CAP_TIME = T0 + 60 days;

    // Plain EOAs (no code), used as the paid party so the payment itself is plain ETH movement.
    address constant CLAIMER = address(0xC1A1);
    address constant RECIPIENT = address(0xBEEF);
    address constant SEEDER = address(0x5EED);
    address constant BUYER = address(0xB0B);

    // Realistic size bounds (see README): all ETH that exists is < 2^87 wei; ticket counts < 2^64.
    uint256 constant MAX_ETH = 2 ** 128;
    uint256 constant MAX_COUNT = 2 ** 64;

    MomentPool pool;

    function setUp() public {
        vm.warp(T0);
        vm.roll(1_000_000);
        pool = new MomentPool(
            MomentPool.Config({
                name: "wen 200M?",
                symbol: "WEN200M",
                threshold: 200_000_000,
                startTime: T0,
                deadline: DEADLINE,
                minHorizon: 7 days,
                doublingPeriod: 7 days,
                basePrice: 0.0005 ether,
                capTime: CAP_TIME,
                genesisTime: GENESIS,
                slotSeconds: SLOT
            })
        );
    }

    // ------------------------------------------------------------------ helpers

    /// Forget everything the pool stored: storage becomes arbitrary, balance becomes `bal`.
    function _arbitraryPool(uint256 bal) internal {
        vm.assume(bal < MAX_ETH);
        kevm.symbolicStorage(address(pool));
        vm.deal(address(pool), bal);
    }

    function _claimAs(address who, uint256 id) internal returns (bool ok) {
        vm.prank(who);
        (ok,) = address(pool).call(abi.encodeCall(MomentPool.claim, (id)));
    }

    function _refundAs(address who, address to) internal returns (bool ok) {
        vm.prank(who);
        (ok,) = address(pool).call(abi.encodeCall(MomentPool.refundSeed, (payable(to))));
    }

    // ------------------------------------------------------------------ 1. at most one payment per ticket

    /// After any successful claim(id), claimed[id] is set, and a second claim(id) by anyone reverts.
    function prove_claim_atMostOnce(uint256 id, uint256 bal, address second) public {
        _arbitraryPool(bal);
        if (!_claimAs(CLAIMER, id)) return;
        assert(pool.claimed(id));
        assert(!_claimAs(second, id));
    }

    /// A winner contract that re-enters claim(id) from its receive() never gets a second payment.
    function prove_claim_noReentrantDoubleClaim(uint256 id, uint256 bal) public {
        Reenterer r = new Reenterer(pool);
        r.setTokenId(id);
        _arbitraryPool(bal);
        if (!r.doClaim()) return;
        assert(pool.claimed(id));
        assert(!r.reenteredOk());
    }

    // ------------------------------------------------------------------ 2. fixed payout

    /// A successful claim pays the claimer exactly `payout` as it stands after the claim, takes exactly
    /// that from the pool, and never changes a payout that was already non-zero.
    function prove_claim_paysExactlyPayout(uint256 id, uint256 bal, uint256 claimerBal) public {
        _arbitraryPool(bal);
        vm.assume(claimerBal < MAX_ETH);
        vm.deal(CLAIMER, claimerBal);
        uint256 p0 = pool.payout();

        if (!_claimAs(CLAIMER, id)) return;

        uint256 p1 = pool.payout();
        if (p0 != 0) assert(p1 == p0);
        assert(CLAIMER.balance == claimerBal + p1);
        assert(address(pool).balance == bal - p1);
    }

    // ------------------------------------------------------------------ 3. claims and refunds exclude each other

    /// With winnerCount == 0 every claim reverts, whoever calls, given J: payout != 0 => winnerCount != 0.
    function prove_claim_revertsWithoutWinners(uint256 id, uint256 bal, address caller) public {
        _arbitraryPool(bal);
        vm.assume(pool.winnerCount() == 0);
        vm.assume(pool.payout() == 0); // J (see README), with winnerCount == 0
        assert(!_claimAs(caller, id));
    }

    /// With winnerCount > 0 every refundSeed reverts, whoever calls and whatever the recipient.
    function prove_refund_revertsWithWinners(uint256 bal, address caller, address to) public {
        _arbitraryPool(bal);
        vm.assume(pool.winnerCount() != 0);
        assert(!_refundAs(caller, to));
    }

    // ------------------------------------------------------------------ 4. refund correctness

    /// A successful refundSeed pays `to` exactly the caller's seedOf, takes exactly that from the
    /// pool, and zeroes it. The amount is non-zero.
    function prove_refund_exact(uint256 bal, address caller, uint256 toBal) public {
        _arbitraryPool(bal);
        vm.assume(toBal < MAX_ETH);
        vm.deal(RECIPIENT, toBal);
        uint256 s0 = pool.seedOf(caller);

        if (!_refundAs(caller, RECIPIENT)) return;

        assert(s0 != 0);
        assert(pool.seedOf(caller) == 0);
        assert(RECIPIENT.balance == toBal + s0);
        assert(address(pool).balance == bal - s0);
    }

    /// refundSeed(address(0)) always reverts.
    function prove_refund_zeroRecipientReverts(uint256 bal, address caller) public {
        _arbitraryPool(bal);
        assert(!_refundAs(caller, address(0)));
    }

    // ------------------------------------------------------------------ 5. inductive solvency

    /// I1: once payout is set, the pool holds it for every unpaid winner.
    ///   paid <= winnerCount, payout != 0 => winnerCount != 0 (J),
    ///   payout != 0 => balance >= (winnerCount - paid) * payout
    /// where `paid` (a ghost) is the number of claims made so far, which is the number of winning
    /// tickets with claimed[] set. Counting lemma, assumed: if `id` is a winner and unclaimed, then
    /// paid < winnerCount (the winners number winnerCount, and `id` is one not yet counted).
    /// Claim step: after a successful claim(id), I1 holds with paid + 1.
    function prove_claim_preservesSolvency(uint256 id, uint256 bal, uint256 paid) public {
        _arbitraryPool(bal);
        uint256 wc = pool.winnerCount();
        uint256 p0 = pool.payout();
        vm.assume(wc < MAX_COUNT);
        vm.assume(p0 < MAX_ETH);
        vm.assume(paid <= wc);
        vm.assume(p0 == 0 || wc != 0);
        vm.assume(p0 == 0 || bal >= (wc - paid) * p0);
        if (pool.isWinner(id) && !pool.claimed(id)) vm.assume(paid < wc);

        if (!_claimAs(CLAIMER, id)) return;

        uint256 paid1 = paid + 1;
        uint256 p1 = pool.payout();
        assert(pool.winnerCount() == wc);
        assert(paid1 <= wc);
        assert(p1 == 0 || wc != 0);
        assert(p1 == 0 || address(pool).balance >= (wc - paid1) * p1);
    }

    /// I2: while nobody can win (not finalized yet, or finalized with winnerCount == 0), the pool holds
    /// every seed:  (!finalized || winnerCount == 0) => balance >= seedSum,  where seedSum (a ghost)
    /// is the sum of seedOf over all addresses. Element-of-sum lemma, assumed: seedOf[a] <= seedSum.
    /// Refund step: a successful refundSeed lowers seedSum by exactly what it pays, and I2 still holds.
    function prove_refund_preservesSolvency(uint256 bal, address caller, uint256 seedSum, uint256 toBal)
        public
    {
        _arbitraryPool(bal);
        vm.assume(toBal < MAX_ETH);
        vm.deal(RECIPIENT, toBal);
        uint256 s0 = pool.seedOf(caller);
        vm.assume(s0 <= seedSum);
        if (!pool.finalized() || pool.winnerCount() == 0) vm.assume(bal >= seedSum);

        if (!_refundAs(caller, RECIPIENT)) return;

        uint256 paidOut = RECIPIENT.balance - toBal;
        uint256 seedSum1 = seedSum - s0 + pool.seedOf(caller); // the ghost follows the one entry that changed
        assert(pool.finalized() && pool.winnerCount() == 0);
        assert(paidOut == s0);
        assert(address(pool).balance >= seedSum1);
    }

    /// Seed step for I2: seed() adds exactly msg.value to the caller's seedOf and to the balance.
    function prove_seed_preservesSolvency(uint256 bal, uint256 v, uint256 seedSum) public {
        _arbitraryPool(bal);
        vm.assume(v < MAX_ETH);
        vm.assume(seedSum < MAX_ETH);
        uint256 s0 = pool.seedOf(SEEDER);
        vm.assume(s0 <= seedSum);
        if (!pool.finalized() || pool.winnerCount() == 0) vm.assume(bal >= seedSum);
        uint256 p0 = pool.payout();
        uint256 wc0 = pool.winnerCount();
        vm.deal(SEEDER, v);
        vm.deal(address(this), v);

        vm.prank(SEEDER);
        (bool ok,) = address(pool).call{value: v}(abi.encodeCall(MomentPool.seed, ()));
        if (!ok) return;

        uint256 s1 = pool.seedOf(SEEDER);
        assert(s1 == s0 + v);
        assert(address(pool).balance == bal + v);
        assert(pool.payout() == p0 && pool.winnerCount() == wc0);
        uint256 seedSum1 = seedSum - s0 + s1;
        if (!pool.finalized() || pool.winnerCount() == 0) assert(address(pool).balance >= seedSum1);
    }

    /// Buy step for I2 (at a fixed time before the price cap, so price() is a constant): a successful
    /// buy(slot) keeps exactly price() however much is sent, and touches no seed, payout or winner
    /// state.
    function prove_buy_preservesSolvency(uint256 bal, uint64 slot, uint256 v, address a) public {
        vm.warp(T0 + 3 days + 17);
        _arbitraryPool(bal);
        vm.assume(v < MAX_ETH);
        uint256 p = pool.price();
        uint256 s0 = pool.seedOf(a);
        uint256 p0 = pool.payout();
        uint256 wc0 = pool.winnerCount();
        bool f0 = pool.finalized();
        vm.deal(BUYER, v);
        vm.deal(address(this), v);

        vm.prank(BUYER);
        (bool ok,) = address(pool).call{value: v}(abi.encodeCall(MomentPool.buy, (slot)));
        if (!ok) return;

        assert(address(pool).balance == bal + p);
        assert(pool.seedOf(a) == s0);
        assert(pool.payout() == p0 && pool.winnerCount() == wc0 && pool.finalized() == f0);
    }

    /// Same for buyLater().
    function prove_buyLater_preservesSolvency(uint256 bal, uint256 v, address a) public {
        vm.warp(T0 + 3 days + 17);
        _arbitraryPool(bal);
        vm.assume(v < MAX_ETH);
        uint256 p = pool.price();
        uint256 s0 = pool.seedOf(a);
        uint256 p0 = pool.payout();
        uint256 wc0 = pool.winnerCount();
        bool f0 = pool.finalized();
        vm.deal(BUYER, v);
        vm.deal(address(this), v);

        vm.prank(BUYER);
        (bool ok,) = address(pool).call{value: v}(abi.encodeCall(MomentPool.buyLater, ()));
        if (!ok) return;

        assert(address(pool).balance == bal + p);
        assert(pool.seedOf(a) == s0);
        assert(pool.payout() == p0 && pool.winnerCount() == wc0 && pool.finalized() == f0);
    }

    // ------------------------------------------------------------------ after finalization: nothing else moves money

    /// Once finalized, every function that takes money in or could change the result reverts,
    /// whoever calls, with any value and any arguments. So payout, winnerCount, seedOf and the
    /// balance (outside claim and refundSeed) are frozen from finalization on.
    function _assumeFinalized(uint256 bal, uint256 v) internal {
        _arbitraryPool(bal);
        vm.assume(pool.finalized());
        vm.assume(v < MAX_ETH);
    }

    /// Calls the pool as `who`, sending `v`. The caller is funded first, so a revert comes from the
    /// pool, not from the caller being unable to pay.
    function _callAs(address who, uint256 v, bytes memory data) internal returns (bool ok) {
        if (v != 0) {
            vm.deal(who, v);
            vm.deal(address(this), v); // whichever account the engine debits for a pranked call
        }
        vm.prank(who);
        (ok,) = address(pool).call{value: v}(data);
    }

    function prove_closed_buy(uint256 bal, uint256 v, uint64 slot) public {
        _assumeFinalized(bal, v);
        assert(!_callAs(BUYER, v, abi.encodeCall(MomentPool.buy, (slot))));
    }

    function prove_closed_buyMany(uint256 bal, uint256 v, uint64 s1, uint64 s2) public {
        _assumeFinalized(bal, v);
        uint64[] memory slots = new uint64[](2);
        slots[0] = s1;
        slots[1] = s2;
        assert(!_callAs(BUYER, v, abi.encodeCall(MomentPool.buyMany, (slots))));
    }

    function prove_closed_buyLater(uint256 bal, uint256 v) public {
        _assumeFinalized(bal, v);
        assert(!_callAs(BUYER, v, abi.encodeCall(MomentPool.buyLater, ())));
    }

    function prove_closed_seed(uint256 bal, uint256 v) public {
        _assumeFinalized(bal, v);
        assert(!_callAs(BUYER, v, abi.encodeCall(MomentPool.seed, ())));
    }

    function prove_closed_finalize(uint256 bal, address who) public {
        _assumeFinalized(bal, 0);
        assert(!_callAs(who, 0, abi.encodeCall(MomentPool.finalize, ())));
    }

    function prove_closed_proveCrossingNow(uint256 bal, address who) public {
        _assumeFinalized(bal, 0);
        assert(!_callAs(who, 0, abi.encodeCall(MomentPool.proveCrossingNow, ())));
    }

    function prove_closed_proveCrossing(uint256 bal, address who, bytes32 h0, bytes32 h1, bytes32 h2) public {
        _assumeFinalized(bal, 0);
        bytes memory header = abi.encodePacked(h0, h1, h2);
        assert(!_callAs(who, 0, abi.encodeCall(MomentPool.proveCrossing, (header))));
    }

    function prove_closed_voidLate(uint256 bal, address who, uint256 i1, uint256 i2) public {
        _assumeFinalized(bal, 0);
        uint256[] memory ids = new uint256[](2);
        ids[0] = i1;
        ids[1] = i2;
        assert(!_callAs(who, 0, abi.encodeCall(MomentPool.voidLate, (ids))));
    }

    /// The ERC-721 entry points that still work after finalization (moving an unclaimed winner, and
    /// approvals) never touch the money state: balance, payout, winnerCount, seedOf, claimed.
    function prove_transferFrom_keepsMoneyState(
        uint256 bal,
        address who,
        address from,
        address to,
        uint256 id,
        address a,
        uint256 x
    ) public {
        _arbitraryPool(bal);
        uint256 p0 = pool.payout();
        uint256 wc0 = pool.winnerCount();
        uint256 s0 = pool.seedOf(a);
        bool c0 = pool.claimed(x);

        if (!_callAs(who, 0, abi.encodeCall(MomentPool.transferFrom, (from, to, id)))) return;

        assert(address(pool).balance == bal);
        assert(pool.payout() == p0 && pool.winnerCount() == wc0);
        assert(pool.seedOf(a) == s0 && pool.claimed(x) == c0);
    }

    /// No ETH enters through the payable ERC-721 functions (Solady makes them payable).
    function prove_erc721_refusesEther(uint256 bal, uint256 v, address to, uint256 id) public {
        _arbitraryPool(bal);
        vm.assume(0 < v && v < MAX_ETH);
        address who = BUYER;
        assert(!_callAs(who, v, abi.encodeCall(MomentPool.approve, (to, id))));
        assert(!_callAs(who, v, abi.encodeCall(MomentPool.transferFrom, (who, to, id))));
        assert(!_callAs(who, v, abi.encodeWithSignature("safeTransferFrom(address,address,uint256)", who, to, id)));
        assert(
            !_callAs(who, v, abi.encodeWithSignature("safeTransferFrom(address,address,uint256,bytes)", who, to, id, ""))
        );
    }
}
