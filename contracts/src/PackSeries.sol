// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PackCampaign, PackToken, PackRandomness} from "./GroupPack.sol";
import {sellerFeeRate} from "./SellerFee.sol";

interface SeriesRandomness is PackRandomness {
    function operator() external view returns (address);
    function campaigns(address campaign) external view returns (bool);
}

interface ManagedSeriesRandomness is SeriesRandomness {
    function groupFactory() external view returns (address);
    function remainingRequests() external view returns (uint32);
    function registerCampaign(PackCampaign campaign) external;
}

contract SeriesPack is PackCampaign {
    error RequestBudgetExhausted();
    bool private immutable managedRandomness;

    constructor(PackToken cash_, SeriesRandomness adapter, uint128 price, uint16 slots, uint64 cutoff,
        address owner, bool reduced, address recipient, bool managed)
        PackCampaign(cash_, adapter, price, slots, cutoff, owner, 2, reduced ? 1 : 0, recipient)
    {
        managedRandomness = managed;
    }

    function validateOpening() internal view override {
        if (!SeriesRandomness(address(randomness)).campaigns(address(this))) revert InvalidConfiguration();
    }

    function validateCommit() internal view override {
        if (managedRandomness && ManagedSeriesRandomness(address(randomness)).remainingRequests() == 0)
            revert RequestBudgetExhausted();
    }
}

contract PackSeries {
    bool public constant SUPPORTS_DEX_ONLY = true;
    bool public constant SUPPORTS_TIMEOUT_REFUNDS = true;
    struct Series {
        address owner;
        uint64 editions;
        string title;
    }

    error InvalidSeries();
    error Unauthorized();
    error UnexpectedEdition();

    event SeriesCreated(uint256 indexed seriesId, address indexed owner, string title);
    event EditionCreated(uint256 indexed seriesId, uint64 indexed edition, address indexed campaign);
    event ManagedAdapterSet(address indexed adapter);

    PackToken public immutable cash;
    address public immutable curator;
    address public immutable platformFeeRecipient;
    uint16 public immutable sellerFeeBps;
    mapping(address => bool) public adapters;
    SeriesRandomness public managedAdapter;
    uint256 public seriesCount;
    mapping(uint256 => Series) public series;
    mapping(uint256 => mapping(uint64 => address)) public campaignAt;

    constructor(PackToken cash_, address recipient) {
        if (address(cash_).code.length == 0) revert InvalidSeries();
        cash = cash_;
        curator = msg.sender;
        platformFeeRecipient = recipient;
        sellerFeeBps = sellerFeeRate(recipient);
    }

    function approveAdapter(SeriesRandomness adapter) external {
        if (msg.sender != curator) revert Unauthorized();
        if (address(adapter).code.length == 0 || adapter.operator() == address(0)) revert InvalidSeries();
        adapter.fulfilledAt(0);
        adapters[address(adapter)] = true;
    }

    function setManagedAdapter(SeriesRandomness adapter) external {
        if (msg.sender != curator) revert Unauthorized();
        if (address(managedAdapter) != address(0) || address(adapter).code.length == 0 ||
            ManagedSeriesRandomness(address(adapter)).groupFactory() != address(this)) revert InvalidSeries();
        adapter.fulfilledAt(0);
        adapters[address(adapter)] = true;
        managedAdapter = adapter;
        emit ManagedAdapterSet(address(adapter));
    }

    function createSeries(string calldata title) external returns (uint256 seriesId) {
        if (bytes(title).length == 0 || bytes(title).length > 64) revert InvalidSeries();
        seriesId = ++seriesCount;
        series[seriesId] = Series(msg.sender, 0, title);
        emit SeriesCreated(seriesId, msg.sender, title);
    }

    function createEdition(uint256 seriesId, uint64 edition, SeriesRandomness adapter,
        uint128 price, uint16 slots, uint64 cutoff, bool reduced) external returns (address campaign)
    {
        Series storage entry = series[seriesId];
        bool managed = address(adapter) != address(0) && adapter == managedAdapter;
        if (entry.owner != msg.sender || !adapters[address(adapter)] ||
            (!managed && adapter.operator() != msg.sender)) revert Unauthorized();
        if (edition != entry.editions + 1) revert UnexpectedEdition();
        campaign = address(new SeriesPack(cash, adapter, price, slots, cutoff, msg.sender, reduced, platformFeeRecipient, managed));
        if (managed) ManagedSeriesRandomness(address(adapter)).registerCampaign(PackCampaign(campaign));
        campaignAt[seriesId][edition] = campaign;
        entry.editions = edition;
        emit EditionCreated(seriesId, edition, campaign);
    }
}
