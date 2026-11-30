// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {GroupPack, PackCampaign} from "../src/GroupPack.sol";
import {BasePackVRF} from "../src/BasePackVRF.sol";
import {SeriesRandomness} from "../src/PackSeries.sol";
import {SinglePack} from "../src/SinglePack.sol";
import {TestVm, MockPackToken, MockPackCoordinator} from "./GroupPack.t.sol";

contract SinglePackTest {
    TestVm constant vm=TestVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address constant BUYER=address(19);
    MockPackToken cash;
    MockPackToken stock;
    MockPackCoordinator coordinator;
    BasePackVRF adapter;
    SinglePack pool;

    function setUp() public {
        cash=new MockPackToken();
        stock=new MockPackToken();
        coordinator=new MockPackCoordinator();
        adapter=new BasePackVRF(coordinator, bytes32(uint256(1)), 7, 3, false);
        pool=new SinglePack(cash, SeriesRandomness(address(adapter)), 1e6, address(this), address(0));
        adapter.registerCampaign(GroupPack(address(pool)));
        PackCampaign.Asset[] memory assets=new PackCampaign.Asset[](1);
        assets[0]=PackCampaign.Asset(stock, 1e6);
        PackCampaign.FundingGroup[] memory groups=new PackCampaign.FundingGroup[](1);
        groups[0]=PackCampaign.FundingGroup(assets, 800_000, 3);
        stock.mint(address(this), 3e6);
        stock.approve(address(pool), 3e6);
        cash.mint(address(this), 2_400_000);
        cash.approve(address(pool), 2_400_000);
        pool.fund(groups, 0, true);
        cash.mint(BUYER, 2e6);
        vm.prank(BUYER);
        cash.approve(address(pool), 2e6);
    }

    function testClosingPreservesPaidOrdersAndTheirBids() public {
        vm.prank(BUYER);
        pool.buy();
        vm.prank(BUYER);
        pool.buy();
        pool.close();
        vm.expectRevert(SinglePack.Unavailable.selector);
        vm.prank(BUYER);
        pool.buy();
        vm.expectRevert(SinglePack.Unavailable.selector);
        pool.recover(0);
        coordinator.fulfill(adapter, 2, 0);
        adapter.publish(2);
        vm.expectRevert(SinglePack.Unavailable.selector);
        pool.allocateNext();
        coordinator.fulfill(adapter, 1, 9);
        adapter.publish(1);
        (uint256 first,)=pool.allocateNext();
        (uint256 second,)=pool.allocateNext();
        assert(first!=second);
        assert(pool.requiredCash()==1_600_000);
        pool.withdraw();
        assert(cash.balanceOf(address(pool))==1_600_000);
        vm.prank(BUYER);
        pool.claim(0, true);
        vm.prank(BUYER);
        pool.claim(1, false);
        assert(cash.balanceOf(BUYER)==800_000 && stock.balanceOf(BUYER)==1e6);
        assert(pool.requiredCash()==800_000);
        for (uint256 i; i<3; ++i) if (i!=second) pool.recover(i);
        assert(stock.balanceOf(address(this))==2e6);
    }

    function testPendingOrdersReserveTheWholeRemainingInventory() public {
        cash.mint(BUYER, 2e6);
        vm.prank(BUYER);
        cash.approve(address(pool), 4e6);
        for (uint256 i; i<3; ++i) {
            vm.prank(BUYER);
            pool.buy();
        }
        assert(pool.forSale()==0);
        vm.expectRevert(SinglePack.Unavailable.selector);
        vm.prank(BUYER);
        pool.buy();
        vm.expectRevert(SinglePack.Unauthorized.selector);
        vm.prank(BUYER);
        pool.close();
        assert(cash.balanceOf(BUYER)==1e6 && coordinator.requests()==3);
    }

    function testTimedOutHeadCanBeRefundedWithoutBlockingTimelyOrders() public {
        vm.prank(BUYER);
        pool.buy();
        vm.prank(BUYER);
        pool.buy();
        coordinator.fulfill(adapter, 2, 11);
        vm.warp(pool.randomnessDeadline(0));
        assert(pool.canRefund(0) && !pool.canRefund(1) && pool.pendingRefundReserve()==2e6);
        pool.expireNext();
        assert(pool.forSale()==2 && pool.pendingRefundReserve()==2e6);
        coordinator.fulfill(adapter, 1, 9);
        vm.expectRevert(SinglePack.Unavailable.selector);
        adapter.publish(1);
        adapter.publish(2);
        pool.allocateNext();
        assert(pool.pendingRefundReserve()==1e6);
        pool.close();
        pool.withdraw();
        assert(cash.balanceOf(address(pool))==1_800_000);
        vm.prank(BUYER);
        pool.refund(0);
        assert(cash.balanceOf(BUYER)==1e6 && pool.pendingRefundReserve()==0);
        vm.expectRevert(SinglePack.Unavailable.selector);
        vm.prank(BUYER);
        pool.refund(0);
        vm.prank(BUYER);
        pool.claim(1,false);
        assert(stock.balanceOf(BUYER)==1e6);
    }

    function testBuybackAfterStockClaimAndExpiryOfOtherOrder() public {
        vm.prank(BUYER);
        pool.buy();
        coordinator.fulfill(adapter, 1, 0);
        adapter.publish(1);
        pool.allocateNext();
        vm.prank(BUYER);
        pool.claim(0, false);
        vm.prank(BUYER);
        stock.approve(address(pool), 1e6);
        vm.prank(BUYER);
        pool.sellClaimed(0);
        assert(stock.balanceOf(BUYER)==0);
        vm.prank(BUYER);
        pool.buy();
        coordinator.fulfill(adapter, 2, 3);
        adapter.publish(2);
        pool.allocateNext();
        pool.close();
        vm.warp(block.timestamp + 30 minutes);
        vm.expectRevert(SinglePack.Unavailable.selector);
        vm.prank(BUYER);
        pool.claim(1, true);
        assert(pool.requiredCash()==0);
        pool.withdraw();
        vm.prank(BUYER);
        pool.claim(1, false);
        assert(stock.balanceOf(BUYER)==1e6 && cash.balanceOf(address(pool))==0);
    }
}
