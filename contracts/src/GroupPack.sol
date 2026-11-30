// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {SellerFee} from "./SellerFee.sol";

interface PackToken {
    function balanceOf(address owner) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface PackRandomness {
    function requestRandomness() external returns (uint256 requestId);
    function fulfilledAt(uint256 requestId) external view returns (uint64);
}

/// One campaign. Asset addresses and the randomness adapter must be vetted before deployment.
abstract contract PackCampaign is SellerFee {
    enum State { Draft, Open, Sealed, AwaitingRandomness, RandomnessReady, Allocated, Cancelled }

    struct Lot {
        PackToken stock;
        uint128 amount;
        uint128 buyback;
        bool assigned;
        bool recoverable;
        bool released;
    }

    struct Asset {
        PackToken token;
        uint128 amount;
    }

    struct FundingGroup {
        Asset[] assets;
        uint128 buyback;
        uint16 count;
    }

    error InvalidConfiguration();
    error WrongState();
    error WrongTime();
    error Unauthorized();
    error AlreadyCommitted();
    error NothingToClaim();
    error TokenTransferFailed();
    error ReentrantCall();
    error UnexpectedLotCount(uint256 expected, uint256 actual);
    error IncompatibleCommitTerms();

    event LotFunded(uint256 indexed lot, address indexed stock, uint256 amount, uint256 buyback);
    event BasketFunded(uint256 indexed lot, Asset[] assets, uint256 buyback);
    event Opened(uint256 lotCount, uint256 buybackReserve);
    event CommitTermsFrozen(bytes32 indexed termsHash, uint128 minimumBuyback);
    event Committed(address indexed buyer, uint256 count);
    event RandomnessRequested(uint256 indexed requestId);
    event RandomnessReceived(uint256 indexed requestId, uint256 seed);
    event Assigned(address indexed buyer, uint256 indexed lot);
    event Claimed(address indexed buyer, uint256 indexed lot, bool soldBack);
    event Cancelled();
    event Refunded(address indexed buyer, uint256 amount);
    event LotRecovered(uint256 indexed lot);

    PackToken public immutable cash;
    uint256 public constant BUYBACK_WINDOW = 30 minutes;
    uint64 public constant RANDOMNESS_TIMEOUT = 1 days;
    uint8 public immutable TERMS_VERSION;
    uint8 public immutable RESERVE_POLICY;
    uint256 public constant MAX_BASKET_ASSETS = 4;
    bool public constant SUPPORTS_DEX_ONLY = true;
    uint256 public constant MAX_FUNDING_LOTS = 80;
    uint256 public constant MAX_FUNDING_ASSETS = 80;
    uint256 private constant MAX_LOTS = 100;
    PackRandomness public immutable randomness;
    address public immutable sponsor;
    uint128 public immutable packPrice;
    uint16 public immutable threshold;
    uint64 public immutable deadline;
    State public state;
    uint256 public requestId;
    uint64 public randomnessDeadline;
    uint256 public seed;
    bytes32 public rosterHash;
    uint256 public refundLiability;
    uint256 public buybackLiability;
    uint256 public buybackUntil;
    uint256 public reserveRequired;
    bool private entered;
    Lot[] public lots;
    address[] private buyers;
    mapping(address => bool) public committed;
    mapping(address => bool) public claimed;
    mapping(address => uint256) public assignment;
    mapping(uint256 => Asset[]) private basketExtras;
    bytes32 private frozenTermsHash;
    uint128 private minimumBuyback;
    Asset[] private minimumHoldings;

    constructor(PackToken cash_, PackRandomness randomness_, uint128 price_, uint16 threshold_, uint64 deadline_,
        address sponsor_, uint8 version_, uint8 reservePolicy_, address recipient_) SellerFee(recipient_, price_) {
        if (address(cash_).code.length == 0 || address(randomness_).code.length == 0 ||
            price_ == 0 || threshold_ < 2 || threshold_ > MAX_LOTS || deadline_ <= block.timestamp) {
            revert InvalidConfiguration();
        }
        cash = cash_;
        randomness_.fulfilledAt(0);
        randomness = randomness_;
        sponsor = sponsor_;
        TERMS_VERSION = version_;
        RESERVE_POLICY = reservePolicy_;
        packPrice = price_;
        threshold = threshold_;
        deadline = deadline_;
    }

    modifier onlySponsor() {
        if (msg.sender != sponsor) revert Unauthorized();
        _;
    }

    modifier nonReentrant() {
        if (entered) revert ReentrantCall();
        entered = true;
        _;
        entered = false;
    }

    function lotCount() external view returns (uint256) { return lots.length; }
    function committedCount() external view returns (uint256) { return buyers.length; }
    function buyerAt(uint256 index) external view returns (address) { return buyers[index]; }

    function commitTerms() external view returns (bytes32, uint128, Asset[] memory) {
        return (frozenTermsHash, minimumBuyback, minimumHoldings);
    }

    function drawHash() external view returns (bytes32) {
        return keccak256(abi.encode(frozenTermsHash, rosterHash, requestId, seed));
    }

    function fundLot(PackToken stock, uint128 amount, uint128 buyback) external onlySponsor nonReentrant {
        checkDraft();
        checkFunding(1);
        fundAsset(stock, amount);
        reserveRequired += buyback;
        appendLot(stock, amount, buyback);
    }

    function fundBasket(Asset[] calldata assets, uint128 buyback) external onlySponsor nonReentrant {
        checkDraft();
        if (assets.length < 2) revert InvalidConfiguration();
        fundGroup(assets, buyback, 1);
    }

    /// Appends a bounded batch at a known inventory position. The final batch may also open the round.
    function fundLots(FundingGroup[] calldata groups, uint256 expectedLotCount, bool openRound)
        external onlySponsor nonReentrant
    {
        checkDraft();
        uint256 length = lots.length;
        if (length != expectedLotCount) revert UnexpectedLotCount(expectedLotCount, length);
        if (groups.length > MAX_FUNDING_LOTS || (groups.length == 0 && !openRound)) revert InvalidConfiguration();
        uint256 count;
        uint256 assetCount;
        for (uint256 i; i < groups.length; ++i) {
            FundingGroup calldata group = groups[i];
            count += group.count;
            assetCount += group.count * group.assets.length;
            if (count > MAX_FUNDING_LOTS || assetCount > MAX_FUNDING_ASSETS) revert InvalidConfiguration();
            fundGroup(group.assets, group.buyback, group.count);
        }
        if (openRound) openFunded();
    }

    function fundGroup(Asset[] calldata assets, uint128 buyback, uint256 count) private {
        checkFunding(count);
        uint256 length = assets.length;
        if (length == 0 || length > MAX_BASKET_ASSETS) revert InvalidConfiguration();
        for (uint256 i; i < length; ++i) {
            Asset calldata asset = assets[i];
            for (uint256 j; j < i; ++j) {
                if (assets[j].token == asset.token) revert InvalidConfiguration();
            }
            fundAsset(asset.token, uint256(asset.amount) * count);
        }
        reserveRequired += uint256(buyback) * count;
        for (uint256 i; i < count; ++i) {
            uint256 index = lots.length;
            appendLot(assets[0].token, assets[0].amount, buyback);
            if (length == 1) continue;
            for (uint256 j = 1; j < length; ++j) basketExtras[index].push(assets[j]);
            emit BasketFunded(index, assets, buyback);
        }
    }

    /// Complete inventory of a lot, in deposit order. The legacy lots getter exposes its first asset.
    function lotAssets(uint256 index) public view returns (Asset[] memory assets) {
        Lot storage lot = lots[index];
        Asset[] storage extras = basketExtras[index];
        assets = new Asset[](1 + extras.length);
        assets[0] = Asset(lot.stock, lot.amount);
        for (uint256 i; i < extras.length; ++i) assets[i + 1] = extras[i];
    }

    function checkDraft() private view {
        if (state != State.Draft) revert WrongState();
        if (block.timestamp >= deadline) revert WrongTime();
    }

    function checkFunding(uint256 count) private view {
        if (count == 0 || lots.length + count > MAX_LOTS) revert InvalidConfiguration();
    }

    function appendLot(PackToken stock, uint128 amount, uint128 buyback) private {
        emit LotFunded(lots.length, address(stock), amount, buyback);
        lots.push(Lot(stock, amount, buyback, false, false, false));
    }

    function fundAsset(PackToken stock, uint256 amount) private {
        if (address(stock).code.length == 0 || stock == cash || amount == 0) revert InvalidConfiguration();
        pullExact(stock, msg.sender, amount);
    }

    function open() external onlySponsor nonReentrant {
        checkDraft();
        openFunded();
    }

    function openFunded() private {
        if (lots.length < threshold) revert InvalidConfiguration();
        validateOpening();
        freezeCommitTerms();
        if (RESERVE_POLICY == 1) reserveRequired = largestBids();
        if (reserveRequired != 0) pullExact(cash, msg.sender, reserveRequired);
        buybackLiability = reserveRequired;
        state = State.Open;
        emit Opened(lots.length, reserveRequired);
    }

    function validateOpening() internal view virtual {}
    function validateCommit() internal view virtual {}

    function largestBids() private view returns (uint256 total) {
        uint128[] memory top = new uint128[](threshold);
        for (uint256 i; i < lots.length; ++i) {
            uint128 bid = lots[i].buyback;
            uint256 j = top.length - 1;
            if (bid <= top[j]) continue;
            while (j > 0 && bid > top[j - 1]) {
                top[j] = top[j - 1];
                --j;
            }
            top[j] = bid;
        }
        for (uint256 i; i < top.length; ++i) total += top[i];
    }

    function freezeCommitTerms() private {
        Asset[] memory core = lotAssets(0);
        uint128 floor = lots[0].buyback;
        bytes32 inventoryHash = keccak256(abi.encode(bytes32(0), floor, core));
        for (uint256 i = 1; i < lots.length; ++i) {
            Asset[] memory assets = lotAssets(i);
            uint128 bid = lots[i].buyback;
            inventoryHash = keccak256(abi.encode(inventoryHash, bid, assets));
            if (bid < floor) floor = bid;
            for (uint256 j; j < core.length; ++j) {
                if (core[j].amount == 0) continue;
                uint128 amount = quantityOf(assets, core[j].token);
                if (amount < core[j].amount) core[j].amount = amount;
            }
        }
        for (uint256 i; i < core.length; ++i) {
            if (core[i].amount != 0) minimumHoldings.push(core[i]);
        }
        minimumBuyback = floor;
        frozenTermsHash = keccak256(abi.encode(
            TERMS_VERSION, block.chainid, address(this), address(cash), address(randomness),
            packPrice, threshold, deadline, BUYBACK_WINDOW, inventoryHash
        ));
        if (TERMS_VERSION == 2) frozenTermsHash = keccak256(abi.encode(frozenTermsHash, RESERVE_POLICY));
        emit CommitTermsFrozen(frozenTermsHash, floor);
    }

    function quantityOf(Asset[] memory assets, PackToken token) private pure returns (uint128) {
        for (uint256 i; i < assets.length; ++i) {
            if (assets[i].token == token) return assets[i].amount;
        }
        return 0;
    }

    function commit() external nonReentrant {
        checkCommit();
        takeCommit();
    }

    function commitWithTerms(bytes32 termsHash) external nonReentrant {
        checkCommit();
        if (termsHash != frozenTermsHash) revert IncompatibleCommitTerms();
        takeCommit();
    }

    function checkCommit() private view {
        if (state != State.Open) revert WrongState();
        if (block.timestamp >= deadline) revert WrongTime();
        if (committed[msg.sender]) revert AlreadyCommitted();
        validateCommit();
    }

    function takeCommit() private {
        pullExact(cash, msg.sender, packPrice);
        committed[msg.sender] = true;
        buyers.push(msg.sender);
        refundLiability += packPrice;
        if (buyers.length == threshold) {
            randomnessDeadline = uint64(block.timestamp + RANDOMNESS_TIMEOUT);
            state = State.Sealed;
        }
        emit Committed(msg.sender, buyers.length);
    }

    function cancelExpired() external {
        cancel();
    }

    function cancel() private {
        if (state == State.Open || state == State.Draft) {
            if (block.timestamp < deadline) revert WrongTime();
        } else if (!randomnessExpired()) revert WrongState();
        state = State.Cancelled;
        buybackLiability = 0;
        emit Cancelled();
    }

    function randomnessExpired() public view returns (bool) {
        if ((state != State.Sealed && state != State.AwaitingRandomness) || block.timestamp < randomnessDeadline)
            return false;
        if (state == State.Sealed) return true;
        uint64 received = randomness.fulfilledAt(requestId);
        return received == 0 || received >= randomnessDeadline;
    }

    function requestDraw() external nonReentrant {
        if (state != State.Sealed) revert WrongState();
        if (block.timestamp >= randomnessDeadline) revert WrongTime();
        state = State.AwaitingRandomness;
        requestId = randomness.requestRandomness();
        emit RandomnessRequested(requestId);
    }

    function recordRandomness(uint256 id, uint256 word) external {
        if (msg.sender != address(randomness)) revert Unauthorized();
        if (state != State.AwaitingRandomness || id != requestId) revert WrongState();
        uint64 received = randomness.fulfilledAt(id);
        if (received == 0 || received >= randomnessDeadline) revert WrongTime();
        seed = word;
        state = State.RandomnessReady;
        emit RandomnessReceived(id, word);
    }

    function allocate() external {
        if (state != State.RandomnessReady) revert WrongState();
        state = State.Allocated;
        refundLiability = 0;
        buybackUntil = block.timestamp + BUYBACK_WINDOW;

        uint256[] memory pool = new uint256[](lots.length);
        uint256 reserved;
        bytes32 orderedBuyers;
        for (uint256 i; i < pool.length; ++i) pool[i] = i;
        for (uint256 i; i < buyers.length; ++i) {
            uint256 next = i + randomOffset(i, pool.length - i);
            uint256 index = pool[next];
            pool[next] = pool[i];
            Lot storage lot = lots[index];
            lot.assigned = true;
            reserved += lot.buyback;
            address buyer = buyers[i];
            orderedBuyers = keccak256(abi.encode(orderedBuyers, buyer));
            assignment[buyer] = index + 1;
            emit Assigned(buyer, index);
        }
        rosterHash = orderedBuyers;
        buybackLiability = reserved;
        accrueSellerFee(buyers.length);
    }

    function claim(bool sellBack) external nonReentrant {
        if (state != State.Allocated) revert WrongState();
        uint256 slot = assignment[msg.sender];
        if (slot == 0 || claimed[msg.sender]) revert NothingToClaim();
        claimed[msg.sender] = true;
        Lot storage lot = lots[slot - 1];
        if (sellBack) {
            payBuyback(lot);
        } else {
            lot.released = true;
            sendLot(slot - 1, lot, msg.sender);
        }
        emit Claimed(msg.sender, slot - 1, sellBack);
    }

    function sellClaimed() external nonReentrant {
        if (state != State.Allocated) revert WrongState();
        if (block.timestamp >= buybackUntil) revert WrongTime();
        uint256 slot = assignment[msg.sender];
        if (slot == 0 || !claimed[msg.sender]) revert NothingToClaim();
        Lot storage lot = lots[slot - 1];
        if (!lot.released || lot.recoverable) revert NothingToClaim();
        lot.released = false;
        pullExact(lot.stock, msg.sender, lot.amount);
        Asset[] storage extras = basketExtras[slot - 1];
        for (uint256 i; i < extras.length; ++i) {
            pullExact(extras[i].token, msg.sender, extras[i].amount);
        }
        payBuyback(lot);
        emit Claimed(msg.sender, slot - 1, true);
    }

    function payBuyback(Lot storage lot) private {
        if (lot.buyback == 0) revert InvalidConfiguration();
        if (block.timestamp >= buybackUntil) revert WrongTime();
        lot.recoverable = true;
        buybackLiability -= lot.buyback;
        push(cash, msg.sender, lot.buyback);
    }

    function refund() external nonReentrant {
        if ((state == State.Open && block.timestamp >= deadline) || randomnessExpired()) cancel();
        if (state != State.Cancelled) revert WrongState();
        if (!committed[msg.sender] || claimed[msg.sender]) revert NothingToClaim();
        claimed[msg.sender] = true;
        refundLiability -= packPrice;
        push(cash, msg.sender, packPrice);
        emit Refunded(msg.sender, packPrice);
    }

    function recoverLot(uint256 index) external nonReentrant {
        if (state != State.Allocated && state != State.Cancelled) revert WrongState();
        if (!recover(index)) revert NothingToClaim();
    }

    function recoverInventory(uint256 start, uint256 stop) external nonReentrant returns (uint256 returned) {
        if (state != State.Allocated && state != State.Cancelled) revert WrongState();
        if (start >= stop || stop > lots.length || stop - start > 20) revert InvalidConfiguration();
        for (uint256 i = start; i < stop; ++i) if (recover(i)) ++returned;
    }

    function recover(uint256 index) private returns (bool) {
        Lot storage lot = lots[index];
        if (lot.released || (lot.assigned && !lot.recoverable)) return false;
        lot.released = true;
        sendLot(index, lot, sponsor);
        emit LotRecovered(index);
        return true;
    }

    function sendLot(uint256 index, Lot storage lot, address to) private {
        push(lot.stock, to, lot.amount);
        Asset[] storage extras = basketExtras[index];
        for (uint256 i; i < extras.length; ++i) {
            push(extras[i].token, to, extras[i].amount);
        }
    }

    function withdrawFreeCash() external onlySponsor nonReentrant {
        if (state != State.Allocated && state != State.Cancelled) revert WrongState();
        if (state == State.Allocated && block.timestamp >= buybackUntil) buybackLiability = 0;
        uint256 free = cash.balanceOf(address(this)) - refundLiability - buybackLiability - platformFeesAccrued;
        if (free == 0) revert NothingToClaim();
        push(cash, sponsor, free);
    }

    function withdrawPlatformFees() external nonReentrant {
        push(cash, platformFeeRecipient, takePlatformFees());
    }

    function randomOffset(uint256 ticket, uint256 size) private view returns (uint256) {
        uint256 minimum = addmod(type(uint256).max, 1, size);
        uint256 attempt;
        uint256 word;
        do {
            word = uint256(keccak256(abi.encode(seed, address(this), requestId, ticket, attempt)));
            ++attempt;
        } while (word < minimum);
        return word % size;
    }

    function pullExact(PackToken token, address from, uint256 amount) private {
        uint256 before = token.balanceOf(address(this));
        callTransfer(token, abi.encodeCall(token.transferFrom, (from, address(this), amount)));
        if (token.balanceOf(address(this)) - before != amount) revert TokenTransferFailed();
    }

    function push(PackToken token, address to, uint256 amount) private {
        uint256 before = token.balanceOf(to);
        callTransfer(token, abi.encodeCall(token.transfer, (to, amount)));
        if (token.balanceOf(to) - before != amount) revert TokenTransferFailed();
    }

    function callTransfer(PackToken token, bytes memory data) private {
        (bool ok, bytes memory result) = address(token).call(data);
        if (!ok || (result.length != 0 && (result.length != 32 || !abi.decode(result, (bool))))) {
            revert TokenTransferFailed();
        }
    }
}

contract GroupPack is PackCampaign {
    constructor(PackToken cash_, PackRandomness randomness_, uint128 price_, uint16 threshold_, uint64 deadline_)
        PackCampaign(cash_, randomness_, price_, threshold_, deadline_, msg.sender, 1, 0, address(0)) {}
}

contract FeeGroupPack is PackCampaign {
    constructor(PackToken cash_, PackRandomness randomness_, uint128 price_, uint16 threshold_, uint64 deadline_, address recipient)
        PackCampaign(cash_, randomness_, price_, threshold_, deadline_, msg.sender, 1, 0, recipient) {}
}
