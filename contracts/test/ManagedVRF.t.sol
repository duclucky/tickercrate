// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BasePackVRF, ManagedPackVRF} from "../src/BasePackVRF.sol";
import {GroupPack, PackCampaign} from "../src/GroupPack.sol";
import {PackSeries, SeriesRandomness} from "../src/PackSeries.sol";
import {SinglePackFactory} from "../src/SinglePackFactory.sol";
import {SinglePack} from "../src/SinglePack.sol";
import {FixtureUsdc, FixtureCoordinator} from "./SepoliaFixture.t.sol";
import {TestVm, MockPackToken} from "./GroupPack.t.sol";

contract ManagedVRFTest {
    TestVm private constant vm = TestVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant SELLER = address(10);
    address private constant BUYER = address(20);
    address private constant OTHER_BUYER = address(21);
    FixtureUsdc private cash;
    MockPackToken private stock;
    FixtureCoordinator private coordinator;
    PackSeries private group;
    SinglePackFactory private single;
    ManagedPackVRF private vrf;

    function setUp() external {
        cash = new FixtureUsdc();
        stock = new MockPackToken();
        coordinator = new FixtureCoordinator();
        group = new PackSeries(cash, address(this));
        single = new SinglePackFactory(group);
        vrf = new ManagedPackVRF(coordinator, bytes32(uint256(1)), 7, 3, false, address(group), address(single), 2);
        coordinator.configure(address(vrf), 10);
        group.setManagedAdapter(SeriesRandomness(address(vrf)));
        stock.mint(SELLER, 10e6);
        cash.mint(BUYER, 10e6);
        cash.mint(OTHER_BUYER, 10e6);
    }

    function inventory(uint16 count) private view returns (PackCampaign.FundingGroup[] memory groups) {
        PackCampaign.Asset[] memory assets = new PackCampaign.Asset[](1);
        assets[0] = PackCampaign.Asset(stock, 1e6);
        groups = new PackCampaign.FundingGroup[](1);
        groups[0] = PackCampaign.FundingGroup(assets, 0, count);
    }

    function testTwoPoolTypesOnboardAnOrdinarySellerAndSettleWithinRequestBudget() external {
        vm.prank(SELLER);
        uint256 id = group.createSeries("New seller");
        vm.prank(SELLER);
        GroupPack edition = GroupPack(group.createEdition(id, 1, SeriesRandomness(address(vrf)),
            1e6, 2, uint64(block.timestamp + 1 hours), true));
        vm.prank(SELLER);
        SinglePack pool = SinglePack(single.createPool(SeriesRandomness(address(vrf)), 1e6));
        assert(vrf.campaigns(address(edition)) && vrf.campaigns(address(pool)));
        vm.prank(SELLER);
        stock.approve(address(edition), 2e6);
        vm.prank(SELLER);
        stock.approve(address(pool), 2e6);
        vm.prank(SELLER);
        edition.fundLots(inventory(2), 0, true);
        vm.prank(SELLER);
        pool.fund(inventory(2), 0, true);
        vm.prank(BUYER);
        cash.approve(address(edition), 1e6);
        vm.prank(OTHER_BUYER);
        cash.approve(address(edition), 1e6);
        (bytes32 terms,,) = edition.commitTerms();
        vm.prank(BUYER);
        edition.commitWithTerms(terms);
        vm.prank(OTHER_BUYER);
        edition.commitWithTerms(terms);
        edition.requestDraw();
        coordinator.fulfill(vrf, 1, 11);
        vrf.publish(1);
        edition.allocate();
        vm.prank(BUYER);
        edition.claim(false);
        assert(stock.balanceOf(BUYER) == 1e6);
        vm.prank(BUYER);
        cash.approve(address(pool), 2e6);
        vm.prank(BUYER);
        pool.buy();
        coordinator.fulfill(vrf, 2, 22);
        vrf.publish(2);
        pool.allocateNext();
        vm.prank(BUYER);
        pool.claim(0, false);
        uint256 before = cash.balanceOf(BUYER);
        vm.expectRevert(ManagedPackVRF.RequestBudgetExhausted.selector);
        vm.prank(BUYER);
        pool.buy();
        assert(cash.balanceOf(BUYER) == before && pool.orderCount() == 1 && vrf.remainingRequests() == 0);
        vm.prank(SELLER);
        GroupPack nextEdition = GroupPack(group.createEdition(id, 2, SeriesRandomness(address(vrf)),
            1e6, 2, uint64(block.timestamp + 1 hours), true));
        vm.prank(SELLER);
        stock.approve(address(nextEdition), 2e6);
        vm.prank(SELLER);
        nextEdition.fundLots(inventory(2), 0, true);
        vm.prank(BUYER);
        cash.approve(address(nextEdition), 1e6);
        (bytes32 nextTerms,,) = nextEdition.commitTerms();
        vm.expectRevert(bytes4(keccak256("RequestBudgetExhausted()")));
        vm.prank(BUYER);
        nextEdition.commitWithTerms(nextTerms);
        assert(cash.balanceOf(BUYER) == before);
        vm.expectRevert(BasePackVRF.Unauthorized.selector);
        vm.prank(SELLER);
        vrf.increaseRequestBudget(1);
        vrf.increaseRequestBudget(1);
        vm.prank(BUYER);
        nextEdition.commitWithTerms(nextTerms);
        assert(cash.balanceOf(BUYER) == before - 1e6);
    }

    function testSellerCannotRegisterArbitraryConsumerOrChangeTheSharedAdapter() external {
        vm.expectRevert(BasePackVRF.Unauthorized.selector);
        vm.prank(SELLER);
        vrf.registerCampaign(GroupPack(address(stock)));
        vm.expectRevert(PackSeries.Unauthorized.selector);
        vm.prank(SELLER);
        group.setManagedAdapter(SeriesRandomness(address(vrf)));
        vm.expectRevert(PackSeries.InvalidSeries.selector);
        group.setManagedAdapter(SeriesRandomness(address(vrf)));
    }
}
