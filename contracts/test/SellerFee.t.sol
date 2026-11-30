// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {GroupPack, FeeGroupPack, PackCampaign} from "../src/GroupPack.sol";
import {PackSeries, SeriesRandomness} from "../src/PackSeries.sol";
import {BasePackVRF} from "../src/BasePackVRF.sol";
import {SinglePack} from "../src/SinglePack.sol";
import {SinglePackFactory} from "../src/SinglePackFactory.sol";
import {SellerFee} from "../src/SellerFee.sol";
import {TestVm, MockPackToken, MockPackRandomness, MockPackCoordinator} from "./GroupPack.t.sol";

contract SellerFeeTest {
    TestVm private constant vm = TestVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant BUYER = address(20);
    address private constant SECOND_BUYER = address(21);
    address private constant TREASURY = address(22);
    uint128 private constant PRICE = 20e6;
    MockPackToken private cash;
    MockPackToken private stock;
    MockPackRandomness private random;

    function setUp() external {
        cash = new MockPackToken();
        stock = new MockPackToken();
        random = new MockPackRandomness();
    }

    function group(uint64 deadline) private returns (FeeGroupPack pack) {
        pack = new FeeGroupPack(cash, random, PRICE, 2, deadline, TREASURY);
        stock.mint(address(this), 2e6);
        stock.approve(address(pack), 2e6);
        pack.fundLot(stock, 1e6, 0);
        pack.fundLot(stock, 1e6, 0);
        pack.open();
    }

    function approveBuyer(address buyer, address pack) private {
        cash.mint(buyer, PRICE);
        vm.prank(buyer);
        cash.approve(pack, PRICE);
    }

    function testGroupCollectsOnceAfterAllocationAndPreservesBuyerPrice() external {
        FeeGroupPack pack = group(uint64(block.timestamp + 1 hours));
        approveBuyer(BUYER, address(pack));
        approveBuyer(SECOND_BUYER, address(pack));
        vm.prank(BUYER);
        pack.commit();
        vm.prank(SECOND_BUYER);
        pack.commit();
        assert(cash.balanceOf(BUYER) == 0 && cash.balanceOf(address(pack)) == 40e6);
        assert(pack.platformFeesAccrued() == 0);
        pack.requestDraw();
        random.fulfill(GroupPack(address(pack)), 1, 42);
        pack.allocate();
        assert(pack.platformFeesAccrued() == 800_000);
        pack.withdrawFreeCash();
        assert(cash.balanceOf(address(this)) == 39_200_000);
        vm.prank(BUYER);
        pack.withdrawPlatformFees();
        assert(cash.balanceOf(TREASURY) == 800_000);
        vm.expectRevert(SellerFee.NoPlatformFees.selector);
        pack.withdrawPlatformFees();
        vm.prank(BUYER);
        pack.claim(false);
        assert(stock.balanceOf(BUYER) == 1e6);
    }

    function testUnderfilledGroupRefundsEntireCommitment() external {
        uint64 deadline = uint64(block.timestamp + 1 hours);
        FeeGroupPack pack = group(deadline);
        approveBuyer(BUYER, address(pack));
        vm.prank(BUYER);
        pack.commit();
        vm.warp(deadline);
        vm.prank(BUYER);
        pack.refund();
        assert(cash.balanceOf(BUYER) == PRICE && pack.platformFeesAccrued() == 0);
        vm.expectRevert(SellerFee.NoPlatformFees.selector);
        pack.withdrawPlatformFees();
    }

    function testSealedGroupCanRefundWhenRandomnessNeverStarts() external {
        FeeGroupPack pack = group(uint64(block.timestamp + 1 hours));
        approveBuyer(BUYER, address(pack));
        approveBuyer(SECOND_BUYER, address(pack));
        vm.prank(BUYER);
        pack.commit();
        vm.prank(SECOND_BUYER);
        pack.commit();
        vm.warp(block.timestamp + 1 days);
        vm.prank(BUYER);
        pack.refund();
        assert(cash.balanceOf(BUYER) == PRICE && pack.platformFeesAccrued() == 0);
    }

    function groupWithVRF() private returns (FeeGroupPack pack, MockPackCoordinator coordinator, BasePackVRF adapter) {
        coordinator = new MockPackCoordinator();
        adapter = new BasePackVRF(coordinator, bytes32(uint256(1)), 7, 3, false);
        pack = new FeeGroupPack(cash, adapter, PRICE, 2, uint64(block.timestamp + 1 hours), TREASURY);
        adapter.registerCampaign(GroupPack(address(pack)));
        stock.mint(address(this), 2e6);
        stock.approve(address(pack), 2e6);
        pack.fundLot(stock, 1e6, 0);
        pack.fundLot(stock, 1e6, 0);
        pack.open();
        approveBuyer(BUYER, address(pack));
        approveBuyer(SECOND_BUYER, address(pack));
        vm.prank(BUYER);
        pack.commit();
        vm.prank(SECOND_BUYER);
        pack.commit();
        pack.requestDraw();
    }

    function testLateGroupRandomnessCannotTakeAwayFullRefunds() external {
        (FeeGroupPack pack, MockPackCoordinator coordinator, BasePackVRF adapter) = groupWithVRF();
        vm.warp(pack.randomnessDeadline());
        coordinator.fulfill(adapter, 1, 42);
        assert(pack.randomnessExpired());
        vm.expectRevert(PackCampaign.WrongTime.selector);
        adapter.publish(1);
        vm.prank(BUYER);
        pack.refund();
        vm.prank(SECOND_BUYER);
        pack.refund();
        assert(cash.balanceOf(BUYER) == PRICE && cash.balanceOf(SECOND_BUYER) == PRICE);
        assert(pack.refundLiability() == 0 && pack.platformFeesAccrued() == 0);
    }

    function testTimelyGroupCallbackCanBePublishedAfterDeadline() external {
        (FeeGroupPack pack, MockPackCoordinator coordinator, BasePackVRF adapter) = groupWithVRF();
        vm.warp(pack.randomnessDeadline() - 1);
        coordinator.fulfill(adapter, 1, 0);
        vm.warp(pack.randomnessDeadline() + 1);
        assert(!pack.randomnessExpired());
        vm.expectRevert(PackCampaign.WrongState.selector);
        vm.prank(BUYER);
        pack.refund();
        adapter.publish(1);
        pack.allocate();
        assert(pack.state() == PackCampaign.State.Allocated && pack.platformFeesAccrued() == 800_000);
    }

    function testSingleReservesFeeBeforeAllocationAndLetsTreasuryCollectAfterClose() external {
        MockPackCoordinator coordinator = new MockPackCoordinator();
        BasePackVRF adapter = new BasePackVRF(coordinator, bytes32(uint256(1)), 7, 3, false);
        PackSeries series = new PackSeries(cash, TREASURY);
        series.approveAdapter(SeriesRandomness(address(adapter)));
        SinglePackFactory factory = new SinglePackFactory(series);
        SinglePack pack = SinglePack(factory.createPool(SeriesRandomness(address(adapter)), PRICE));
        adapter.registerCampaign(GroupPack(address(pack)));
        stock.mint(address(this), 1e6);
        stock.approve(address(pack), 1e6);
        PackCampaign.Asset[] memory assets = new PackCampaign.Asset[](1);
        assets[0] = PackCampaign.Asset(stock, 1e6);
        PackCampaign.FundingGroup[] memory groups = new PackCampaign.FundingGroup[](1);
        groups[0] = PackCampaign.FundingGroup(assets, 0, 1);
        pack.fund(groups, 0, true);
        approveBuyer(BUYER, address(pack));
        vm.prank(BUYER);
        pack.buy();
        assert(cash.balanceOf(BUYER) == 0 && pack.platformFeesAccrued() == 0);
        assert(pack.pendingPlatformFees() == 400_000 && factory.sellerFeeBps() == 200);
        pack.close();
        vm.expectRevert(SinglePack.Unavailable.selector);
        pack.withdraw();
        assert(cash.balanceOf(address(pack)) == PRICE);
        coordinator.fulfill(adapter, 1, 10);
        adapter.publish(1);
        pack.allocateNext();
        assert(pack.platformFeesAccrued() == 400_000 && pack.pendingPlatformFees() == 0);
        pack.withdraw();
        assert(cash.balanceOf(address(this)) == 19_600_000 && cash.balanceOf(address(pack)) == 400_000);
        pack.withdrawPlatformFees();
        assert(cash.balanceOf(TREASURY) == 400_000 && cash.balanceOf(address(pack)) == 0);
        vm.prank(BUYER);
        pack.claim(0, false);
        assert(stock.balanceOf(BUYER) == 1e6);
    }
}
