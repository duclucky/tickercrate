// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PackCampaign, PackToken} from "./GroupPack.sol";
import {SeriesRandomness} from "./PackSeries.sol";
import {SellerFee} from "./SellerFee.sol";

contract SinglePack is SellerFee {
    enum State { Draft, Open, Closed }
    enum Outcome { Pending, AwaitingClaim, Stock, Cash, Refundable, Refunded }

    struct Lot {
        uint128 bid;
        bool assigned;
        bool recovered;
        bool returned;
        PackCampaign.Asset[] assets;
    }

    struct Order {
        address buyer;
        uint64 buybackUntil;
        Outcome outcome;
        bool ready;
        uint256 requestId;
        uint256 seed;
        uint256 lot;
    }

    error Unauthorized();
    error Unavailable();
    error InvalidFunding();
    error TransferFailed();

    event Bought(uint256 indexed order, address indexed buyer, uint256 indexed requestId);
    event Allocated(uint256 indexed order, uint256 indexed lot, uint64 buybackUntil);
    event Claimed(uint256 indexed order, Outcome outcome);
    event Closed();
    event Opened(uint256 inventory, uint256 reserve);
    event Recovered(uint256 indexed lot);
    event OrderExpired(uint256 indexed order);
    event Refunded(uint256 indexed order, address indexed buyer, uint256 amount);

    uint256 public constant WINDOW = 30 minutes;
    uint64 public constant RANDOMNESS_TIMEOUT = 1 days;
    uint256 public constant MAX_LOTS = 100;
    bool public constant SUPPORTS_DEX_ONLY = true;
    PackToken public immutable cash;
    SeriesRandomness public immutable randomness;
    uint128 public immutable price;
    address public immutable sponsor;
    State public state;
    uint256 public head;
    uint256 public undrawnReserve;
    uint256 public refundLiability;
    bool private entered;
    Lot[] private lots;
    Order[] private orders;
    uint256[] private available;
    uint256[] private allocatedOrders;
    mapping(uint256 => uint256) private requestOrders;
    mapping(uint256 => uint64) public randomnessDeadline;

    constructor(PackToken cash_, SeriesRandomness adapter, uint128 price_, address sponsor_, address recipient)
        SellerFee(recipient, price_) {
        if (address(cash_).code.length==0 || address(adapter).code.length==0 || price_==0 || sponsor_==address(0))
            revert InvalidFunding();
        cash=cash_;
        adapter.fulfilledAt(0);
        randomness=adapter;
        price=price_;
        sponsor=sponsor_;
    }

    modifier onlySponsor() {
        if (msg.sender!=sponsor) revert Unauthorized();
        _;
    }

    modifier guarded() {
        if (entered) revert Unavailable();
        entered=true;
        _;
        entered=false;
    }

    function lotCount() external view returns (uint256) { return lots.length; }
    function orderCount() external view returns (uint256) { return orders.length; }
    function forSale() public view returns (uint256) { return state==State.Open ? available.length-(orders.length-head) : 0; }
    function orderAt(uint256 index) external view returns (Order memory) { return orders[index]; }
    function lotAt(uint256 index) external view returns (Lot memory) { return lots[index]; }

    function fund(PackCampaign.FundingGroup[] calldata groups, uint256 start, bool open)
        external onlySponsor guarded
    {
        if (state!=State.Draft || start!=lots.length || groups.length>MAX_LOTS ||
            (groups.length==0 && !open)) revert InvalidFunding();
        uint256 entries;
        for (uint256 i; i<groups.length; ++i) {
            PackCampaign.FundingGroup calldata group=groups[i];
            uint256 legs=group.assets.length;
            if (group.count==0 || lots.length+group.count>MAX_LOTS || legs==0 || legs>4)
                revert InvalidFunding();
            entries+=legs*group.count;
            if (entries>80) revert InvalidFunding();
            for (uint256 j; j<legs; ++j) {
                PackCampaign.Asset calldata asset=group.assets[j];
                if (address(asset.token).code.length==0 || asset.token==cash || asset.amount==0)
                    revert InvalidFunding();
                for (uint256 k; k<j; ++k) if (group.assets[k].token==asset.token) revert InvalidFunding();
                pull(asset.token,sponsor,uint256(asset.amount)*group.count);
            }
            for (uint256 j; j<group.count; ++j) {
                available.push(lots.length);
                Lot storage lot=lots.push();
                lot.bid=group.buyback;
                for (uint256 k; k<legs; ++k) lot.assets.push(group.assets[k]);
            }
            undrawnReserve+=uint256(group.buyback)*group.count;
        }
        if (open) {
            if (lots.length==0 || !randomness.campaigns(address(this))) revert InvalidFunding();
            if (undrawnReserve!=0) pull(cash,sponsor,undrawnReserve);
            state=State.Open;
            emit Opened(lots.length,undrawnReserve);
        }
    }

    function buy() external guarded {
        if (state!=State.Open || forSale()==0) revert Unavailable();
        pull(cash,msg.sender,price);
        uint256 id=randomness.requestRandomness();
        if (requestOrders[id]!=0) revert Unavailable();
        uint256 index=orders.length;
        orders.push(Order(msg.sender,0,Outcome.Pending,false,id,0,0));
        randomnessDeadline[index]=uint64(block.timestamp+RANDOMNESS_TIMEOUT);
        requestOrders[id]=index+1;
        emit Bought(index,msg.sender,id);
    }

    function recordRandomness(uint256 id,uint256 seed) external {
        if (msg.sender!=address(randomness)) revert Unauthorized();
        uint256 entry=requestOrders[id];
        if (entry==0) revert Unavailable();
        Order storage order=orders[entry-1];
        uint64 received=randomness.fulfilledAt(id);
        if (order.outcome!=Outcome.Pending || order.ready || received==0 || received>=randomnessDeadline[entry-1])
            revert Unavailable();
        order.seed=seed;
        order.ready=true;
    }

    function allocateNext() external guarded returns (uint256 index,uint64 until) {
        if (head>=orders.length || !orders[head].ready) revert Unavailable();
        uint256 orderIndex=head++;
        Order storage order=orders[orderIndex];
        uint256 length=available.length;
        uint256 minimum=addmod(type(uint256).max,1,length);
        uint256 attempt;
        uint256 word;
        do {
            word=uint256(keccak256(abi.encode(order.seed,address(this),order.requestId,orderIndex,attempt++)));
        } while (word<minimum);
        uint256 offset=word%length;
        index=available[offset];
        available[offset]=available[length-1];
        available.pop();
        Lot storage lot=lots[index];
        lot.assigned=true;
        undrawnReserve-=lot.bid;
        until=lot.bid==0?0:uint64(block.timestamp+WINDOW);
        order.lot=index;
        order.buybackUntil=until;
        order.outcome=Outcome.AwaitingClaim;
        allocatedOrders.push(orderIndex);
        accrueSellerFee(1);
        emit Allocated(orderIndex,index,until);
    }

    function canExpireNext() public view returns (bool) {
        if (head>=orders.length || orders[head].ready || block.timestamp<randomnessDeadline[head]) return false;
        uint64 received=randomness.fulfilledAt(orders[head].requestId);
        return received==0 || received>=randomnessDeadline[head];
    }

    function expireNext() external guarded {
        markNextRefundable();
    }

    function markNextRefundable() private {
        if (!canExpireNext()) revert Unavailable();
        uint256 index=head++;
        orders[index].outcome=Outcome.Refundable;
        refundLiability+=price;
        emit OrderExpired(index);
    }

    function canRefund(uint256 index) external view returns (bool) {
        return index<orders.length && (orders[index].outcome==Outcome.Refundable || (index==head && canExpireNext()));
    }

    function refund(uint256 index) external guarded {
        Order storage order=orders[index];
        if (order.buyer!=msg.sender) revert Unauthorized();
        if (index==head) markNextRefundable();
        if (order.outcome!=Outcome.Refundable) revert Unavailable();
        order.outcome=Outcome.Refunded;
        refundLiability-=price;
        push(cash,msg.sender,price);
        emit Refunded(index,msg.sender,price);
    }

    function close() external onlySponsor guarded {
        if (state==State.Closed) revert Unavailable();
        state=State.Closed;
        emit Closed();
    }

    function claim(uint256 index,bool takeCash) external guarded {
        Order storage order=orders[index];
        if (order.buyer!=msg.sender) revert Unauthorized();
        if (order.outcome!=Outcome.AwaitingClaim) revert Unavailable();
        Lot storage lot=lots[order.lot];
        if (takeCash) {
            payCash(order,lot,index);
        } else {
            order.outcome=Outcome.Stock;
            sendStock(lot,msg.sender);
            emit Claimed(index,Outcome.Stock);
        }
    }

    function sellClaimed(uint256 index) external guarded {
        Order storage order=orders[index];
        if (order.buyer!=msg.sender) revert Unauthorized();
        if (order.outcome!=Outcome.Stock || block.timestamp>=order.buybackUntil) revert Unavailable();
        Lot storage lot=lots[order.lot];
        for (uint256 i; i<lot.assets.length; ++i) pull(lot.assets[i].token,msg.sender,lot.assets[i].amount);
        payCash(order,lot,index);
    }

    function payCash(Order storage order,Lot storage lot,uint256 index) private {
        if (lot.bid==0 || block.timestamp>=order.buybackUntil) revert Unavailable();
        order.outcome=Outcome.Cash;
        lot.returned=true;
        push(cash,msg.sender,lot.bid);
        emit Claimed(index,Outcome.Cash);
    }

    function recover(uint256 index) external onlySponsor guarded {
        Lot storage lot=lots[index];
        bool unsold=state==State.Closed && head==orders.length && !lot.assigned;
        if (lot.recovered || (!lot.returned && !unsold)) revert Unavailable();
        lot.recovered=true;
        sendStock(lot,sponsor);
        emit Recovered(index);
    }

    function requiredCash() public view returns (uint256 required) {
        if (state==State.Open || head!=orders.length) required=undrawnReserve;
        for (uint256 i; i<allocatedOrders.length; ++i) {
            Order storage order=orders[allocatedOrders[i]];
            if (order.outcome!=Outcome.Cash && block.timestamp<order.buybackUntil) required+=lots[order.lot].bid;
        }
    }

    function withdraw() external onlySponsor guarded {
        if (state!=State.Closed) revert Unavailable();
        uint256 amount=cash.balanceOf(address(this))-requiredCash()-platformFeesAccrued-pendingRefundReserve();
        if (amount==0) revert Unavailable();
        push(cash,sponsor,amount);
    }

    function pendingRefundReserve() public view returns (uint256) {
        return (orders.length-head)*price+refundLiability;
    }

    function pendingPlatformFees() public view returns (uint256) {
        return (orders.length-head)*sellerFeePerPack;
    }

    function withdrawPlatformFees() external guarded {
        push(cash,platformFeeRecipient,takePlatformFees());
    }

    function sendStock(Lot storage lot,address to) private {
        for (uint256 i; i<lot.assets.length; ++i) push(lot.assets[i].token,to,lot.assets[i].amount);
    }

    function pull(PackToken token,address from,uint256 amount) private {
        move(token,address(this),amount,abi.encodeCall(token.transferFrom,(from,address(this),amount)));
    }

    function push(PackToken token,address to,uint256 amount) private {
        move(token,to,amount,abi.encodeCall(token.transfer,(to,amount)));
    }

    function move(PackToken token,address to,uint256 amount,bytes memory data) private {
        uint256 before=token.balanceOf(to);
        (bool ok,bytes memory result)=address(token).call(data);
        if (!ok || (result.length!=0 && (result.length!=32 || !abi.decode(result,(bool)))) ||
            token.balanceOf(to)!=before+amount) revert TransferFailed();
    }
}
