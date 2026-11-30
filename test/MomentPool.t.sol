// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {LibString} from "solady/utils/LibString.sol";
import {Base64} from "solady/utils/Base64.sol";
import {MomentPool} from "../src/MomentPool.sol";
import {HeaderLib} from "../src/lib/HeaderLib.sol";
import {HeaderBuilder, MockHistory} from "./utils/HeaderUtils.sol";
import {PoolFixture} from "./utils/PoolFixture.sol";

contract MomentPoolTest is PoolFixture {
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address dave = makeAddr("dave");

    function setUp() public {
        _deploy();
    }

    // ------------------------------------------------------------ config

    function test_constructor_rejectsBadConfig() public {
        MomentPool.Config memory c = _config();
        c.capTime = c.startTime - 1;
        vm.expectRevert(MomentPool.BadConfig.selector);
        new MomentPool(c);

        c = _config();
        c.capTime = c.deadline + 1;
        vm.expectRevert(MomentPool.BadConfig.selector);
        new MomentPool(c);

        c = _config();
        c.deadline = c.startTime + c.minHorizon;
        vm.expectRevert(MomentPool.BadConfig.selector);
        new MomentPool(c);

        c = _config();
        c.doublingPeriod = 0;
        vm.expectRevert(MomentPool.BadConfig.selector);
        new MomentPool(c);

        c = _config();
        c.slotSeconds = 0;
        vm.expectRevert(MomentPool.BadConfig.selector);
        new MomentPool(c);

        c = _config();
        c.genesisTime = c.startTime + 1;
        vm.expectRevert(MomentPool.BadConfig.selector);
        new MomentPool(c);
    }

    // ------------------------------------------------------------ price

    function test_price_doublesEvery7DaysUntilJan30() public {
        assertApproxEqRel(pool.maxPrice(), MAX_PRICE, 1e10); // 0.0005 ETH * 2^(60/7), about 0.19 ETH
        assertEq(pool.price(), PRICE);
        vm.warp(T0 + 7 days);
        assertApproxEqRel(pool.price(), 2 * PRICE, 1e10);
        vm.warp(T0 + 14 days);
        assertApproxEqRel(pool.price(), 4 * PRICE, 1e10);
        vm.warp(CAP_TIME - 1);
        assertLt(pool.price(), pool.maxPrice());
        vm.warp(CAP_TIME);
        assertEq(pool.price(), pool.maxPrice());
        vm.warp(DEADLINE + 365 days);
        assertEq(pool.price(), pool.maxPrice());
    }

    function test_price_risesEveryBlockBeforeTheCap() public {
        vm.warp(T0 + 20 days);
        uint256 before = pool.price();
        vm.warp(block.timestamp + 12);
        assertGt(pool.price(), before);
        assertLt(pool.price(), before * 100_01 / 100_00); // < 0.01% per block
    }

    function testFuzz_price_monotoneAndBounded(uint64 a, uint64 b) public {
        uint256 t1 = bound(a, T0, T0 + 800 days);
        uint256 t2 = bound(b, t1, T0 + 800 days);
        vm.warp(t1);
        uint256 p1 = pool.price();
        vm.warp(t2);
        uint256 p2 = pool.price();
        assertLe(p1, p2);
        assertGe(p1, PRICE);
        assertLe(p2, pool.maxPrice());
    }

    // ------------------------------------------------------------ slots

    function test_buy_theTicketIsTheSlot() public {
        uint64 slot = slotAt(CROSSING);
        vm.deal(alice, PRICE);
        vm.expectEmit(true, true, false, true, address(pool));
        emit MomentPool.Bought(slot, alice, slotTs(slot), PRICE);
        vm.prank(alice);
        uint256 id = pool.buy{value: PRICE}(slot);
        assertEq(id, slot);
        assertEq(pool.ownerOf(slot), alice);
        assertEq(pool.guessOf(slot), CROSSING);
        assertEq(pool.slotTime(slot), CROSSING);
        assertTrue(pool.isTaken(slot));
        assertFalse(pool.isTaken(slot + 1));
    }

    function test_buy_slotsAreExclusive() public {
        uint64 slot = slotAt(CROSSING);
        _buy(alice, CROSSING);
        vm.deal(bob, PRICE);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(MomentPool.SlotTaken.selector, slot));
        pool.buy{value: PRICE}(slot);
        // The neighbouring slot, 12 seconds later, is still free.
        vm.prank(bob);
        pool.buy{value: PRICE}(slot + 1);
        assertEq(pool.ownerOf(slot + 1), bob);
    }

    function test_buy_enforcesHorizonAndDeadline() public {
        uint64 first = slotAt(T0 + 7 days);
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        vm.expectRevert(MomentPool.GuessTooSoon.selector);
        pool.buy{value: PRICE}(first - 1);
        pool.buy{value: PRICE}(first);
        vm.expectRevert(MomentPool.GuessAfterDeadline.selector);
        pool.buy{value: PRICE}(slotAt(DEADLINE));
        pool.buy{value: PRICE}(slotAt(DEADLINE) - 1); // the last slot before the deadline
        vm.expectRevert(MomentPool.Underpaid.selector);
        pool.buy{value: PRICE - 1}(slotAt(CROSSING));
        vm.stopPrank();
    }

    function test_buyLater_isShared() public {
        uint256 a = _buyLater(alice);
        uint256 b = _buyLater(bob);
        assertEq(a, pool.LATER_BASE() + 1);
        assertEq(b, pool.LATER_BASE() + 2);
        assertEq(pool.guessOf(a), DEADLINE);
        assertEq(pool.laterSold(), 2);
        assertEq(pool.ticketsSold(), 2);
    }

    function test_buyLater_closesNearTheDeadline() public {
        vm.warp(DEADLINE - 7 days);
        _buyLater(bob); // the last moment it fits
        vm.warp(DEADLINE - 7 days + 1);
        uint256 p = pool.price();
        vm.deal(alice, p);
        vm.prank(alice);
        vm.expectRevert(MomentPool.SalesClosed.selector);
        pool.buyLater{value: p}();
    }

    function test_buy_refundsOverpayment() public {
        vm.warp(T0 + 10 days);
        uint256 p = pool.price();
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        pool.buy{value: 0.1 ether}(slotAt(CROSSING));
        assertEq(alice.balance, 1 ether - p);

        uint64[] memory slots = new uint64[](2);
        slots[0] = slotAt(CROSSING) + 1;
        slots[1] = slotAt(CROSSING) + 2;
        vm.prank(alice);
        pool.buyMany{value: 0.1 ether}(slots);
        vm.prank(alice);
        pool.buyLater{value: 0.1 ether}();
        assertEq(alice.balance, 1 ether - 4 * p);
        assertEq(address(pool).balance, 4 * p);
    }

    function test_buyMany_skipsTakenSlotsAndRefundsThem() public {
        uint64 s = slotAt(CROSSING);
        uint64[] memory slots = new uint64[](3);
        slots[0] = s;
        slots[1] = s + 1;
        slots[2] = s + 2;
        vm.deal(alice, 3 * PRICE);
        vm.prank(alice);
        assertEq(pool.buyMany{value: 3 * PRICE}(slots), 3);
        assertEq(pool.balanceOf(alice), 3);

        // Bob's range overlaps one of Alice's slots (someone front-ran him): he gets the other two
        // and the price of the third back. A slot repeated in his own list counts once.
        uint64[] memory mine = new uint64[](4);
        mine[0] = s + 2;
        mine[1] = s + 3;
        mine[2] = s + 4;
        mine[3] = s + 3;
        vm.deal(bob, 4 * PRICE);
        vm.prank(bob);
        assertEq(pool.buyMany{value: 4 * PRICE}(mine), 2);
        assertEq(pool.ownerOf(s + 2), alice);
        assertEq(pool.ownerOf(s + 3), bob);
        assertEq(pool.ownerOf(s + 4), bob);
        assertEq(bob.balance, 2 * PRICE);
        assertEq(pool.ticketsSold(), 5);

        // A batch where everything is taken buys nothing.
        vm.deal(carol, 3 * PRICE);
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(MomentPool.SlotTaken.selector, s));
        pool.buyMany{value: 3 * PRICE}(slots);

        // Any other bad slot still sinks the whole batch.
        uint64[] memory bad = new uint64[](2);
        bad[0] = s + 10;
        bad[1] = slotAt(T0 + 1 days); // too soon
        vm.prank(carol);
        vm.expectRevert(MomentPool.GuessTooSoon.selector);
        pool.buyMany{value: 2 * PRICE}(bad);
        assertFalse(pool.isTaken(s + 10));
    }

    function test_buyMany_rejectsEmptyBatch() public {
        vm.expectRevert(MomentPool.EmptyBatch.selector);
        pool.buyMany(new uint64[](0));
    }

    function test_buy_closedBeforeStart() public {
        MomentPool.Config memory c = _config();
        c.startTime = T0 + 1 days;
        MomentPool later = new MomentPool(c);
        vm.deal(alice, PRICE);
        vm.prank(alice);
        vm.expectRevert(MomentPool.SalesClosed.selector);
        later.buy{value: PRICE}(slotAt(CROSSING));
    }

    function test_salesCloseOnceCrossingIsProven() public {
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        assertFalse(pool.salesOpen());
        uint256 p = pool.price();
        vm.deal(alice, p * 2);
        vm.startPrank(alice);
        vm.expectRevert(MomentPool.SalesClosed.selector);
        pool.buy{value: p}(slotAt(CROSSING + 30 days));
        vm.expectRevert(MomentPool.SalesClosed.selector);
        pool.buyLater{value: p}();
        vm.stopPrank();
    }

    // ------------------------------------------------------------ proving

    function test_prove_emitsAndRecords() public {
        vm.warp(CROSSING + 1 hours);
        bytes memory h = _header(200_000_000, CROSSING);
        vm.expectEmit(true, false, false, true, address(pool));
        emit MomentPool.CrossingProven(nextBlock - 1, CROSSING, 200_000_000, address(this));
        pool.proveCrossing(h);
        assertEq(pool.crossingTime(), CROSSING);
        assertEq(pool.finalizeAt(), CROSSING + 1 hours + 24 hours);
    }

    function test_prove_rejectsBelowThreshold() public {
        bytes memory h = _header(199_999_999, CROSSING);
        vm.expectRevert(MomentPool.BelowThreshold.selector);
        pool.proveCrossing(h);
    }

    function test_prove_rejectsForgedHeader() public {
        bytes memory real = HeaderBuilder.build(777_777, 60_000_000, CROSSING, 1, 0);
        bytes memory forged = HeaderBuilder.build(777_777, 200_000_000, CROSSING, 1, 0);
        MockHistory(HeaderLib.HISTORY).set(777_777, keccak256(real));
        vm.expectRevert(HeaderLib.NotCanonical.selector);
        pool.proveCrossing(forged);
    }

    function test_prove_rejectsBlocksBeforeStart() public {
        bytes memory h = _header(200_000_000, T0 - 1);
        vm.expectRevert(MomentPool.BeforeStart.selector);
        pool.proveCrossing(h);
    }

    /// A block at or after the deadline can't move the target (it's the deadline either way), so
    /// it's refused instead of delaying finalization by a day.
    function test_prove_rejectsBlocksAtOrAfterDeadline() public {
        vm.warp(DEADLINE + 2 hours);
        bytes memory h = _header(200_000_000, DEADLINE);
        vm.expectRevert(MomentPool.AfterDeadline.selector);
        pool.proveCrossing(h);
        assertEq(pool.finalizeAt(), 0);
    }

    function test_prove_earliestProofWins() public {
        vm.warp(CROSSING + 6 hours);
        _prove(200_000_000, CROSSING + 5 hours); // someone submits a later block first
        uint64 finalizeBefore = pool.finalizeAt();
        _prove(200_000_000, CROSSING); // the real first crossing replaces it
        assertEq(pool.crossingTime(), CROSSING);
        assertEq(pool.finalizeAt(), finalizeBefore); // the window does not restart
        bytes memory h = _header(200_000_000, CROSSING + 12);
        vm.expectRevert(MomentPool.NotEarlier.selector);
        pool.proveCrossing(h);
    }

    // ------------------------------------------------------------ finalizing

    function test_finalize_waitsForTheDelay() public {
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        vm.expectRevert(MomentPool.NotFinalizable.selector);
        pool.finalize();
        vm.warp(block.timestamp + 24 hours);
        pool.finalize();
        assertEq(pool.target(), CROSSING);
        bytes memory h = _header(200_000_000, CROSSING - 1 hours);
        vm.expectRevert(MomentPool.AlreadyFinalized.selector);
        pool.proveCrossing(h);
    }

    /// A crossing just before the deadline that nobody proved within 24h can still be proven while
    /// its block is in the history window (~27h); finalizing without a proof waits that out, so the
    /// two never race.
    function test_noProof_finalizationWaitsOutTheProofWindow() public {
        uint256 slot = _buy(alice, DEADLINE - 2 hours);
        uint256 later = _buyLater(bob);
        vm.warp(DEADLINE + 25 hours);
        vm.expectRevert(MomentPool.NotFinalizable.selector);
        pool.finalize(); // 24h after the deadline is no longer enough
        _prove(200_000_000, uint64(DEADLINE - 2 hours)); // the late proof still lands
        vm.warp(pool.finalizeAt());
        pool.finalize();
        assertTrue(pool.isWinner(slot));
        assertFalse(pool.isWinner(later));
        assertEq(pool.NO_PROOF_DELAY(), 30 hours);
    }

    /// From deadline + NO_PROOF_DELAY the pool can finalize without a proof, so a first proof is
    /// refused from then on, however stretched the history window is (empty slots). An earlier block
    /// can still replace an existing proof: that pool finalizes at finalizeAt instead.
    function test_noProof_firstProofsCloseWhenFinalizingWithoutOneOpens() public {
        _buy(alice, DEADLINE - 2 hours);
        vm.warp(DEADLINE + 30 hours);
        bytes memory h = _header(200_000_000, uint64(DEADLINE - 2 hours));
        vm.expectRevert(MomentPool.ProofWindowClosed.selector);
        pool.proveCrossing(h);
        vm.warp(DEADLINE + 30 hours - 1);
        _prove(200_000_000, uint64(DEADLINE - 1 hours)); // a first proof in the last second
        vm.warp(DEADLINE + 31 hours);
        _prove(200_000_000, uint64(DEADLINE - 2 hours)); // an earlier block still replaces it
        assertEq(pool.crossingTime(), DEADLINE - 2 hours);
        vm.expectRevert(MomentPool.NotFinalizable.selector);
        pool.finalize(); // with a proof, it's finalizeAt that counts
        vm.warp(pool.finalizeAt());
        pool.finalize();
        assertEq(pool.target(), DEADLINE - 2 hours);
    }

    function test_noCrossing_laterTicketsShareThePot() public {
        uint256 l1 = _buyLater(alice);
        uint256 l2 = _buyLater(bob);
        uint256 close = _buy(carol, DEADLINE - 1 hours);
        vm.warp(DEADLINE + 30 hours - 1);
        vm.expectRevert(MomentPool.NotFinalizable.selector);
        pool.finalize();
        vm.warp(DEADLINE + 30 hours);
        pool.finalize();
        assertEq(pool.target(), DEADLINE);
        assertTrue(pool.isWinner(l1));
        assertTrue(pool.isWinner(l2));
        assertFalse(pool.isWinner(close));
        assertEq(pool.winnerCount(), 2);
        vm.prank(alice);
        pool.claim(l1);
        vm.prank(bob);
        pool.claim(l2);
        assertEq(alice.balance, 3 * PRICE / 2);
        assertEq(bob.balance, 3 * PRICE / 2);
    }

    function test_crossingAfterDeadline_laterTicketsWin() public {
        uint256 l = _buyLater(alice);
        _buy(bob, DEADLINE - 1 hours);
        vm.warp(DEADLINE + 10 days);
        bytes memory h = _header(200_000_000, DEADLINE + 9 days);
        vm.expectRevert(MomentPool.AfterDeadline.selector);
        pool.proveCrossing(h);
        pool.finalize();
        assertEq(pool.target(), DEADLINE);
        assertEq(pool.distance(l), 0);
        assertTrue(pool.isWinner(l));
        assertEq(pool.winnerCount(), 1);
    }

    /// Review finding: co-winners used to need submitting one by one, so the first one submitted
    /// could take the whole pot. Now finalizing finds them all.
    function test_everyLaterTicketWinsWithoutSubmitting() public {
        uint256 a = _buyLater(alice);
        uint256 b = _buyLater(bob);
        uint256 c = _buyLater(carol);
        vm.warp(DEADLINE + 30 hours);
        pool.finalize();
        assertEq(pool.winnerCount(), 3);
        vm.prank(alice);
        pool.claim(a);
        vm.prank(bob);
        pool.claim(b);
        vm.prank(carol);
        pool.claim(c);
        assertEq(alice.balance, PRICE);
        assertEq(bob.balance, PRICE);
        assertEq(carol.balance, PRICE);
    }

    /// Review finding: anyone could open the 3-day submission window with a far-off ticket and take
    /// the pot if nobody submitted the real winner in time. There is no window any more.
    function test_farTicketCannotRaceTheRealWinner() public {
        uint256 exact = _buy(alice, CROSSING);
        uint256 far = _buy(dave, CROSSING + 100 days);
        vm.deal(carol, 5 ether);
        vm.prank(carol);
        pool.seed{value: 5 ether}();
        _settle(CROSSING);
        vm.prank(dave);
        vm.expectRevert(MomentPool.NotWinner.selector);
        pool.claim(far);
        vm.warp(block.timestamp + 365 days); // however late Alice shows up
        vm.prank(alice);
        pool.claim(exact);
        assertEq(alice.balance, 2 * PRICE + 5 ether);
    }

    // ------------------------------------------------------------ winner + payout

    function test_fullFlow_exactSlotTakesThePot() public {
        uint256 a = _buy(alice, CROSSING); // the exact block
        uint256 b = _buy(bob, CROSSING + 3 hours);
        uint256 c = _buy(carol, CROSSING - 2 hours);
        vm.deal(dave, 0.5 ether);
        vm.prank(dave);
        pool.seed{value: 0.5 ether}();

        vm.prank(alice);
        vm.expectRevert(MomentPool.NotFinalized.selector);
        pool.claim(a);

        _settle(CROSSING);
        assertEq(pool.distance(a), 0);
        assertEq(pool.bestDistance(), 0);
        assertTrue(pool.isWinner(a));
        assertFalse(pool.isWinner(b));
        assertFalse(pool.isWinner(c));
        assertEq(pool.winnerCount(), 1);

        vm.prank(bob);
        vm.expectRevert(MomentPool.NotWinner.selector);
        pool.claim(b);

        uint256 pot = 3 * PRICE + 0.5 ether;
        vm.expectEmit(true, true, false, true, address(pool));
        emit MomentPool.Claimed(a, alice, pot);
        vm.prank(alice);
        pool.claim(a);
        assertEq(alice.balance, pot);
        assertEq(address(pool).balance, 0);

        vm.prank(alice);
        vm.expectRevert(MomentPool.AlreadyClaimed.selector);
        pool.claim(a);
    }

    /// With exclusive slots, the only tie is two slots equally far from the moment, one on each side.
    function test_tiesSplitThePot() public {
        uint256 a = _buy(alice, CROSSING + 1 hours);
        uint256 b = _buy(bob, CROSSING - 1 hours);
        _buy(carol, CROSSING + 9 hours);
        _settle(CROSSING);
        assertEq(pool.winnerCount(), 2);
        assertEq(pool.winningSlotBelow(), b);
        assertEq(pool.winningSlotAbove(), a);
        vm.prank(alice);
        pool.claim(a);
        vm.prank(bob);
        pool.claim(b);
        assertEq(alice.balance, 3 * PRICE / 2);
        assertEq(bob.balance, 3 * PRICE / 2);
    }

    function test_slotsAreTradeable_newOwnerClaims() public {
        uint256 a = _buy(alice, CROSSING);
        vm.prank(alice);
        pool.transferFrom(alice, bob, a);
        _settle(CROSSING);
        vm.prank(alice);
        vm.expectRevert(MomentPool.NotOwner.selector);
        pool.claim(a);
        vm.prank(bob);
        pool.claim(a);
        assertEq(bob.balance, PRICE);
    }

    function test_claim_reentrancyCannotDoublePay() public {
        ReentrantClaimer attacker = new ReentrantClaimer(pool);
        vm.deal(address(attacker), PRICE);
        uint256 id = attacker.buy(slotAt(CROSSING));
        _buy(alice, CROSSING + 1 days);
        _settle(CROSSING);

        attacker.claim(id);
        assertTrue(attacker.reentryBlocked());
        assertEq(address(attacker).balance, 2 * PRICE); // the pot, paid exactly once
        assertEq(address(pool).balance, 0);
    }

    function test_refundSeed_onlyWhenNoTickets() public {
        vm.deal(dave, 1 ether);
        vm.prank(dave);
        pool.seed{value: 1 ether}();
        vm.warp(DEADLINE + 30 hours);
        pool.finalize();
        vm.expectEmit(true, false, false, true, address(pool));
        emit MomentPool.SeedRefunded(dave, dave, 1 ether);
        vm.prank(dave);
        pool.refundSeed(payable(dave));
        assertEq(dave.balance, 1 ether);
        vm.prank(dave);
        vm.expectRevert(MomentPool.NothingToRefund.selector);
        pool.refundSeed(payable(dave));
    }

    function test_refundSeed_notWhenTicketsSold() public {
        vm.deal(dave, 1 ether);
        vm.prank(dave);
        pool.seed{value: 1 ether}();
        _buy(alice, CROSSING);
        _settle(CROSSING);
        vm.prank(dave);
        vm.expectRevert(MomentPool.NothingToRefund.selector);
        pool.refundSeed(payable(dave));
    }

    /// If every ticket sold was bought late, nobody can win: the seeders take their jackpot back
    /// (the late tickets' money stays in the contract). No void needed.
    function test_refundSeed_whenEveryTicketIsLate() public {
        vm.deal(dave, 10 ether);
        vm.prank(dave);
        pool.seed{value: 10 ether}();
        vm.warp(CROSSING + 12);
        uint256 late = _buy(alice, CROSSING + 8 days); // bought in the block after the crossing
        _buyLater(bob);
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        vm.prank(dave);
        vm.expectRevert(MomentPool.NotFinalized.selector);
        pool.refundSeed(payable(dave));
        vm.warp(block.timestamp + 24 hours);
        pool.finalize();
        assertEq(pool.winnerCount(), 0);
        vm.prank(alice);
        vm.expectRevert(MomentPool.NotWinner.selector);
        pool.claim(late);
        uint256 before = address(pool).balance;
        vm.prank(dave);
        pool.refundSeed(payable(dave));
        assertEq(dave.balance, 10 ether);
        assertEq(address(pool).balance, before - 10 ether);
    }

    /// A seeder that can't receive ETH (a contract without a receive function) sends its refund elsewhere.
    function test_refundSeed_toAnotherAddress() public {
        NoReceive sponsor = new NoReceive();
        vm.deal(address(sponsor), 2 ether);
        sponsor.seed(pool, 2 ether);
        vm.warp(DEADLINE + 30 hours);
        pool.finalize();
        vm.expectRevert(); // can't take ETH itself
        sponsor.refund(pool, payable(address(sponsor)));
        vm.prank(dave);
        vm.expectRevert(MomentPool.NothingToRefund.selector);
        pool.refundSeed(payable(dave)); // only your own seed
        sponsor.refund(pool, payable(carol));
        assertEq(carol.balance, 2 ether);
        assertEq(pool.seedOf(address(sponsor)), 0);
    }

    /// Whatever the buy times and slots, exactly the closest tickets end up winning.
    function testFuzz_closestTicketsWin(
        uint32[6] memory offsets,
        uint32[6] memory waits,
        uint64 crossingOffset,
        uint256 order,
        bool later
    ) public {
        uint256[] memory ids = new uint256[](7);
        uint256 n;
        for (uint256 i; i < 6; ++i) {
            vm.warp(block.timestamp + bound(waits[i], 0, 20 days));
            // Coarse offsets (whole hours), so equally distant slots on both sides of the moment happen.
            uint256 g = block.timestamp + 7 days + uint256(offsets[i] % 400) * 1 hours;
            uint64 slot = slotAt(g);
            if (slotTs(slot) >= DEADLINE || pool.isTaken(slot)) continue;
            ids[n++] = _buy(address(uint160(0x1000 + i)), g);
        }
        if (later && block.timestamp + 7 days <= DEADLINE) ids[n++] = _buyLater(address(0x2000));
        vm.assume(n > 0);
        uint64 crossing = slotTs(slotAt(block.timestamp + bound(crossingOffset, 1 hours, 300 days)));
        if (crossing < DEADLINE) {
            _settle(crossing);
        } else {
            // No 200M block before the deadline: the target is the deadline itself.
            vm.warp(DEADLINE + 30 hours);
            pool.finalize();
        }
        order; // (kept for the fuzz signature; nothing is submitted any more)

        uint256 best = type(uint256).max;
        for (uint256 k; k < n; ++k) {
            if (pool.distance(ids[k]) < best) best = pool.distance(ids[k]);
        }
        uint256 winners;
        for (uint256 k; k < n; ++k) {
            bool shouldWin = pool.distance(ids[k]) == best;
            assertEq(pool.isWinner(ids[k]), shouldWin);
            if (shouldWin) ++winners;
        }
        assertEq(pool.winnerCount(), winners);
    }

    /// The on-chain search against brute force, with slots scattered over the whole season (so the
    /// summary bits get walked across many 256-slot words and 65,536-slot groups).
    function testFuzz_winnerSearchMatchesBruteForce(uint32[10] memory offsets, uint32 crossingSeed, bool later) public {
        uint64 first = slotAt(T0 + 7 days);
        uint64 last = slotAt(DEADLINE) - 1;
        uint256[] memory ids = new uint256[](11);
        uint256 n;
        for (uint256 i; i < 10; ++i) {
            uint64 slot = first + uint64(offsets[i] % (last - first + 1));
            if (pool.isTaken(slot)) continue;
            uint256 p = pool.price();
            vm.deal(address(this), p);
            ids[n++] = pool.buy{value: p}(slot);
        }
        if (later) ids[n++] = _buyLater(alice);
        uint64 crossing = slotTs(slotAt(T0 + 1 hours + uint256(crossingSeed) % (DEADLINE - T0 - 2 hours)));
        _settle(crossing);

        uint256 best = type(uint256).max;
        for (uint256 k; k < n; ++k) {
            if (pool.distance(ids[k]) < best) best = pool.distance(ids[k]);
        }
        uint256 winners;
        for (uint256 k; k < n; ++k) {
            bool shouldWin = pool.distance(ids[k]) == best;
            assertEq(pool.isWinner(ids[k]), shouldWin);
            if (shouldWin) ++winners;
        }
        assertEq(pool.winnerCount(), winners);
        assertEq(pool.bestDistance(), best);
    }

    /// Slots on both sides of 256-slot word and 65,536-slot group boundaries.
    function test_winnerSearch_acrossWordAndGroupBoundaries() public {
        uint64 group = ((slotAt(T0 + 8 days) >> 16) + 1) << 16; // a group boundary inside the season
        uint256 lo = _buySlotRaw(group - 1); // last slot of the previous group (and word)
        uint256 hi = _buySlotRaw(group + 65_536 * 2 + 256); // two groups later, past a word boundary
        // Target just after `lo`: `lo` wins from below, and the search above must skip two empty groups.
        _settle(slotTs(group + 5));
        assertTrue(pool.isWinner(lo));
        assertFalse(pool.isWinner(hi));
        assertEq(pool.distance(lo), 6 * SLOT);
    }

    function test_winnerSearch_onlyAboveTheTarget() public {
        uint256 a = _buySlotRaw(slotAt(CROSSING + 30 days));
        uint256 b = _buySlotRaw(slotAt(CROSSING + 31 days));
        _settle(CROSSING);
        assertTrue(pool.isWinner(a));
        assertFalse(pool.isWinner(b));
        assertFalse(pool.belowWins());
    }

    /// The search walks summary bits, not slots: tickets months apart cost little to settle.
    function test_finalize_gasIsSmallEvenWhenTicketsAreFarApart() public {
        _buySlotRaw(slotAt(T0 + 7 days + 1 hours));
        _buySlotRaw(slotAt(DEADLINE - 1 days));
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        vm.warp(block.timestamp + 24 hours);
        uint256 g = gasleft();
        pool.finalize();
        assertLt(g - gasleft(), 250_000);
    }

    function test_finalize_withNoTickets_hasNoWinners() public {
        vm.warp(DEADLINE + 30 hours);
        pool.finalize();
        assertEq(pool.winnerCount(), 0);
        assertEq(pool.bestDistance(), type(uint256).max);
    }

    // ------------------------------------------------------------ small things

    function test_salesOpen_closesWhenNothingFitsBeforeTheDeadline() public {
        vm.warp(DEADLINE - 7 days);
        assertTrue(pool.salesOpen());
        vm.warp(DEADLINE - 7 days + 1);
        assertFalse(pool.salesOpen());
    }

    function test_erc721_refusesEther() public {
        uint256 a = _buy(alice, CROSSING);
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        vm.expectRevert(MomentPool.NoEther.selector);
        pool.approve{value: 1}(bob, a);
        vm.expectRevert(MomentPool.NoEther.selector);
        pool.transferFrom{value: 1}(alice, bob, a);
        vm.expectRevert(MomentPool.NoEther.selector);
        pool.safeTransferFrom{value: 1}(alice, bob, a);
        vm.expectRevert(MomentPool.NoEther.selector);
        pool.safeTransferFrom{value: 1}(alice, bob, a, "");
        // Without ETH they work as usual.
        pool.approve(bob, a);
        pool.safeTransferFrom(alice, bob, a, "");
        vm.stopPrank();
        assertEq(pool.ownerOf(a), bob);
    }

    /// After finalization only unclaimed winners can move, on any marketplace.
    function test_transfers_afterFinalizationOnlyUnclaimedWinnersMove() public {
        uint256 win = _buy(alice, CROSSING);
        uint256 lose = _buy(bob, CROSSING + 20 days);
        vm.prank(bob);
        pool.transferFrom(bob, carol, lose); // anything moves before finalization
        _settle(CROSSING);

        vm.prank(carol);
        vm.expectRevert(MomentPool.NotTransferable.selector);
        pool.transferFrom(carol, bob, lose);
        vm.prank(carol);
        vm.expectRevert(MomentPool.NotTransferable.selector);
        pool.safeTransferFrom(carol, bob, lose);

        vm.prank(alice);
        pool.safeTransferFrom(alice, dave, win, ""); // an unclaimed winner still moves
        vm.prank(dave);
        pool.claim(win);
        vm.prank(dave);
        vm.expectRevert(MomentPool.NotTransferable.selector);
        pool.transferFrom(dave, alice, win); // spent
    }

    // ------------------------------------------------------------ late tickets (second review)

    /// Review finding: in a thin market, a ticket bought in the crossing block (or any block before
    /// the proof) lands 7 days after the moment and can win. Now anyone voids it before finalizing.
    function test_lateTicket_boughtAfterTheCrossing_isVoidedAndCantWin() public {
        uint256 a = _buy(alice, CROSSING - 8 days);
        _buy(bob, CROSSING + 30 days);
        vm.deal(carol, 50 ether);
        vm.prank(carol);
        pool.seed{value: 50 ether}();
        vm.warp(CROSSING); // the crossing block: the builder knows, and buys the slot 7 days on
        uint256 snipe = _buy(dave, CROSSING + 7 days);
        assertEq(pool.boughtAt(snipe), CROSSING);
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);

        uint256[] memory ids = new uint256[](1);
        ids[0] = snipe;
        vm.expectEmit(true, false, false, false, address(pool));
        emit MomentPool.Voided(snipe);
        pool.voidLate(ids);
        pool.voidLate(ids); // already voided: skipped, no revert
        vm.warp(block.timestamp + 24 hours);
        pool.finalize();
        assertFalse(pool.isWinner(snipe));
        assertTrue(pool.isWinner(a)); // 8 days off, but the closest guess made before the moment
        uint256 pot = address(pool).balance; // includes what the sniper paid
        assertGt(pot, 50 ether + 2 * PRICE);
        vm.prank(alice);
        pool.claim(a);
        assertEq(alice.balance, pot);
    }

    function test_voidLate_rules() public {
        uint256 early = _buy(alice, CROSSING + 5 days);
        uint256[] memory ids = new uint256[](1);
        ids[0] = early;
        vm.expectRevert(MomentPool.NoCrossing.selector);
        pool.voidLate(ids); // nothing proven yet
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        vm.expectRevert(MomentPool.NotLate.selector);
        pool.voidLate(ids); // bought before the moment
        ids[0] = 12345;
        vm.expectRevert(MomentPool.NoSuchTicket.selector);
        pool.voidLate(ids);
        vm.warp(block.timestamp + 24 hours);
        pool.finalize();
        vm.expectRevert(MomentPool.AlreadyFinalized.selector);
        pool.voidLate(ids);
    }

    /// A sniper buys right after the real crossing, then proves a later block so their ticket isn't
    /// late yet. Once the real crossing is proven, even in the window's last second and with
    /// finalize() in the same block, the sniper's slot can't win: finalize() skips late slots itself.
    function test_finalize_skipsLateSlotsNobodyVoided() public {
        uint256 honest = _buy(alice, CROSSING - 9 days);
        vm.warp(CROSSING + 12);
        uint256 sniped = _buy(bob, CROSSING + 7 days + 12); // 7 days from the moment: closer than alice
        uint256 sniped2 = _buy(bob, CROSSING + 7 days + 24);
        vm.warp(CROSSING + 2 hours);
        _prove(200_000_000, CROSSING + 1 hours);
        assertFalse(pool.isLate(sniped)); // bought before the proven block
        vm.warp(pool.finalizeAt());
        _prove(200_000_000, CROSSING); // the real crossing, at the last moment
        assertTrue(pool.isLate(sniped));
        pool.finalize(); // same block, nobody voided anything
        assertTrue(pool.isWinner(honest));
        assertFalse(pool.isWinner(sniped));
        assertFalse(pool.isWinner(sniped2));
        assertEq(pool.winnerCount(), 1);
        assertEq(pool.winningSlotBelow(), honest);
        assertFalse(pool.aboveWins());
    }

    /// Late slots are skipped until the first slot bought in time, however far above the target.
    function test_finalize_skipsLateSlotsUpToAnHonestOneAbove() public {
        uint256 far = _buy(alice, CROSSING + 30 days);
        vm.warp(CROSSING + 12);
        _buy(bob, CROSSING + 7 days + 12);
        _buy(bob, CROSSING + 7 days + 12 + 256 * 12); // the next 256-slot word
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        vm.warp(block.timestamp + 24 hours);
        pool.finalize();
        assertTrue(pool.isWinner(far));
        assertEq(pool.winnerCount(), 1);
    }

    /// A refund to the zero address would burn the seed: refused.
    function test_refundSeed_rejectsZeroRecipient() public {
        vm.deal(dave, 1 ether);
        vm.prank(dave);
        pool.seed{value: 1 ether}();
        vm.warp(DEADLINE + 30 hours);
        pool.finalize();
        vm.prank(dave);
        vm.expectRevert(MomentPool.NoRecipient.selector);
        pool.refundSeed(payable(address(0)));
        assertEq(pool.seedOf(dave), 1 ether);
    }

    /// Late slots a week or more above the moment can't beat an honest guess an hour below it, so
    /// finalize() stops at the first one instead of walking the whole pile.
    function test_finalize_stopsAtALatePileWhenSomethingIsCloser() public {
        uint256 honest = _buy(alice, CROSSING - 1 hours);
        vm.warp(CROSSING + 12);
        uint64[] memory pile = new uint64[](200);
        for (uint256 i; i < pile.length; ++i) {
            pile[i] = slotAt(CROSSING + 8 days + i * 300 * 12); // one per 256-slot word: the costliest walk
        }
        uint256 p = pool.price() * pile.length;
        vm.deal(bob, p);
        vm.prank(bob);
        pool.buyMany{value: p}(pile);
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        vm.warp(block.timestamp + 24 hours);
        vm.cool(address(pool)); // measure with cold storage, as on chain
        uint256 before = gasleft();
        pool.finalize();
        uint256 used = before - gasleft();
        assertLt(used, 300_000, "walked the pile");
        assertTrue(pool.isWinner(honest));
        assertEq(pool.winnerCount(), 1);
    }

    /// An in-time slot past a late pile, exactly as far above as the honest slot is below, still
    /// ties: the walk only stops at a late slot that's at least as far as the best below.
    function test_finalize_tieBeyondALatePile() public {
        uint256 below = _buy(alice, CROSSING - 10 days);
        uint256 above = _buy(carol, CROSSING + 10 days);
        vm.warp(CROSSING + 12);
        uint256 late1 = _buy(bob, CROSSING + 7 days + 12);
        uint256 late2 = _buy(bob, CROSSING + 9 days);
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        vm.warp(block.timestamp + 24 hours);
        pool.finalize();
        assertTrue(pool.isWinner(below));
        assertTrue(pool.isWinner(above));
        assertFalse(pool.isWinner(late1));
        assertFalse(pool.isWinner(late2));
        assertEq(pool.winnerCount(), 2);
        assertEq(pool.bestDistance(), 10 days);
    }

    /// The stop boundary, pinned: a late slot one slot short of the distance below doesn't stop the
    /// walk, so an in-time slot exactly that far above still ties...
    function test_finalize_walkPastALateSlotJustShortOfTheBound() public {
        uint256 below = _buy(alice, CROSSING - 10 days);
        uint256 above = _buy(carol, CROSSING + 10 days);
        vm.warp(CROSSING + 12);
        uint256 late = _buy(bob, CROSSING + 10 days - 12);
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        vm.warp(block.timestamp + 24 hours);
        pool.finalize();
        assertTrue(pool.isWinner(below));
        assertTrue(pool.isWinner(above));
        assertFalse(pool.isWinner(late));
        assertEq(pool.winnerCount(), 2);
    }

    /// ...and a late slot exactly that far stops it: the in-time slot one further can't win.
    function test_finalize_stopAtALateSlotOnTheBound() public {
        uint256 below = _buy(alice, CROSSING - 10 days);
        uint256 beyond = _buy(carol, CROSSING + 10 days + 12);
        vm.warp(CROSSING + 12);
        uint256 late = _buy(bob, CROSSING + 10 days);
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        vm.warp(block.timestamp + 24 hours);
        pool.finalize();
        assertTrue(pool.isWinner(below));
        assertFalse(pool.isWinner(beyond));
        assertFalse(pool.isWinner(late));
        assertEq(pool.winnerCount(), 1);
        assertFalse(pool.aboveWins());
    }

    /// A void only clears the slot's bit in the winner search: no storage slot is created, so voids
    /// stay cheap even where new state is priced high (Glamsterdam). "Not before" ids are skipped.
    function test_voidLate_createsNoNewStorage() public {
        vm.warp(CROSSING + 12);
        uint256[] memory ids = new uint256[](6);
        // Five late slots in separate 256-slot words, and one "not before" ticket.
        for (uint256 i; i < 5; ++i) {
            ids[i] = _buy(bob, CROSSING + 8 days + i * 300 * 12);
        }
        ids[5] = _buyLater(bob);
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        vm.startStateDiffRecording();
        pool.voidLate(ids);
        Vm.AccountAccess[] memory diff = vm.stopAndReturnStateDiff();
        uint256 writes;
        for (uint256 i; i < diff.length; ++i) {
            for (uint256 j; j < diff[i].storageAccesses.length; ++j) {
                Vm.StorageAccess memory a = diff[i].storageAccesses[j];
                if (!a.isWrite || a.reverted) continue;
                ++writes;
                assertTrue(a.previousValue != bytes32(0), "a void created a storage slot");
            }
        }
        assertGt(writes, 0);
        for (uint256 i; i < 5; ++i) {
            assertTrue(pool.voided(ids[i]));
        }
        assertFalse(pool.voided(ids[5])); // "not before" tickets aren't voided, just never counted
        assertTrue(pool.isLate(ids[5]));
    }

    function test_transferable_falseForMissingTickets() public view {
        assertFalse(pool.transferable(12345));
        assertFalse(pool.transferable(pool.LATER_BASE() + 1));
    }

    /// "Not before" tickets bought after the crossing don't get a share either, voided or not.
    function test_finalize_countsOnlyLaterTicketsBoughtInTime() public {
        uint256 l1 = _buyLater(alice);
        uint256 l2 = _buyLater(carol);
        vm.warp(CROSSING); // in the crossing block itself
        uint256 l3 = _buyLater(bob);
        vm.warp(CROSSING + 12);
        uint256 l4 = _buyLater(bob);
        uint256 l5 = _buyLater(dave);
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        uint256[] memory ids = new uint256[](1);
        ids[0] = l4;
        pool.voidLate(ids); // voiding one changes nothing
        vm.warp(block.timestamp + 24 hours);
        pool.finalize();
        assertTrue(pool.isWinner(l1));
        assertTrue(pool.isWinner(l2));
        assertFalse(pool.isWinner(l3));
        assertFalse(pool.isWinner(l4));
        assertFalse(pool.isWinner(l5));
        assertEq(pool.laterCounted(), 2);
        assertEq(pool.winnerCount(), 2);
        uint256 pot = address(pool).balance;
        vm.prank(alice);
        pool.claim(l1);
        assertEq(alice.balance, pot / 2);
        vm.prank(bob);
        vm.expectRevert(MomentPool.NotWinner.selector);
        pool.claim(l3);
    }

    /// From the first proof until finalization nothing moves; a stale offer can't buy a ticket that
    /// just lost. After the deadline without a proof, the same.
    function test_transfers_frozenFromTheProofUntilFinalization() public {
        uint256 a = _buy(alice, CROSSING);
        uint256 b = _buy(bob, CROSSING + 30 days);
        assertTrue(pool.transferable(b));
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        assertFalse(pool.transferable(a));
        vm.prank(bob);
        vm.expectRevert(MomentPool.NotTransferable.selector);
        pool.transferFrom(bob, carol, b);
        vm.prank(alice);
        vm.expectRevert(MomentPool.NotTransferable.selector);
        pool.safeTransferFrom(alice, carol, a); // even the soon-to-be winner waits
        vm.warp(block.timestamp + 24 hours);
        pool.finalize();
        vm.prank(alice);
        pool.transferFrom(alice, carol, a); // an unclaimed winner moves again
        assertEq(pool.ownerOf(a), carol);
    }

    function test_transfers_frozenAfterTheDeadlineWithoutAProof() public {
        uint256 l = _buyLater(alice);
        vm.warp(DEADLINE);
        vm.prank(alice);
        vm.expectRevert(MomentPool.NotTransferable.selector);
        pool.transferFrom(alice, bob, l);
        vm.warp(DEADLINE + 30 hours);
        pool.finalize();
        vm.prank(alice);
        pool.transferFrom(alice, bob, l);
    }

    function test_constructor_newBounds() public {
        MomentPool.Config memory c = _config();
        c.minHorizon = 23 hours;
        vm.expectRevert(MomentPool.BadConfig.selector);
        new MomentPool(c);

        c = _config();
        c.deadline = GENESIS + ((DEADLINE - GENESIS) / SLOT) * SLOT; // exactly on a slot time
        vm.expectRevert(MomentPool.BadConfig.selector);
        new MomentPool(c);

        // The winner search reads one summary word per 65,536-slot group: at most 512 groups.
        c = _config();
        uint256 firstGroup = ((c.startTime - GENESIS) / SLOT) >> 16;
        c.deadline = uint64(GENESIS + (((firstGroup + 512) << 16) - 1) * SLOT + 1); // last slot ends group 512
        new MomentPool(c);
        c.deadline += SLOT; // one more slot spills into a 513th group
        vm.expectRevert(MomentPool.BadConfig.selector);
        new MomentPool(c);
    }

    function _buySlotRaw(uint64 slot) internal returns (uint256) {
        uint256 p = pool.price();
        vm.deal(address(this), p);
        return pool.buy{value: p}(slot);
    }

    function _json(uint256 id) internal view returns (string memory) {
        string memory uri = pool.tokenURI(id);
        return string(Base64.decode(LibString.slice(uri, 29)));
    }

    // ------------------------------------------------------------ metadata

    function test_tokenURI_isOnchainJson() public {
        uint256 a = _buy(alice, CROSSING);
        uint256 l = _buyLater(bob);
        assertTrue(LibString.startsWith(pool.tokenURI(a), "data:application/json;base64,"));
        assertTrue(LibString.startsWith(pool.tokenURI(l), "data:application/json;base64,"));
        vm.expectRevert();
        pool.tokenURI(999);
    }

    /// Review finding: a claimed winner looked like an unclaimed one, so it could be sold after
    /// its share was paid. The status is in the metadata now.
    /// After finalization a winner moves only by its owner's own hand: approvals and operators
    /// (and so marketplace orders) made before the result can't move it.
    function test_afterFinalization_onlyTheOwnerMovesAWinner() public {
        uint256 a = _buy(alice, CROSSING);
        vm.startPrank(alice);
        pool.approve(bob, a);
        pool.setApprovalForAll(carol, true);
        vm.stopPrank();
        _settle(CROSSING);
        assertTrue(pool.transferable(a));
        vm.prank(bob);
        vm.expectRevert(MomentPool.NotTransferable.selector);
        pool.transferFrom(alice, bob, a);
        vm.prank(carol);
        vm.expectRevert(MomentPool.NotTransferable.selector);
        pool.safeTransferFrom(alice, carol, a);
        vm.prank(alice);
        pool.transferFrom(alice, dave, a);
        uint256 pot = address(pool).balance;
        vm.prank(dave);
        pool.claim(a);
        assertEq(dave.balance, pot);
    }

    /// A block whose own gas limit qualifies proves itself, with no header (forge's default block
    /// gas limit is 2^30 - 1, above 200M).
    function test_proveCrossingNow_recordsTheCurrentBlock() public {
        uint256 early = _buy(alice, CROSSING + 5 days);
        vm.warp(CROSSING);
        vm.roll(900_000);
        uint256 same = _buy(bob, CROSSING + 8 days); // earlier in the same block
        assertGe(block.gaslimit, 200_000_000);
        vm.expectEmit(true, false, false, true, address(pool));
        emit MomentPool.CrossingProven(900_000, CROSSING, block.gaslimit, address(this));
        pool.proveCrossingNow();
        assertEq(pool.crossingTime(), CROSSING);
        assertEq(pool.crossingBlock(), 900_000);
        assertEq(pool.finalizeAt(), CROSSING + pool.FINALIZATION_DELAY());
        assertFalse(pool.salesOpen());
        assertTrue(pool.isLate(same));
        assertFalse(pool.isLate(early));
        vm.expectRevert(MomentPool.NotEarlier.selector);
        pool.proveCrossingNow(); // the current block is never earlier than a proven one
        _prove(200_000_000, CROSSING - 12); // but an earlier header still replaces it
        assertEq(pool.crossingTime(), CROSSING - 12);
    }

    function test_proveCrossingNow_needsAQualifyingBlock() public {
        MomentPool.Config memory c = _config();
        c.threshold = 2_000_000_000; // above forge's block gas limit
        MomentPool p = new MomentPool(c);
        vm.warp(CROSSING);
        vm.expectRevert(MomentPool.BelowThreshold.selector);
        p.proveCrossingNow();
        vm.warp(DEADLINE);
        vm.expectRevert(MomentPool.AfterDeadline.selector);
        pool.proveCrossingNow();
    }

    function test_tokenURI_showsPurchaseTimeAndVoid() public {
        vm.warp(CROSSING + 12);
        uint256 late = _buy(alice, CROSSING + 8 days);
        assertTrue(
            LibString.contains(
                _json(late),
                string.concat('"bought","display_type":"date","value":', LibString.toString(CROSSING + 12), "}")
            )
        );
        assertTrue(LibString.contains(_json(late), '"status","value":"in play"'));
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        assertTrue(LibString.contains(_json(late), '"status","value":"void: bought after the moment"')); // before finalizing too
    }

    function test_tokenURI_showsWinnerAndClaimedStatus() public {
        uint256 a = _buy(alice, CROSSING);
        uint256 b = _buy(bob, CROSSING + 5 days);
        assertTrue(LibString.contains(_json(a), '"status","value":"in play"'));
        _settle(CROSSING);
        assertTrue(LibString.contains(_json(a), '"status","value":"winner, unclaimed"'));
        assertTrue(LibString.contains(_json(b), '"status","value":"not a winner"'));
        vm.prank(alice);
        pool.claim(a);
        assertTrue(LibString.contains(_json(a), '"status","value":"winner, claimed"'));
    }
}

