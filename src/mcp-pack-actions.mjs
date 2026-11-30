import { encodeFunctionData, erc20Abi, getAddress, parseAbi } from 'viem';
import { confirmedTermsHash } from './commit-terms.mjs';
import { micro } from './economics.mjs';
import { sepoliaUsdc } from './sepolia.mjs';

const groupAbi=parseAbi(['function commitWithTerms(bytes32 termsHash)','function claim(bool takeCash)']);
const singleAbi=parseAbi(['function buy()','function claim(uint256 index,bool takeCash)']);
const same=(a,b)=>a.toLowerCase()===b.toLowerCase();
const call=(to,abi,method,args=[])=>({to,method,data:encodeFunctionData({abi,functionName:method,args})});

function checkedTransactions(planned,wallet,action,approval) {
  const expected=approval&&planned.length===2?[approval,action]:[action];
  if (planned.length!==expected.length||expected.some(({to,data},i)=>
    !same(to,planned[i].to)||!same(data,planned[i].data)||BigInt(planned[i].value??0)!==0n))
    throw new Error('Transaction plan differs from the reviewed pack action.');
  return expected.map(({to,method,data})=>({from:wallet,to,data,value:'0x0',method}));
}

export function createPackActions({chain,single,origin}) {
  async function load(kind,pool,wallet) {
    const market=kind==='single'?single:chain;
    if (!market) throw new RangeError('This market type is unavailable.');
    const address=getAddress(pool), account=getAddress(wallet);
    const view=await market.snapshot(address,account);
    const reviewUrl=new URL(kind==='group'?'/?round='+address:'/single?pool='+address,origin).href;
    return {market,view,pool:address,wallet:account,reviewUrl};
  }

  function envelope(kind,context) {
    return {chainId:84532,kind,pool:context.pool,wallet:context.wallet,block:String(context.view.block),
      reviewUrl:context.reviewUrl,requiresWalletConfirmation:true,status:'prepared'};
  }

  async function prepareOpen({kind,pool,wallet,expectedPriceUsdc,expectedTermsHash}) {
    if (kind==='single'&&expectedTermsHash!==undefined) throw new RangeError('Only Group pools have a commitment terms hash.');
    const context=await load(kind,pool,wallet);
    const {market,view}=context;
    const price=micro(view.price);
    if (price!==micro(expectedPriceUsdc)) throw new RangeError('The pool price differs from the reviewed price. Review the current pool.');
    pool=context.pool;
    wallet=context.wallet;
    let planned, action, group;
    if (kind==='group') {
      if (view.status!=='Open'||view.committed) throw new RangeError('This wallet cannot commit to the Group pool at its current stage.');
      if (micro(view.balance)<price) throw new RangeError('Wallet balance is too low to commit to this Group pool.');
      const termsHash=confirmedTermsHash(view.commitTerms,expectedTermsHash);
      planned=await market.plan(pool,wallet,'commit',termsHash);
      action=call(pool,groupAbi,'commitWithTerms',[termsHash]);
      group={commitments:view.count,threshold:view.threshold,closesAt:new Date(view.deadline*1000).toISOString(),
        termsHash,minimumHoldings:view.commitTerms.minimumHoldings??[]};
    } else {
      planned=await market.plan(pool,wallet,{action:'buy'});
      action=call(pool,singleAbi,'buy');
    }
    const approval=call(sepoliaUsdc,erc20Abi,'approve',[pool,price]);
    return {...envelope(kind,context),action:kind==='group'?'commit':'buy',priceUsdc:view.price,paymentUsdc:view.price,
      paymentToken:sepoliaUsdc,...(group?{group}:{available:view.available}),
      nextAfterSignature:kind==='group'?'wait_for_threshold_and_vrf':'wait_for_vrf',
      transactions:checkedTransactions(planned,wallet,action,approval)};
  }

  async function prepareClaim({kind,pool,wallet,orderIndex}) {
    if (kind==='single'&&orderIndex===undefined) throw new RangeError('Provide the zero-based Single orderIndex to claim.');
    if (kind==='group'&&orderIndex!==undefined) throw new RangeError('A Group claim does not take an order index.');
    const context=await load(kind,pool,wallet);
    const {market,view}=context;
    pool=context.pool;
    wallet=context.wallet;
    const order=kind==='single'?view.orders.find(item=>item.index===orderIndex):null;
    const lot=kind==='group'?view.assignment:order?.lot;
    const eligible=kind==='group'?view.state===5&&!view.claimed:order?.outcome===1;
    if (!eligible||!lot) throw new RangeError('This wallet has no claimable stock pack for the selected pool or order.');
    const action=kind==='group'?call(pool,groupAbi,'claim',[false]):call(pool,singleAbi,'claim',[BigInt(orderIndex),false]);
    const planned=await (kind==='group'?market.plan(pool,wallet,'stock'):
      market.plan(pool,wallet,{action:'stock',index:orderIndex}));
    return {...envelope(kind,context),action:'claim_stock',paymentUsdc:'0',
      lotNumber:kind==='group'?lot.index:lot.index+1,...(order?{orderIndex}:{}),assets:lot.assets,
      transactions:checkedTransactions(planned,wallet,action)};
  }

  return {prepareOpen,prepareClaim};
}
