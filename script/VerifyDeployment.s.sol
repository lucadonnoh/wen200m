// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {LibString} from "solady/utils/LibString.sol";
import {MomentPool} from "../src/MomentPool.sol";
import {HeaderLib} from "../src/lib/HeaderLib.sol";

/// Post-deploy check of a MomentPool deployed by script/DeployMomentPool.s.sol. Read-only: it never
/// broadcasts, even with --broadcast.
///
///   POOL=0x... forge script script/VerifyDeployment.s.sol --rpc-url $MAINNET_RPC_URL
///
/// Env:
///   POOL           the pool address (required)
///   DEPLOY_BLOCK   optional: the block the deploy was mined in. Checks the pool had no code the block
///                  before, and that startTime is within an hour before that block's timestamp
///                  (needs an RPC that serves state at DEPLOY_BLOCK - 1, i.e. recent or archive).
///   EXPECT_FRESH   default true: also check the untouched initial state (nothing sold, no balance,
///                  no crossing, sales open, price within 1% of the base price). Set false to re-check
///                  the code and parameters of a pool already in use.
///   THRESHOLD, GENESIS   off mainnet only, as in the deploy script (rehearsals on Sepolia, anvil).
///
/// It checks, and fails (non-zero exit) on any mismatch:
///   1. the runtime bytecode equals a fresh build of this checkout's MomentPool with the same
///      constructor config, byte for byte, metadata hash included (so immutables, compiler settings,
///      sources and Solady version all match), and differs from the bare artifact only where the
///      artifact holds zero placeholders for immutables;
///   2. every parameter against the launch config, the derived maxPrice exactly, the slot math, the
///      deadline off the slot grid, the constants, name and symbol;
///   3. the initial state (EXPECT_FRESH);
///   4. the environment the pool relies on: the EIP-2935 history contract's code, and the chain's
///      gas limit still well below the threshold.
contract VerifyDeployment is Script {
    // The launch config, as in script/DeployMomentPool.s.sol.
    uint256 constant THRESHOLD = 200_000_000;
    uint64 constant MAINNET_GENESIS = 1_606_824_023;
    uint64 constant DEADLINE = 1_819_670_400; // 2027-08-31 00:00 UTC
    uint64 constant CAP_TIME = 1_801_267_200; // 2027-01-30 00:00 UTC
    uint64 constant MIN_HORIZON = 7 days;
    uint64 constant DOUBLING = 7 days;
    uint256 constant BASE_PRICE = 0.0005 ether;
    uint64 constant SLOT_SECONDS = 12;
    string constant NAME = "wen 200M?";
    string constant SYMBOL = "WEN200M";
    uint256 constant LN2_WAD = 693_147_180_559_945_309; // as in MomentPool

    // EIP-2935 history contract runtime code (identical on mainnet and Sepolia, checked Nov 2026).
    bytes constant HISTORY_CODE =
        hex"3373fffffffffffffffffffffffffffffffffffffffe14604657602036036042575f35600143038111604257611fff81430311604257611fff9006545f5260205ff35b5f5ffd5b5f35611fff60014303065500";

    uint256 failures;
    uint256 passes;

    // What run() works out once, shared by the sections (storage, to keep each function's stack small).
    MomentPool pool;
    bool fresh;
    bool isMainnet;
    uint256 deployBlock;
    uint256 expThreshold;
    uint64 expGenesis;
    uint64 expDeadline;
    uint64 start;
    uint64 firstSlot;
    uint256 expMax;

    function run() external {
        pool = MomentPool(payable(vm.envAddress("POOL")));
        fresh = vm.envOr("EXPECT_FRESH", true);
        deployBlock = vm.envOr("DEPLOY_BLOCK", uint256(0));
        isMainnet = block.chainid == 1;
        console.log("Verifying MomentPool at", address(pool));
        console.log("  chain id", block.chainid, "block", block.number);
        if (address(pool).code.length == 0) {
            console.log("  FAIL no code at POOL");
            revert("VerifyDeployment: no code at POOL");
        }

        // The expected config, as the deploy script computes it.
        expThreshold = isMainnet ? THRESHOLD : vm.envOr("THRESHOLD", THRESHOLD);
        expGenesis = isMainnet ? MAINNET_GENESIS : uint64(vm.envOr("GENESIS", uint256(MAINNET_GENESIS)));
        expDeadline = DEADLINE;
        if ((expDeadline - expGenesis) % SLOT_SECONDS == 0) expDeadline += 1; // the deploy script's nudge

        _bytecode();
        _parameters();
        _price();
        _slots();
        if (fresh) {
            _initialState();
        } else {
            _section("3. initial state skipped (EXPECT_FRESH=false)");
        }
        _environment();
        if (deployBlock != 0) _deployBlock(); // last: it moves the fork to older blocks

        console.log("");
        if (failures != 0) {
            console.log("VERIFICATION FAILED:", failures, "check(s) failed; passed:", passes);
            revert(string.concat("VerifyDeployment: ", LibString.toString(failures), " check(s) failed"));
        }
        console.log("ALL CHECKS PASSED:", passes);
    }

    // ------------------------------------------------------------------ 1. bytecode

    function _bytecode() internal {
        _section("1. bytecode");
        bytes memory onchain = address(pool).code;
        // A fresh build with the pool's own constructor arguments, deployed only inside this
        // simulation (nothing is broadcast). Equal code means equal immutables, sources and settings.
        MomentPool ref = new MomentPool(_configFromGetters());
        bytes memory rebuilt = address(ref).code;
        console.log("  runtime code size", onchain.length);
        console.log("  runtime codehash", vm.toString(keccak256(onchain)));
        bool same = keccak256(onchain) == keccak256(rebuilt);
        if (!same && onchain.length == rebuilt.length) {
            uint256 m = _metadataLength(rebuilt);
            if (keccak256(_slice(onchain, onchain.length - m)) == keccak256(_slice(rebuilt, rebuilt.length - m))) {
                console.log("  note: only the CBOR metadata differs: different sources or compiler settings");
            }
        }
        _check(same, "runtime code == fresh build of this checkout with the pool's own config (immutables included)");

        // Cross-check against the compiled artifact itself: every byte that differs must sit where the
        // artifact holds a zero placeholder for an immutable.
        bytes memory artifact = vm.getDeployedCode("MomentPool.sol:MomentPool");
        _eq(onchain.length, artifact.length, "runtime code size == artifact deployedBytecode size");
        if (onchain.length == artifact.length) {
            uint256 diff;
            bool onlyPlaceholders = true;
            for (uint256 i; i < artifact.length; ++i) {
                if (onchain[i] != artifact[i]) {
                    ++diff;
                    if (artifact[i] != 0) onlyPlaceholders = false;
                }
            }
            console.log("  bytes filled in for immutables:", diff);
            _check(onlyPlaceholders, "code differs from the artifact only at immutable placeholders");
        }
    }

    // ------------------------------------------------------------------ 2. parameters

    function _parameters() internal {
        _section("2. parameters");
        _eq(pool.threshold(), expThreshold, "threshold");
        _eq(pool.genesisTime(), expGenesis, "genesisTime (beacon genesis)");
        _eq(pool.slotSeconds(), SLOT_SECONDS, "slotSeconds");
        _eq(pool.deadline(), expDeadline, "deadline (2027-08-31 00:00 UTC; +1s off mainnet if on the grid)");
        _eq(pool.minHorizon(), MIN_HORIZON, "minHorizon (7 days)");
        _eq(pool.doublingPeriod(), DOUBLING, "doublingPeriod (7 days)");
        _eq(pool.basePrice(), BASE_PRICE, "basePrice (0.0005 ETH)");
        _eq(pool.capTime(), CAP_TIME, "capTime (2027-01-30 00:00 UTC)");
        _eq(pool.FINALIZATION_DELAY(), 24 hours, "FINALIZATION_DELAY (24h)");
        _eq(pool.NO_PROOF_DELAY(), 30 hours, "NO_PROOF_DELAY (30h)");
        _eq(pool.LATER_BASE(), uint256(1) << 64, "LATER_BASE (2^64)");
        _check(_streq(pool.name(), NAME), string.concat("name == \"", NAME, "\""));
        _check(_streq(pool.symbol(), SYMBOL), string.concat("symbol == \"", SYMBOL, "\""));

        start = pool.startTime();
        console.log("  startTime", _date(start));
        console.log("  deadline ", _date(pool.deadline()));
        _check(start > expGenesis && start < CAP_TIME, "genesis < startTime < capTime");
        _check(start <= block.timestamp, "startTime is not in the future");
        if (isMainnet) _check(start >= 1_793_491_200, "startTime on or after 2026-11-01 (mainnet sanity)");
        if (fresh && deployBlock == 0) {
            _check(block.timestamp - start <= 1 days, "startTime within a day of now (EXPECT_FRESH)");
        }
    }

    function _price() internal {
        // maxPrice is derived in the constructor: recompute it exactly from the expected config.
        expMax = _priceAfter(BASE_PRICE, CAP_TIME - start, DOUBLING);
        _eq(pool.maxPrice(), expMax, "maxPrice == basePrice * 2^((capTime - startTime) / 7d), exact");
        console.log("  maxPrice (gwei)", pool.maxPrice() / 1 gwei);
        _check(pool.maxPrice() > BASE_PRICE && pool.maxPrice() < 1 ether, "basePrice < maxPrice < 1 ETH");
        uint256 expNow = block.timestamp <= start
            ? BASE_PRICE
            : block.timestamp >= CAP_TIME ? expMax : _priceAfter(BASE_PRICE, block.timestamp - start, DOUBLING);
        _eq(pool.price(), expNow, "price() at this block matches the curve");
        console.log("  price now (gwei)", pool.price() / 1 gwei);
    }

    function _slots() internal {
        // Tickets are beacon slots: slot n's time is genesis + 12n.
        _eq(pool.slotTime(0), expGenesis, "slotTime(0) == genesis");
        _eq(pool.slotTime(1_000_000), uint256(expGenesis) + 12_000_000, "slotTime(1e6) == genesis + 12e6");
        uint64 deadline = pool.deadline();
        firstSlot = uint64((start - expGenesis) / SLOT_SECONDS);
        uint64 lastSlot = uint64((deadline - expGenesis + SLOT_SECONDS - 1) / SLOT_SECONDS - 1);
        _check(pool.slotTime(firstSlot) <= start, "first slot is at or before startTime");
        _check(pool.slotTime(lastSlot) < deadline, "last slot of the season is before the deadline");
        _check(pool.slotTime(lastSlot + 1) > deadline, "the slot after it is past the deadline");
        console.log("  slots in season", lastSlot - firstSlot + 1);
        _check((deadline - pool.genesisTime()) % pool.slotSeconds() != 0, "deadline is off the slot grid");
        if (isMainnet) _eq((deadline - MAINNET_GENESIS) % 12, 1, "mainnet deadline is 1s past a slot");
    }

    // ------------------------------------------------------------------ 3. initial state

    function _initialState() internal {
        _section("3. initial state (EXPECT_FRESH)");
        _eq(pool.ticketsSold(), 0, "ticketsSold == 0");
        _eq(pool.laterSold(), 0, "laterSold == 0");
        _eq(address(pool).balance, 0, "ETH balance == 0");
        _eq(pool.crossingTime(), 0, "no crossing (crossingTime)");
        _eq(pool.crossingBlock(), 0, "no crossing (crossingBlock)");
        _eq(pool.finalizeAt(), 0, "finalizeAt unset");
        _check(!pool.finalized(), "not finalized");
        _eq(pool.target(), 0, "target unset");
        _eq(pool.bestDistance(), type(uint256).max, "bestDistance unset");
        _eq(pool.winnerCount(), 0, "winnerCount == 0");
        _eq(pool.payout(), 0, "payout == 0");
        _check(!pool.belowWins() && !pool.aboveWins() && !pool.laterWins(), "no winners");
        _eq(pool.laterCounted(), 0, "laterCounted == 0");
        _eq(uint256(pool.winningSlotBelow()) + pool.winningSlotAbove(), 0, "winning slots unset");
        _check(pool.salesOpen(), "salesOpen()");
        _check(pool.price() <= BASE_PRICE * 101 / 100, "price() within 1% of basePrice");
        uint64 weekOut = firstSlot + 50_400 + 100;
        _check(!pool.isTaken(weekOut), "a slot a week out is not taken");
        _eq(pool.guessOf((uint256(1) << 64) | 1), 0, "no \"not before\" ticket #1");
        try pool.ownerOf(weekOut) returns (address) {
            _check(false, "ownerOf(unsold slot) reverts");
        } catch {
            _check(true, "ownerOf(unsold slot) reverts");
        }
        _check(pool.supportsInterface(0x80ac58cd), "ERC-721 interface");
        _check(pool.supportsInterface(0x5b5e139f), "ERC-721 metadata interface");
    }

    // ------------------------------------------------------------------ 4. environment

    function _environment() internal {
        _section("4. environment");
        bytes memory hist = HeaderLib.HISTORY.code;
        if (block.chainid == 31337 && hist.length == 0) {
            console.log("  warn  no EIP-2935 contract on this local chain (BLOCKHASH proofs only)");
        } else {
            _check(keccak256(hist) == keccak256(HISTORY_CODE), "EIP-2935 history contract has the expected code");
        }
        console.log("  block gas limit", block.gaslimit);
        _check(block.gaslimit < expThreshold * 99 / 100, "block gas limit < 99% of the threshold");
    }

    function _deployBlock() internal {
        _section("5. deploy block");
        vm.rollFork(deployBlock - 1);
        _check(address(pool).code.length == 0, "no code at POOL the block before DEPLOY_BLOCK");
        vm.rollFork(deployBlock);
        _check(address(pool).code.length != 0, "code at POOL in DEPLOY_BLOCK");
        console.log("  deploy block time", _date(block.timestamp));
        _check(
            start <= block.timestamp && block.timestamp - start <= 1 hours,
            "startTime within an hour before the deploy block"
        );
    }

    // ------------------------------------------------------------------ helpers

    function _configFromGetters() internal view returns (MomentPool.Config memory) {
        return MomentPool.Config({
            name: pool.name(),
            symbol: pool.symbol(),
            threshold: pool.threshold(),
            startTime: pool.startTime(),
            deadline: pool.deadline(),
            minHorizon: pool.minHorizon(),
            doublingPeriod: pool.doublingPeriod(),
            basePrice: pool.basePrice(),
            capTime: pool.capTime(),
            genesisTime: pool.genesisTime(),
            slotSeconds: pool.slotSeconds()
        });
    }

    /// Same maths as MomentPool._priceAfter.
    function _priceAfter(uint256 base, uint256 elapsed, uint256 period) internal pure returns (uint256) {
        uint256 x = elapsed * LN2_WAD / period;
        return FixedPointMathLib.mulWad(base, uint256(FixedPointMathLib.expWad(int256(x))));
    }

    /// Length of the CBOR metadata tail, including its 2-byte length suffix.
    function _metadataLength(bytes memory code) internal pure returns (uint256) {
        uint256 n = code.length;
        if (n < 2) return 0;
        uint256 l = (uint256(uint8(code[n - 2])) << 8) | uint8(code[n - 1]);
        return l + 2 <= n ? l + 2 : 0;
    }

    /// The first `len` bytes of `b`.
    function _slice(bytes memory b, uint256 len) internal pure returns (bytes memory out) {
        out = new bytes(len);
        for (uint256 i; i < len; ++i) {
            out[i] = b[i];
        }
    }

    function _streq(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }

    function _date(uint256 ts) internal pure returns (string memory) {
        return string.concat(LibString.toString(ts), " = ", _iso(ts));
    }

    function _iso(uint256 ts) internal pure returns (string memory) {
        // Days since epoch to civil date (Howard Hinnant's algorithm).
        uint256 z = ts / 86400 + 719468;
        uint256 era = z / 146097;
        uint256 doe = z - era * 146097;
        uint256 yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
        uint256 doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        uint256 mp = (5 * doy + 2) / 153;
        uint256 d = doy - (153 * mp + 2) / 5 + 1;
        uint256 m = mp < 10 ? mp + 3 : mp - 9;
        uint256 y = yoe + era * 400 + (m <= 2 ? 1 : 0);
        uint256 s = ts % 86400;
        return string.concat(
            LibString.toString(y),
            "-",
            _pad(m),
            "-",
            _pad(d),
            " ",
            _pad(s / 3600),
            ":",
            _pad((s / 60) % 60),
            ":",
            _pad(s % 60),
            " UTC"
        );
    }

    function _pad(uint256 v) internal pure returns (string memory) {
        return v < 10 ? string.concat("0", LibString.toString(v)) : LibString.toString(v);
    }

    function _section(string memory title) internal pure {
        console.log("");
        console.log(title);
    }

    function _check(bool ok, string memory what) internal {
        if (ok) {
            ++passes;
            console.log("  ok   ", what);
        } else {
            ++failures;
            console.log("  FAIL ", what);
        }
    }

    function _eq(uint256 got, uint256 want, string memory what) internal {
        if (got == want) {
            ++passes;
            console.log("  ok   ", what);
        } else {
            ++failures;
            console.log("  FAIL ", what);
            console.log("         got ", got);
            console.log("         want", want);
        }
    }
}