/// Holds a winning ticket and tries to re-enter `claim` while being paid.
contract ReentrantClaimer {
    MomentPool immutable pool;
    uint256 id;
    bool public reentryBlocked;

    constructor(MomentPool p) {
        pool = p;
    }

    function buy(uint64 slot) external returns (uint256) {
        return id = pool.buy{value: pool.price()}(slot);
    }

    function claim(uint256 tokenId) external {
        pool.claim(tokenId);
    }

    receive() external payable {
        try pool.claim(id) {}
        catch {
            reentryBlocked = true;
        }
    }
}

/// End to end on real mainnet data: a pool on "gasLimit >= 60M" (already true today), settled with
/// a real header through the live EIP-2935 contract. Set MAINNET_RPC_URL to enable.
contract MomentPoolForkTest is Test {
    uint256 constant FIXTURE = 26_520_819;
    uint64 constant FIXTURE_TS = 1_795_954_187;

    function test_fork_settlesOnRealHeader() public {
        string memory url = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(url).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(url, FIXTURE + 400); // > 256 blocks later, so only EIP-2935 knows the hash

        MomentPool pool = new MomentPool(
            MomentPool.Config({
                name: "wen 60M?",
                symbol: "WEN60M",
                threshold: 60_000_000,
                startTime: FIXTURE_TS - 1 days,
                deadline: FIXTURE_TS + 365 days + 1, // off the slot grid, as the constructor requires
                minHorizon: 7 days,
                doublingPeriod: 7 days,
                basePrice: 0.0005 ether,
                capTime: FIXTURE_TS + 60 days,
                genesisTime: 1_606_824_023,
                slotSeconds: 12
            })
        );
        // Not makeAddr("alice"): its private key is public, and on mainnet it has an EIP-7702 sweeper delegation.
        address alice = address(uint160(uint256(keccak256("moment-pool fork test player"))));
        assertEq(alice.code.length, 0);
        // The fork is 400 blocks after the real header, so buy at a time before it: a ticket bought
        // after the crossing block is late and can't win.
        uint256 forkTime = block.timestamp;
        vm.warp(FIXTURE_TS - 1 hours);
        uint256 p = pool.price();
        vm.deal(alice, p);
        vm.prank(alice);
        uint64 slot = uint64((block.timestamp + 7 days - 1_606_824_023) / 12 + 1);
        uint256 id = pool.buy{value: p}(slot);
        vm.warp(forkTime);

        pool.proveCrossing(vm.parseBytes(vm.readFile("test/fixtures/header_26520819.hex")));
        assertEq(pool.crossingBlock(), FIXTURE);
        assertEq(pool.crossingTime(), FIXTURE_TS);

        vm.warp(block.timestamp + 24 hours);
        pool.finalize();
        assertTrue(pool.isWinner(id));
        // The pot is the ticket plus any ETH already at this address. The default forge deploy
        // address holds stray ETH on mainnet, and the winner gets all of it.
        uint256 pot = address(pool).balance;
        assertGe(pot, p);
        vm.prank(alice);
        pool.claim(id);
        assertEq(alice.balance, pot);
    }

    /// On a real mainnet block, `proveCrossingNow` reads the block's own gas limit (60M here).
    function test_fork_proveCrossingNow() public {
        string memory url = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(url).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(url, FIXTURE + 400);
        assertEq(block.gaslimit, 60_000_000);
        MomentPool.Config memory c = MomentPool.Config({
            name: "wen 60M?",
            symbol: "WEN60M",
            threshold: 60_000_001,
            startTime: FIXTURE_TS - 1 days,
            deadline: FIXTURE_TS + 365 days + 1,
            minHorizon: 7 days,
            doublingPeriod: 7 days,
            basePrice: 0.0005 ether,
            capTime: FIXTURE_TS + 60 days,
            genesisTime: 1_606_824_023,
            slotSeconds: 12
        });
        MomentPool above = new MomentPool(c);
        vm.expectRevert(MomentPool.BelowThreshold.selector);
        above.proveCrossingNow();
        c.threshold = 60_000_000;
        MomentPool at = new MomentPool(c);
        at.proveCrossingNow();
        assertEq(at.crossingBlock(), FIXTURE + 400);
        assertEq(at.crossingTime(), block.timestamp);
    }
}

/// A sponsor contract with no way to receive ETH.
contract NoReceive {
    function seed(MomentPool pool, uint256 amount) external {
        pool.seed{value: amount}();
    }

    function refund(MomentPool pool, address payable to) external {
        pool.refundSeed(to);
    }
}
