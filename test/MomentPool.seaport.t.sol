// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {MomentPool} from "../src/MomentPool.sol";

// The slice of Seaport 1.6 the site uses (ConsiderationStructs / SeaportInterface).
enum ItemType {
    NATIVE,
    ERC20,
    ERC721,
    ERC1155,
    ERC721_WITH_CRITERIA,
    ERC1155_WITH_CRITERIA
}

enum OrderType {
    FULL_OPEN,
    PARTIAL_OPEN,
    FULL_RESTRICTED,
    PARTIAL_RESTRICTED,
    CONTRACT
}

struct OfferItem {
    ItemType itemType;
    address token;
    uint256 identifierOrCriteria;
    uint256 startAmount;
    uint256 endAmount;
}

struct ConsiderationItem {
    ItemType itemType;
    address token;
    uint256 identifierOrCriteria;
    uint256 startAmount;
    uint256 endAmount;
    address payable recipient;
}

struct OrderParameters {
    address offerer;
    address zone;
    OfferItem[] offer;
    ConsiderationItem[] consideration;
    OrderType orderType;
    uint256 startTime;
    uint256 endTime;
    bytes32 zoneHash;
    uint256 salt;
    bytes32 conduitKey;
    uint256 totalOriginalConsiderationItems;
}

struct Order {
    OrderParameters parameters;
    bytes signature;
}

struct OrderComponents {
    address offerer;
    address zone;
    OfferItem[] offer;
    ConsiderationItem[] consideration;
    OrderType orderType;
    uint256 startTime;
    uint256 endTime;
    bytes32 zoneHash;
    uint256 salt;
    bytes32 conduitKey;
    uint256 counter;
}

interface ISeaport {
    function validate(Order[] calldata orders) external returns (bool);
    function fulfillOrder(Order calldata order, bytes32 fulfillerConduitKey) external payable returns (bool);
    function cancel(OrderComponents[] calldata orders) external returns (bool);
    function getCounter(address offerer) external view returns (uint256);
    function getOrderHash(OrderComponents calldata order) external view returns (bytes32);
    function getOrderStatus(bytes32 orderHash) external view returns (bool, bool, uint256, uint256);
}

