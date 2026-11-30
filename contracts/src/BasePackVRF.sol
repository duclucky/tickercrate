// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {GroupPack, PackRandomness} from "./GroupPack.sol";

interface PackVRFCoordinator {
    struct RandomWordsRequest {
        bytes32 keyHash;
        uint256 subId;
        uint16 requestConfirmations;
        uint32 callbackGasLimit;
        uint32 numWords;
        bytes extraArgs;
    }

    function requestRandomWords(RandomWordsRequest calldata req) external returns (uint256);
}

/// Subscription-funded Chainlink VRF v2.5 adapter for an allowlisted campaign.
contract BasePackVRF is PackRandomness {
    bytes4 private constant EXTRA_ARGS_V1 = bytes4(keccak256("VRF ExtraArgsV1"));

    error InvalidConfiguration();
    error Unauthorized();
    error WordUnavailable();

    struct Draw {
        GroupPack campaign;
        bool ready;
        bool published;
        uint256 word;
    }

    PackVRFCoordinator public immutable coordinator;
    address public immutable operator;
    bytes32 public immutable keyHash;
    uint256 public immutable subscriptionId;
    uint16 public immutable confirmations;
    bool public immutable payInNative;
    mapping(address => bool) public campaigns;
    mapping(uint256 => Draw) public draws;
    mapping(uint256 => uint64) public fulfilledAt;

    constructor(PackVRFCoordinator coordinator_, bytes32 keyHash_, uint256 subId_, uint16 confirms_, bool native_) {
        if (address(coordinator_).code.length == 0 || keyHash_ == bytes32(0) || subId_ == 0 ||
            confirms_ < 3 || confirms_ > 200) revert InvalidConfiguration();
        coordinator = coordinator_;
        operator = msg.sender;
        keyHash = keyHash_;
        subscriptionId = subId_;
        confirmations = confirms_;
        payInNative = native_;
    }

    function registerCampaign(GroupPack campaign) external virtual {
        if (msg.sender != operator) revert Unauthorized();
        if (campaign.sponsor() != operator) revert InvalidConfiguration();
        register(campaign);
    }

    function register(GroupPack campaign) internal {
        if (address(campaign.randomness()) != address(this)) revert InvalidConfiguration();
        campaigns[address(campaign)] = true;
    }

    function requestRandomness() external returns (uint256 id) {
        if (!campaigns[msg.sender]) revert Unauthorized();
        reserveRequest();
        id = coordinator.requestRandomWords(PackVRFCoordinator.RandomWordsRequest({
            keyHash: keyHash,
            subId: subscriptionId,
            requestConfirmations: confirmations,
            callbackGasLimit: 100_000,
            numWords: 1,
            extraArgs: abi.encodeWithSelector(EXTRA_ARGS_V1, payInNative)
        }));
        if (address(draws[id].campaign) != address(0)) revert InvalidConfiguration();
        draws[id].campaign = GroupPack(msg.sender);
    }

    function reserveRequest() internal virtual {}

    function rawFulfillRandomWords(uint256 id, uint256[] calldata words) external {
        if (msg.sender != address(coordinator)) revert Unauthorized();
        Draw storage draw = draws[id];
        if (address(draw.campaign) == address(0) || words.length != 1 || draw.ready) return;
        draw.word = words[0];
        fulfilledAt[id] = uint64(block.timestamp);
        draw.ready = true;
    }

    function publish(uint256 id) external {
        Draw storage draw = draws[id];
        if (!draw.ready || draw.published) revert WordUnavailable();
        draw.published = true;
        draw.campaign.recordRandomness(id, draw.word);
    }
}

/// A shared subscription consumer for campaigns created by the two specified factories.
contract ManagedPackVRF is BasePackVRF {
    error RequestBudgetExhausted();
    event RequestBudgetIncreased(uint32 additional, uint32 remaining);

    address public immutable groupFactory;
    address public immutable singleFactory;
    uint32 public remainingRequests;

    constructor(PackVRFCoordinator coordinator_, bytes32 keyHash_, uint256 subId_, uint16 confirms_, bool native_,
        address groupFactory_, address singleFactory_, uint32 requestBudget)
        BasePackVRF(coordinator_, keyHash_, subId_, confirms_, native_)
    {
        if (groupFactory_.code.length == 0 || singleFactory_.code.length == 0 ||
            groupFactory_ == singleFactory_ || requestBudget == 0) revert InvalidConfiguration();
        groupFactory = groupFactory_;
        singleFactory = singleFactory_;
        remainingRequests = requestBudget;
    }

    function registerCampaign(GroupPack campaign) external override {
        if (msg.sender != groupFactory && msg.sender != singleFactory) revert Unauthorized();
        register(campaign);
    }

    function reserveRequest() internal override {
        if (remainingRequests == 0) revert RequestBudgetExhausted();
        --remainingRequests;
    }

    function increaseRequestBudget(uint32 additional) external {
        if (msg.sender != operator) revert Unauthorized();
        if (additional == 0) revert InvalidConfiguration();
        remainingRequests += additional;
        emit RequestBudgetIncreased(additional, remainingRequests);
    }
}
