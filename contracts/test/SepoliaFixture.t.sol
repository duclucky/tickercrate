// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MockPackToken} from "./GroupPack.t.sol";
import {PackVRFCoordinator, BasePackVRF} from "../src/BasePackVRF.sol";

contract FixtureUsdc is MockPackToken {
    string public constant symbol = "USDC";
    uint8 public constant decimals = 6;
}

contract FixtureCoordinator is PackVRFCoordinator {
    address public consumer;
    uint96 public balance;
    uint64 public requests;

    function configure(address consumer_, uint96 balance_) external {
        consumer = consumer_;
        balance = balance_;
    }

    function getSubscription(uint256 id) external view returns (uint96, uint96, uint64, address, address[] memory) {
        require(id == 7);
        address[] memory consumers = new address[](1);
        consumers[0] = consumer;
        return (balance, 0, requests, address(this), consumers);
    }

    function requestRandomWords(RandomWordsRequest calldata request) external returns (uint256) {
        require(msg.sender == consumer && balance > 0 && request.subId == 7 && request.numWords == 1);
        return ++requests;
    }

    function fulfill(BasePackVRF adapter, uint256 id, uint256 word) external {
        uint256[] memory words = new uint256[](1);
        words[0] = word;
        adapter.rawFulfillRandomWords(id, words);
    }
}
