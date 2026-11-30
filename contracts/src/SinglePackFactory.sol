// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PackCampaign, PackToken} from "./GroupPack.sol";
import {ManagedSeriesRandomness, PackSeries, SeriesRandomness} from "./PackSeries.sol";
import {SinglePack} from "./SinglePack.sol";
import {sellerFeeRate} from "./SellerFee.sol";

contract SinglePackFactory {
    bool public constant SUPPORTS_DEX_ONLY = true;
    bool public constant SUPPORTS_TIMEOUT_REFUNDS = true;
    error UnsupportedAdapter();
    event PoolCreated(address indexed pool, address indexed sponsor);

    PackSeries public immutable series;
    PackToken public immutable cash;
    address public immutable platformFeeRecipient;
    uint16 public immutable sellerFeeBps;
    address[] public pools;
    mapping(address => bool) public isPool;

    constructor(PackSeries series_) {
        series=series_;
        cash=series_.cash();
        try series_.platformFeeRecipient() returns (address recipient) {
            platformFeeRecipient=recipient;
            sellerFeeBps=sellerFeeRate(recipient);
        } catch {
            platformFeeRecipient=address(0);
            sellerFeeBps=0;
        }
    }

    function poolCount() external view returns (uint256) { return pools.length; }

    function createPool(SeriesRandomness adapter,uint128 price) external returns (address pool) {
        bool managed;
        try series.managedAdapter() returns (SeriesRandomness shared) {
            managed = address(adapter) != address(0) && adapter == shared;
        } catch {}
        if (!series.adapters(address(adapter)) || (!managed && adapter.operator()!=msg.sender)) revert UnsupportedAdapter();
        pool=address(new SinglePack(cash,adapter,price,msg.sender,platformFeeRecipient));
        if (managed) ManagedSeriesRandomness(address(adapter)).registerCampaign(PackCampaign(pool));
        pools.push(pool);
        isPool[pool]=true;
        emit PoolCreated(pool,msg.sender);
    }
}
