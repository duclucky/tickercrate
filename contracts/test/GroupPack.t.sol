// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {GroupPack, PackCampaign, PackToken, PackRandomness} from "../src/GroupPack.sol";
import {PackSeries, SeriesPack, SeriesRandomness} from "../src/PackSeries.sol";
import {BasePackVRF, PackVRFCoordinator} from "../src/BasePackVRF.sol";

interface TestVm {
    function prank(address sender) external;
    function warp(uint256 timestamp) external;
    function expectRevert(bytes4 selector) external;
}

contract MockPackToken is PackToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address recipient, uint256 amount) external { balanceOf[recipient] += amount; }
    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        move(from, to, amount);
        return true;
    }

    function move(address from, address to, uint256 amount) private {
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

contract MockPackRandomness is PackRandomness {
    uint256 public requests;
    mapping(uint256 => uint64) public fulfilledAt;
    function requestRandomness() external returns (uint256) { return ++requests; }
    function fulfill(GroupPack pack, uint256 id, uint256 seed) external {
        fulfilledAt[id] = uint64(block.timestamp);
        pack.recordRandomness(id, seed);
    }
}

contract MockPackCoordinator is PackVRFCoordinator {
    uint256 public requests;
    function requestRandomWords(RandomWordsRequest calldata request) external returns (uint256) {
        assert(request.subId == 7 && request.requestConfirmations == 3 && request.numWords == 1);
        assert(request.callbackGasLimit == 100_000);
        assert(keccak256(request.extraArgs) == keccak256(
            abi.encodeWithSelector(bytes4(keccak256("VRF ExtraArgsV1")), false)
        ));
        return ++requests;
    }

    function fulfill(BasePackVRF adapter, uint256 id, uint256 value) external {
        uint256[] memory result = new uint256[](1);
        result[0] = value;
        adapter.rawFulfillRandomWords(id, result);
    }
}

contract GroupPackTest {
    TestVm private constant vm = TestVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint128 private constant price = 20e6;
    uint64 private close;
    MockPackToken private cash;
    MockPackToken private nvidia;
    MockPackToken private apple;
    MockPackRandomness private randomness;

    function setUp() external {
        close = uint64(block.timestamp + 1 days);
        cash = new MockPackToken();
        nvidia = new MockPackToken();
        apple = new MockPackToken();
        randomness = new MockPackRandomness();
    }

    function campaign(uint16 threshold, uint256 inventory) private returns (GroupPack pack) {
        return campaignWithAdapter(randomness, threshold, inventory);
    }

    function campaignWithAdapter(PackRandomness adapter, uint16 threshold, uint256 inventory)
        private returns (GroupPack pack)
    {
        pack = new GroupPack(cash, adapter, price, threshold, close);
        for (uint256 i; i < inventory; ++i) {
            MockPackToken stock = i % 2 == 0 ? nvidia : apple;
            stock.mint(address(this), 1e7);
            stock.approve(address(pack), 1e7);
            pack.fundLot(stock, 1e7, uint128(18e6 + i * 1e5));
        }
        cash.mint(address(this), pack.reserveRequired());
        cash.approve(address(pack), pack.reserveRequired());
        pack.open();
    }

    function join(GroupPack pack, uint256 number) private returns (address buyer) {
        buyer = address(uint160(0x10000 + number));
        cash.mint(buyer, price);
        vm.prank(buyer);
        cash.approve(address(pack), price);
        vm.prank(buyer);
        pack.commit();
    }

    function testCommitUsesFrozenTermsAndChargesExactlyTheListedPrice() external {
        GroupPack pack = new GroupPack(cash, randomness, price, 2, close);
        apple.mint(address(this), 25e6);
        nvidia.mint(address(this), 5e6);
        apple.approve(address(pack), 25e6);
        nvidia.approve(address(pack), 5e6);
        pack.fundLot(apple, 10e6, 18e6);
        PackCampaign.Asset[] memory basket = new PackCampaign.Asset[](2);
        basket[0] = PackCampaign.Asset(nvidia, 5e6);
        basket[1] = PackCampaign.Asset(apple, 15e6);
        pack.fundBasket(basket, 21e6);
        cash.mint(address(this), 39e6);
        cash.approve(address(pack), 39e6);
        pack.open();

        (bytes32 digest, uint128 floor, PackCampaign.Asset[] memory core) = pack.commitTerms();
        assert(digest != bytes32(0) && floor == 18e6 && core.length == 1);
        assert(core[0].token == apple && core[0].amount == 10e6);

        address buyer = address(17);
        cash.mint(buyer, price);
        vm.prank(buyer);
        cash.approve(address(pack), price);
        vm.expectRevert(PackCampaign.IncompatibleCommitTerms.selector);
        vm.prank(buyer);
        pack.commitWithTerms(bytes32(uint256(digest) ^ 1));
        assert(!pack.committed(buyer) && pack.committedCount() == 0 && pack.refundLiability() == 0);
        assert(cash.balanceOf(buyer) == price && cash.allowance(buyer, address(pack)) == price);

        vm.prank(buyer);
        pack.commitWithTerms(digest);
        assert(pack.committed(buyer) && pack.committedCount() == 1 && pack.refundLiability() == price);
        assert(cash.balanceOf(buyer) == 0 && cash.allowance(buyer, address(pack)) == 0);
    }

    function testReducedReservePaysAllFiftyBuybacks() external {
        MockPackCoordinator service = new MockPackCoordinator();
        BasePackVRF adapter = new BasePackVRF(service, bytes32(uint256(1)), 7, 3, false);
        PackSeries factory = new PackSeries(cash, address(0));
        SeriesRandomness seriesAdapter = SeriesRandomness(address(adapter));
        factory.approveAdapter(seriesAdapter);
        uint256 series = factory.createSeries("Friday Stocks");
        SeriesPack pack = SeriesPack(factory.createEdition(series, 1, seriesAdapter, price, 50, close, true));
        assert(pack.sponsor() == address(this) && pack.RESERVE_POLICY() == 1);
        nvidia.mint(address(this), 60e6);
        nvidia.approve(address(pack), 60e6);
        PackCampaign.FundingGroup[] memory groups = new PackCampaign.FundingGroup[](3);
        PackCampaign.Asset[] memory assets = new PackCampaign.Asset[](1);
        assets[0] = PackCampaign.Asset(nvidia, 1e6);
        groups[0] = PackCampaign.FundingGroup(assets, 16e6, 30);
        groups[1] = PackCampaign.FundingGroup(assets, 18e6, 20);
        groups[2] = PackCampaign.FundingGroup(assets, 21e6, 10);
        cash.mint(address(this), 890e6);
        cash.approve(address(pack), 890e6);
        vm.expectRevert(PackCampaign.InvalidConfiguration.selector);
        pack.fundLots(groups, 0, true);
        assert(pack.lotCount() == 0);
        adapter.registerCampaign(GroupPack(address(pack)));
        pack.fundLots(groups, 0, true);
        assert(pack.reserveRequired() == 890e6 && cash.balanceOf(address(pack)) == 890e6);

        for (uint256 i; i < 50; ++i) join(GroupPack(address(pack)), i);
        pack.requestDraw();
        service.fulfill(adapter, pack.requestId(), 0);
        adapter.publish(pack.requestId());
        pack.allocate();
        uint256 due = pack.buybackLiability();
        assert(due <= 890e6);
        pack.withdrawFreeCash();
        assert(cash.balanceOf(address(pack)) == due);

        uint256 paid;
        for (uint256 i; i < 50; ++i) {
            address buyer = address(uint160(0x10000 + i));
            vm.prank(buyer);
            pack.claim(true);
            paid += cash.balanceOf(buyer);
        }
        assert(paid == due && pack.buybackLiability() == 0 && cash.balanceOf(address(pack)) == 0);
    }

    event log_named_uint(string key, uint256 value);

    function testReserveAtMaximumInventoryAndThreshold() external {
        MockPackCoordinator service = new MockPackCoordinator();
        BasePackVRF adapter = new BasePackVRF(service, bytes32(uint256(1)), 7, 3, false);
        SeriesPack pack = new SeriesPack(cash, SeriesRandomness(address(adapter)), price, 100, close, address(this), true, address(0), false);
        adapter.registerCampaign(GroupPack(address(pack)));
        nvidia.mint(address(this), 100e6);
        nvidia.approve(address(pack), 100e6);
        for (uint128 i = 1; i <= 100; ++i) pack.fundLot(nvidia, 1e6, i * 1e6);
        cash.mint(address(this), 5050e6);
        cash.approve(address(pack), 5050e6);
        uint256 before = gasleft();
        pack.open();
        uint256 used = before - gasleft();
        emit log_named_uint("Open gas, 100 ascending bids and 100 slots", used);
        assert(used < 8_000_000 && pack.reserveRequired() == 5050e6);
    }

    function fundBasket(GroupPack pack) private {
        apple.mint(address(this), 15e6);
        nvidia.mint(address(this), 5e6);
        apple.approve(address(pack), 15e6);
        nvidia.approve(address(pack), 5e6);
        PackCampaign.Asset[] memory assets = new PackCampaign.Asset[](2);
        assets[0] = PackCampaign.Asset(apple, 15e6);
        assets[1] = PackCampaign.Asset(nvidia, 5e6);
        pack.fundBasket(assets, 18e6);
    }

    function testLastFundingBatchAndOpeningRollBackTogether() external {
        GroupPack pack = new GroupPack(cash, randomness, price, 2, close);
        PackCampaign.Asset[] memory assets = new PackCampaign.Asset[](2);
        assets[0] = PackCampaign.Asset(apple, 15e6);
        assets[1] = PackCampaign.Asset(nvidia, 5e6);
        PackCampaign.FundingGroup[] memory groups = new PackCampaign.FundingGroup[](1);
        groups[0] = PackCampaign.FundingGroup(assets, 18e6, 2);
        apple.mint(address(this), 30e6);
        nvidia.mint(address(this), 10e6);
        apple.approve(address(pack), 30e6);
        nvidia.approve(address(pack), 10e6);

        vm.expectRevert(PackCampaign.TokenTransferFailed.selector);
        pack.fundLots(groups, 0, true);
        assert(pack.state() == PackCampaign.State.Draft && pack.lotCount() == 0);
        assert(pack.reserveRequired() == 0 && pack.buybackLiability() == 0);
        assert(apple.balanceOf(address(pack)) == 0 && apple.allowance(address(this), address(pack)) == 30e6);
        assert(nvidia.balanceOf(address(pack)) == 0 && nvidia.allowance(address(this), address(pack)) == 10e6);

        cash.mint(address(this), 36e6);
        cash.approve(address(pack), 36e6);
        pack.fundLots(groups, 0, true);
        assert(pack.state() == PackCampaign.State.Open && pack.lotCount() == 2);
        assert(pack.reserveRequired() == 36e6 && pack.buybackLiability() == 36e6);
        assert(cash.balanceOf(address(pack)) == 36e6);
        PackCampaign.Asset[] memory lot = pack.lotAssets(1);
        assert(lot.length == 2 && lot[0].token == apple && lot[0].amount == 15e6);
        assert(lot[1].token == nvidia && lot[1].amount == 5e6);
    }

    function testFundingBatchIsBoundedAndSponsorOnly() external {
        GroupPack pack = new GroupPack(cash, randomness, price, 2, close);
        PackCampaign.Asset[] memory assets = new PackCampaign.Asset[](4);
        assets[0] = PackCampaign.Asset(apple, 1e6);
        assets[1] = PackCampaign.Asset(nvidia, 1e6);
        assets[2] = PackCampaign.Asset(new MockPackToken(), 1e6);
        assets[3] = PackCampaign.Asset(new MockPackToken(), 1e6);
        PackCampaign.FundingGroup[] memory groups = new PackCampaign.FundingGroup[](2);
        groups[0] = PackCampaign.FundingGroup(assets, 18e6, 20);
        groups[1] = PackCampaign.FundingGroup(assets, 18e6, 1);
        for (uint256 i; i < assets.length; ++i) {
            MockPackToken stock = MockPackToken(address(assets[i].token));
            stock.mint(address(this), 21e6);
            stock.approve(address(pack), 21e6);
        }
        vm.expectRevert(PackCampaign.Unauthorized.selector);
        vm.prank(address(1));
        pack.fundLots(groups, 0, false);
        vm.expectRevert(PackCampaign.InvalidConfiguration.selector);
        pack.fundLots(groups, 0, false);
        assert(pack.lotCount() == 0 && apple.balanceOf(address(pack)) == 0);

        PackCampaign.FundingGroup[] memory small = new PackCampaign.FundingGroup[](1);
        small[0] = groups[0];
        pack.fundLots(small, 0, false);
        assert(pack.lotCount() == 20 && apple.balanceOf(address(pack)) == 20e6);
        cash.mint(address(this), 360e6);
        cash.approve(address(pack), 360e6);
        pack.fundLots(new PackCampaign.FundingGroup[](0), 20, true);
        assert(pack.state() == PackCampaign.State.Open && pack.buybackLiability() == 360e6);
    }

    function basketCampaign() private returns (GroupPack pack) {
        pack = new GroupPack(cash, randomness, price, 2, close);
        for (uint256 i; i < 3; ++i) fundBasket(pack);
        assert(pack.reserveRequired() == 54e6);
        cash.mint(address(this), 54e6);
        cash.approve(address(pack), 54e6);
        pack.open();
    }

    function testBasketBuybackReturnsEveryLegAtomicallyAndPaysOneBid() external {
        GroupPack pack = basketCampaign();
        address buyer = join(pack, 0);
        address second = join(pack, 1);
        pack.requestDraw();
        randomness.fulfill(pack, 1, 42);
        pack.allocate();
        assert(pack.assignment(buyer) != pack.assignment(second));
        assert(pack.buybackLiability() == 36e6);
        PackCampaign.Asset[] memory assets = pack.lotAssets(pack.assignment(buyer) - 1);
        assert(assets.length == 2 && assets[0].token == apple && assets[0].amount == 15e6);
        assert(assets[1].token == nvidia && assets[1].amount == 5e6);
        vm.prank(buyer);
        pack.claim(false);
        assert(apple.balanceOf(buyer) == 15e6 && nvidia.balanceOf(buyer) == 5e6);
        vm.prank(buyer);
        apple.approve(address(pack), 15e6);
        vm.prank(buyer);
        (bool paid,) = address(pack).call(abi.encodeCall(PackCampaign.sellClaimed, ()));
        assert(!paid && cash.balanceOf(buyer) == 0 && pack.buybackLiability() == 36e6);
        assert(apple.balanceOf(buyer) == 15e6 && apple.allowance(buyer, address(pack)) == 15e6);
        vm.prank(buyer);
        nvidia.approve(address(pack), 5e6);
        vm.prank(buyer);
        pack.sellClaimed();
        assert(apple.balanceOf(buyer) == 0 && nvidia.balanceOf(buyer) == 0 && cash.balanceOf(buyer) == 18e6);
        vm.prank(second);
        pack.claim(true);
        assert(apple.balanceOf(second) == 0 && nvidia.balanceOf(second) == 0 && cash.balanceOf(second) == 18e6);
        assert(pack.buybackLiability() == 0);
        assert(pack.recoverInventory(0, 3) == 3);
        assert(pack.recoverInventory(0, 3) == 0);
        assert(apple.balanceOf(address(this)) == 45e6 && nvidia.balanceOf(address(this)) == 15e6);
        pack.withdrawFreeCash();
        assert(cash.balanceOf(address(pack)) == 0 && cash.balanceOf(address(this)) == 58e6);
    }

    function testUnderfilledBasketCampaignReturnsAllAssetsAndRefundsTheEntireEntry() external {
        GroupPack pack = basketCampaign();
        address buyer = join(pack, 0);
        vm.warp(close);
        vm.prank(buyer);
        pack.refund();
        assert(pack.state() == PackCampaign.State.Cancelled && randomness.requests() == 0);
        assert(cash.balanceOf(buyer) == price);
        assert(pack.recoverInventory(0, 3) == 3);
        assert(apple.balanceOf(address(pack)) == 0 && nvidia.balanceOf(address(pack)) == 0);
        assert(apple.balanceOf(address(this)) == 45e6 && nvidia.balanceOf(address(this)) == 15e6);
        pack.withdrawFreeCash();
        assert(cash.balanceOf(address(pack)) == 0 && cash.balanceOf(address(this)) == 54e6);
    }

    function testInvalidOrUnfundedBasketDoesNotReserveCashOrEscrowAPartialLot() external {
        GroupPack pack = new GroupPack(cash, randomness, price, 2, close);
        apple.mint(address(this), 15e6);
        apple.approve(address(pack), 15e6);
        PackCampaign.Asset[] memory assets = new PackCampaign.Asset[](2);
        assets[0] = PackCampaign.Asset(apple, 15e6);
        assets[1] = PackCampaign.Asset(apple, 5e6);
        vm.expectRevert(PackCampaign.InvalidConfiguration.selector);
        pack.fundBasket(assets, 18e6);
        assets[1] = PackCampaign.Asset(cash, 5e6);
        vm.expectRevert(PackCampaign.InvalidConfiguration.selector);
        pack.fundBasket(assets, 18e6);
        assets[1] = PackCampaign.Asset(nvidia, 5e6);
        vm.expectRevert(PackCampaign.TokenTransferFailed.selector);
        pack.fundBasket(assets, 18e6);
        assert(pack.lotCount() == 0 && pack.reserveRequired() == 0);
        assert(apple.balanceOf(address(pack)) == 0 && apple.balanceOf(address(this)) == 15e6);
    }

    function testFiftyParticipantsReceiveUniqueLotsAndCanCashOutFromReserve() external {
        GroupPack pack = campaign(50, 60);
        for (uint256 i; i < 49; ++i) join(pack, i);
        vm.expectRevert(PackCampaign.WrongState.selector);
        pack.requestDraw();
        vm.warp(block.timestamp + 2);
        join(pack, 49);
        assert(pack.state() == PackCampaign.State.Sealed);
        vm.expectRevert(PackCampaign.WrongState.selector);
        pack.commit();

        vm.warp(close + 1);
        vm.expectRevert(PackCampaign.WrongState.selector);
        pack.cancelExpired();
        pack.requestDraw();
        vm.expectRevert(PackCampaign.Unauthorized.selector);
        pack.recordRandomness(1, 999);
        vm.expectRevert(PackCampaign.WrongState.selector);
        randomness.fulfill(pack, 2, 999);
        randomness.fulfill(pack, 1, 12);
        vm.expectRevert(PackCampaign.WrongState.selector);
        randomness.fulfill(pack, 1, 13);
        pack.allocate();

        bool[] memory used = new bool[](60);
        uint256 initiallyReturned;
        for (uint256 i; i < 60; i += 20) initiallyReturned += pack.recoverInventory(i, i + 20);
        assert(initiallyReturned == 10);
        pack.withdrawFreeCash();
        assert(cash.balanceOf(address(pack)) == pack.buybackLiability());
        for (uint256 i; i < 50; ++i) {
            address buyer = address(uint160(0x10000 + i));
            uint256 slot = pack.assignment(buyer) - 1;
            assert(!used[slot]);
            used[slot] = true;
            (PackToken stock, uint128 shares, uint128 bid,,,) = pack.lots(slot);
            vm.expectRevert(PackCampaign.NothingToClaim.selector);
            pack.recoverLot(slot);
            vm.prank(buyer);
            pack.claim(i != 0);
            assert(i == 0 ? stock.balanceOf(buyer) == shares : cash.balanceOf(buyer) == bid);
            if (i == 0) {
                vm.prank(buyer);
                MockPackToken(address(stock)).approve(address(pack), shares);
                vm.prank(buyer);
                pack.sellClaimed();
                assert(cash.balanceOf(buyer) == bid && stock.balanceOf(buyer) == 0);
            }
        }
        uint256 returned;
        for (uint256 i; i < 60; i += 20) returned += pack.recoverInventory(i, i + 20);
        assert(returned == 50);
        assert(pack.buybackLiability() == 0);
        assert(cash.balanceOf(address(pack)) == 0);
        assert(nvidia.balanceOf(address(pack)) + apple.balanceOf(address(pack)) == 0);
    }

    function testUnderfilledRoundRefundsFullPriceAndReturnsUnassignedStock() external {
        GroupPack pack = campaign(2, 3);
        address buyer = join(pack, 0);
        vm.expectRevert(PackCampaign.AlreadyCommitted.selector);
        vm.prank(buyer);
        pack.commit();
        vm.expectRevert(PackCampaign.WrongTime.selector);
        pack.cancelExpired();
        vm.warp(close);
        vm.expectRevert(PackCampaign.WrongTime.selector);
        pack.commit();
        pack.cancelExpired();
        pack.withdrawFreeCash();
        assert(cash.balanceOf(address(pack)) == price);
        vm.prank(buyer);
        pack.refund();
        assert(cash.balanceOf(buyer) == price);
        vm.expectRevert(PackCampaign.NothingToClaim.selector);
        vm.prank(buyer);
        pack.refund();
        for (uint256 i; i < 3; ++i) pack.recoverLot(i);
        assert(randomness.requests() == 0);
        assert(pack.assignment(buyer) == 0);
        assert(cash.balanceOf(address(pack)) == 0);
    }

    function testBidExpiryOnlyReleasesCashAndPreservesClaimedAndUnclaimedStock() external {
        GroupPack pack = campaign(2, 3);
        address holder = join(pack, 0);
        address waiting = join(pack, 1);
        pack.requestDraw();
        randomness.fulfill(pack, 1, 12);
        pack.allocate();
        vm.prank(holder);
        pack.claim(false);
        vm.warp(pack.buybackUntil());
        pack.withdrawFreeCash();
        assert(cash.balanceOf(address(pack)) == 0);
        vm.expectRevert(PackCampaign.WrongTime.selector);
        vm.prank(waiting);
        pack.claim(true);
        uint256 waitingLot = pack.assignment(waiting) - 1;
        vm.expectRevert(PackCampaign.NothingToClaim.selector);
        pack.recoverLot(waitingLot);
        vm.prank(waiting);
        pack.claim(false);
        assert(nvidia.balanceOf(waiting) + apple.balanceOf(waiting) == 1e7);
    }

    function testFortyNineOfFiftyCanIndependentlyClaimFullRefunds() external {
        GroupPack pack = campaign(50, 60);
        for (uint256 i; i < 49; ++i) join(pack, i);
        vm.warp(close);
        for (uint256 i; i < 49; ++i) {
            address buyer = address(uint160(0x10000 + i));
            vm.prank(buyer);
            pack.refund();
            assert(cash.balanceOf(buyer) == price);
            assert(pack.assignment(buyer) == 0);
        }
        assert(pack.state() == PackCampaign.State.Cancelled);
        assert(pack.refundLiability() == 0);
        assert(randomness.requests() == 0);
    }

    function testAdapterVerifiesCoordinatorAndPublishesOneWordToTheRegisteredCampaign() external {
        MockPackCoordinator coordinator = new MockPackCoordinator();
        BasePackVRF adapter = new BasePackVRF(coordinator, bytes32(uint256(1)), 7, 3, false);
        GroupPack pack = campaignWithAdapter(adapter, 2, 3);
        vm.expectRevert(BasePackVRF.Unauthorized.selector);
        adapter.requestRandomness();
        adapter.registerCampaign(pack);
        join(pack, 0);
        join(pack, 1);
        pack.requestDraw();
        vm.expectRevert(BasePackVRF.Unauthorized.selector);
        adapter.rawFulfillRandomWords(1, new uint256[](1));
        coordinator.fulfill(adapter, 2, 99);
        vm.expectRevert(BasePackVRF.WordUnavailable.selector);
        adapter.publish(2);
        coordinator.fulfill(adapter, 1, 0);
        coordinator.fulfill(adapter, 1, 99);
        adapter.publish(1);
        assert(pack.seed() == 0 && coordinator.requests() == 1);
        vm.expectRevert(BasePackVRF.WordUnavailable.selector);
        adapter.publish(1);
        pack.allocate();
        assert(pack.state() == PackCampaign.State.Allocated);
    }
}
