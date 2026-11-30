// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

function sellerFeeRate(address recipient) pure returns (uint16) {
    return recipient == address(0) ? 0 : 200;
}

abstract contract SellerFee {
    error NoPlatformFees();

    event PlatformFeesAccrued(uint256 amount);
    event PlatformFeesWithdrawn(address indexed recipient, uint256 amount);

    address public immutable platformFeeRecipient;
    uint16 public immutable sellerFeeBps;
    uint256 public immutable sellerFeePerPack;
    uint256 public platformFeesAccrued;

    constructor(address recipient, uint128 salePrice) {
        platformFeeRecipient = recipient;
        sellerFeeBps = sellerFeeRate(recipient);
        sellerFeePerPack = uint256(salePrice) * sellerFeeBps / 10_000;
    }

    function accrueSellerFee(uint256 sales) internal {
        uint256 amount = sellerFeePerPack * sales;
        if (amount == 0) return;
        platformFeesAccrued += amount;
        emit PlatformFeesAccrued(amount);
    }

    function takePlatformFees() internal returns (uint256 amount) {
        amount = platformFeesAccrued;
        if (amount == 0) revert NoPlatformFees();
        platformFeesAccrued = 0;
        emit PlatformFeesWithdrawn(platformFeeRecipient, amount);
    }
}
