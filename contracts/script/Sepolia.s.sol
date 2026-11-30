// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {GroupPack, PackCampaign, PackToken} from "../src/GroupPack.sol";
import {BasePackVRF, PackVRFCoordinator} from "../src/BasePackVRF.sol";
import {SepoliaStock} from "../src/SepoliaStock.sol";

interface SepoliaVm {
    function envAddress(string calldata name) external view returns (address);
    function envUint(string calldata name) external view returns (uint256);
    function envOr(string calldata name, uint256 defaultValue) external view returns (uint256);
    function startBroadcast(address signer) external;
    function stopBroadcast() external;
}

interface SepoliaERC20 is PackToken {
    function approve(address spender, uint256 amount) external returns (bool);
}

interface SubscriptionReader {
    function getSubscription(uint256 id) external view returns (
        uint96 linkBalance, uint96 nativeBalance, uint64 requests, address owner, address[] memory consumers
    );
}

contract SepoliaCampaign {
    SepoliaVm private constant vm = SepoliaVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant COORDINATOR = 0x5C210eF41CD1a72de73bF76eC39637bB0d3d7BEE;
    address private constant USDC = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;
    bytes32 private constant KEY_HASH = 0x9e1344a1247c8a1785d0a4681a27152bffdb43666ae5bf7d14d24a5efd44bf71;

    function run() external returns (address adapter, address campaign, address apple, address nvidia) {
        require(block.chainid == 84532, "Base Sepolia required");
        address sponsor = vm.envAddress("PACKS_SPONSOR");
        uint256 id = vm.envUint("VRF_SUBSCRIPTION_ID");
        uint256 price = vm.envOr("PACKS_PRICE_USDC_RAW", uint256(1e6));
        uint256 threshold = vm.envOr("PACKS_THRESHOLD", uint256(2));
        require(price > 0 && price <= type(uint128).max && threshold >= 2 && threshold <= 100, "Invalid listing terms");
        (,,, address owner,) = SubscriptionReader(COORDINATOR).getSubscription(id);
        require(owner != address(0), "Unknown subscription");
        vm.startBroadcast(sponsor);
        BasePackVRF vrf = new BasePackVRF(PackVRFCoordinator(COORDINATOR), KEY_HASH, id, 3, false);
        GroupPack pack = new GroupPack(PackToken(USDC), vrf, uint128(price), uint16(threshold), uint64(block.timestamp + 2 days));
        SepoliaStock appleToken = new SepoliaStock("testAAPL", 35e6);
        SepoliaStock nvidiaToken = new SepoliaStock("testNVDA", 15e6);
        vrf.registerCampaign(pack);
        vm.stopBroadcast();
        return (address(vrf), address(pack), address(appleToken), address(nvidiaToken));
    }

    function fund() external {
        require(block.chainid == 84532, "Base Sepolia required");
        GroupPack pack = GroupPack(vm.envAddress("PACKS_CAMPAIGN"));
        address sponsor = vm.envAddress("PACKS_SPONSOR");
        PackToken apple = PackToken(vm.envAddress("PACKS_TEST_APPLE"));
        PackToken nvidia = PackToken(vm.envAddress("PACKS_TEST_NVIDIA"));
        require(sponsor == pack.sponsor() && address(pack.cash()) == USDC, "Wrong campaign");
        checkSubscription(pack);
        if (pack.state() == PackCampaign.State.Open) return;
        require(pack.state() == PackCampaign.State.Draft && pack.lotCount() <= 3, "Unexpected campaign state");
        require(apple != nvidia, "Use distinct stock fixtures");

        PackToken[3] memory tokens = [apple, nvidia, apple];
        uint128[3] memory quantities = [uint128(15e6), 10e6, 20e6];
        uint128[3] memory bids = [uint128(600_000), 750_000, 900_000];
        uint256 funded = pack.lotCount();
        for (uint256 i; i < funded; ++i) {
            (PackToken token, uint128 quantity, uint128 bid,,,) = pack.lots(i);
            require(token == tokens[i] && quantity == quantities[i] && bid == bids[i], "Unexpected funded lot");
            PackCampaign.Asset[] memory assets = pack.lotAssets(i);
            require(assets.length == (i == 2 ? 2 : 1), "Unexpected composition");
            if (i == 2) require(assets[1].token == nvidia && assets[1].amount == 5e6, "Unexpected basket");
        }

        PackCampaign.FundingGroup[] memory groups = new PackCampaign.FundingGroup[](3 - funded);
        uint256 appleNeeded;
        uint256 nvidiaNeeded;
        for (uint256 i = funded; i < 3; ++i) {
            PackCampaign.Asset[] memory assets = new PackCampaign.Asset[](i == 2 ? 2 : 1);
            assets[0] = PackCampaign.Asset(tokens[i], quantities[i]);
            if (tokens[i] == apple) appleNeeded += quantities[i];
            else nvidiaNeeded += quantities[i];
            if (i == 2) {
                assets[1] = PackCampaign.Asset(nvidia, 5e6);
                nvidiaNeeded += 5e6;
            }
            groups[i - funded] = PackCampaign.FundingGroup(assets, bids[i], 1);
        }

        bool batched;
        try pack.MAX_FUNDING_LOTS() returns (uint256 limit) {
            batched = limit > 0 && limit >= groups.length;
        } catch {}
        uint256 reserve = uint256(bids[0]) + bids[1] + bids[2];
        vm.startBroadcast(sponsor);
        if (appleNeeded != 0) {
            require(SepoliaERC20(address(apple)).approve(address(pack), appleNeeded), "Stock approval failed");
        }
        if (nvidiaNeeded != 0) {
            require(SepoliaERC20(address(nvidia)).approve(address(pack), nvidiaNeeded), "Stock approval failed");
        }
        require(SepoliaERC20(USDC).approve(address(pack), reserve), "USDC approval failed");
        if (batched) {
            pack.fundLots(groups, funded, true);
        } else {
            for (uint256 i; i < groups.length; ++i) {
                PackCampaign.FundingGroup memory group = groups[i];
                if (group.assets.length == 1) {
                    pack.fundLot(group.assets[0].token, group.assets[0].amount, group.buyback);
                } else {
                    pack.fundBasket(group.assets, group.buyback);
                }
            }
            pack.open();
        }
        vm.stopBroadcast();
    }

    function checkSubscription(GroupPack pack) private view {
        BasePackVRF vrf = BasePackVRF(address(pack.randomness()));
        require(address(vrf.coordinator()) == COORDINATOR && vrf.keyHash() == KEY_HASH, "Wrong VRF settings");
        require(vrf.campaigns(address(pack)), "Register campaign first");
        (uint96 link, uint96 native,,, address[] memory consumers) =
            SubscriptionReader(COORDINATOR).getSubscription(vrf.subscriptionId());
        require(vrf.payInNative() ? native > 0 : link > 0, "Fund the subscription");
        for (uint256 i; i < consumers.length; ++i) if (consumers[i] == address(vrf)) return;
        revert("Add the VRF adapter as consumer");
    }
}