interface IWETH {
    function deposit() external payable;
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

/// Trading tickets on the real Seaport 1.6, the way the site does it: the maker posts the order
/// on-chain with `validate` (no signature needed), and anyone fills it with `fulfillOrder`.
/// Listings are paid in ETH, offers in WETH, and the pool's pot is never involved.
/// Set MAINNET_RPC_URL to enable.
contract MomentPoolSeaportForkTest is Test {
    ISeaport constant SEAPORT = ISeaport(0x0000000000000068F116a894984e2DB1123eB395);
    IWETH constant WETH = IWETH(0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2);
    uint256 constant FIXTURE = 26_520_819; // a real header with gasLimit 60M (test/fixtures)
    uint64 constant FIXTURE_TS = 1_795_954_187;

    MomentPool pool;
    // Fresh addresses: well-known test keys have EIP-7702 delegations on mainnet.
    address alice = address(uint160(uint256(keccak256("wen200m seaport alice"))));
    address bob = address(uint160(uint256(keccak256("wen200m seaport bob"))));
    address carol = address(uint160(uint256(keccak256("wen200m seaport carol"))));

    function setUp() public {
        string memory url = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(url).length == 0) return;
        vm.createSelectFork(url, FIXTURE + 400);
        pool = new MomentPool(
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
    }

    function _skipWithoutRpc() internal returns (bool) {
        if (address(pool) == address(0)) {
            vm.skip(true);
            return true;
        }
        return false;
    }

    /// Buys a slot `daysOut` days ahead, at a time before the real header the tests prove (the fork
    /// is 400 blocks after it): a ticket bought after the crossing block is late and can't win.
    function _buy(address who, uint256 daysOut) internal returns (uint256 id) {
        uint256 forkTime = block.timestamp;
        vm.warp(FIXTURE_TS - 1 hours);
        uint256 p = pool.price();
        vm.deal(who, who.balance + p);
        vm.prank(who);
        id = pool.buy{value: p}(uint64((block.timestamp + daysOut * 1 days - 1_606_824_023) / 12 + 1));
        vm.warp(forkTime);
    }

    /// A listing: the ticket for `price` ETH to the seller, posted on-chain by the seller.
    function _listing(address seller, uint256 id, uint256 price, uint256 salt) internal view returns (Order memory o) {
        OfferItem[] memory offer = new OfferItem[](1);
        offer[0] = OfferItem(ItemType.ERC721, address(pool), id, 1, 1);
        ConsiderationItem[] memory cons = new ConsiderationItem[](1);
        cons[0] = ConsiderationItem(ItemType.NATIVE, address(0), 0, price, price, payable(seller));
        o.parameters = OrderParameters(
            seller,
            address(0),
            offer,
            cons,
            OrderType.FULL_OPEN,
            block.timestamp,
            block.timestamp + 30 days,
            bytes32(0),
            salt,
            bytes32(0),
            1
        );
    }

    /// An offer: `amount` WETH from the bidder for the ticket, delivered to the bidder.
    function _offer(address bidder, uint256 id, uint256 amount, uint256 salt) internal view returns (Order memory o) {
        OfferItem[] memory offer = new OfferItem[](1);
        offer[0] = OfferItem(ItemType.ERC20, address(WETH), 0, amount, amount);
        ConsiderationItem[] memory cons = new ConsiderationItem[](1);
        cons[0] = ConsiderationItem(ItemType.ERC721, address(pool), id, 1, 1, payable(bidder));
        o.parameters = OrderParameters(
            bidder,
            address(0),
            offer,
            cons,
            OrderType.FULL_OPEN,
            block.timestamp,
            block.timestamp + 30 days,
            bytes32(0),
            salt,
            bytes32(0),
            1
        );
    }

    function _post(Order memory o) internal {
        Order[] memory batch = new Order[](1);
        batch[0] = o;
        vm.prank(o.parameters.offerer);
        SEAPORT.validate(batch); // the maker posts it: no signature needed, and it's discoverable from the log
    }

    function _components(Order memory o) internal view returns (OrderComponents memory c) {
        OrderParameters memory p = o.parameters;
        c = OrderComponents(
            p.offerer,
            p.zone,
            p.offer,
            p.consideration,
            p.orderType,
            p.startTime,
            p.endTime,
            p.zoneHash,
            p.salt,
            p.conduitKey,
            SEAPORT.getCounter(p.offerer)
        );
    }

    function test_seaport_listThenBuy_noFeesAndThePotIsUntouched() public {
        if (_skipWithoutRpc()) return;
        uint256 id = _buy(alice, 8);
        uint256 pot = address(pool).balance;

        vm.prank(alice);
        pool.setApprovalForAll(address(SEAPORT), true);
        Order memory o = _listing(alice, id, 0.01 ether, 1);
        _post(o);
        (bool validated,,,) = SEAPORT.getOrderStatus(SEAPORT.getOrderHash(_components(o)));
        assertTrue(validated);

        vm.deal(carol, 0.01 ether);
        vm.prank(carol);
        SEAPORT.fulfillOrder{value: 0.01 ether}(o, bytes32(0));
        assertEq(pool.ownerOf(id), carol);
        assertEq(alice.balance, 0.01 ether); // all of it: Seaport takes nothing
        assertEq(address(pool).balance, pot);
    }

    function test_seaport_cancelledListingCantBeBought() public {
        if (_skipWithoutRpc()) return;
        uint256 id = _buy(alice, 8);
        vm.prank(alice);
        pool.setApprovalForAll(address(SEAPORT), true);
        Order memory o = _listing(alice, id, 0.01 ether, 2);
        _post(o);
        OrderComponents[] memory cancel = new OrderComponents[](1);
        cancel[0] = _components(o);
        vm.prank(alice);
        SEAPORT.cancel(cancel);
        vm.deal(carol, 0.01 ether);
        vm.prank(carol);
        vm.expectRevert();
        SEAPORT.fulfillOrder{value: 0.01 ether}(o, bytes32(0));
        assertEq(pool.ownerOf(id), alice);
    }

    function test_seaport_wethOfferThenAccept() public {
        if (_skipWithoutRpc()) return;
        uint256 id = _buy(alice, 8);
        vm.deal(bob, 0.02 ether);
        vm.startPrank(bob);
        WETH.deposit{value: 0.02 ether}();
        WETH.approve(address(SEAPORT), 0.02 ether);
        vm.stopPrank();
        Order memory o = _offer(bob, id, 0.02 ether, 3);
        _post(o); // bob's WETH stays in bob's wallet until alice accepts

        vm.startPrank(alice);
        pool.setApprovalForAll(address(SEAPORT), true);
        SEAPORT.fulfillOrder(o, bytes32(0)); // the owner accepts by filling the offer
        vm.stopPrank();
        assertEq(pool.ownerOf(id), bob);
        assertEq(WETH.balanceOf(alice), 0.02 ether);
        assertEq(WETH.balanceOf(bob), 0);
    }

    /// After finalization no order fills. A loser's listing hits the pool's freeze rule. The
    /// winner's cheap listing, posted long before the result, would hand a bot the pot for the
    /// listing price: it's dead too, since only the owner moves a winner, directly.
    function test_seaport_afterFinalization_noOrderFills() public {
        if (_skipWithoutRpc()) return;
        uint256 win = _buy(alice, 8); // the earliest slot: closest to the (already past) crossing
        uint256 lose = _buy(bob, 40);
        vm.prank(alice);
        pool.setApprovalForAll(address(SEAPORT), true);
        vm.prank(bob);
        pool.setApprovalForAll(address(SEAPORT), true);
        Order memory winOrder = _listing(alice, win, 0.01 ether, 5); // listed cheap, before the result
        Order memory loseOrder = _listing(bob, lose, 0.01 ether, 4);
        _post(winOrder);
        _post(loseOrder);
        vm.deal(address(pool), address(pool).balance + 5 ether); // a pot worth stealing

        pool.proveCrossing(vm.parseBytes(vm.readFile("test/fixtures/header_26520819.hex")));
        vm.warp(block.timestamp + 24 hours);
        pool.finalize();
        assertTrue(pool.isWinner(win));

        vm.deal(carol, 1 ether);
        vm.startPrank(carol);
        vm.expectRevert(); // MomentPool.NotTransferable, bubbled up through Seaport
        SEAPORT.fulfillOrder{value: 0.01 ether}(winOrder, bytes32(0));
        vm.expectRevert();
        SEAPORT.fulfillOrder{value: 0.01 ether}(loseOrder, bytes32(0));
        vm.stopPrank();

        uint256 pot = address(pool).balance;
        vm.prank(alice);
        pool.claim(win);
        assertEq(alice.balance, pot);
    }
}
