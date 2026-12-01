import { readFileSync } from 'node:fs';
import { ContractFunctionRevertedError, ContractFunctionZeroDataError, decodeEventLog, encodeFunctionData, erc20Abi, formatUnits, getAddress, isAddress, parseAbi, parseEventLogs, zeroAddress } from 'viem';
import { evaluateListing } from './listing.mjs';
import { fundingBatches } from './funding.mjs';
import { money } from './economics.mjs';
import { openSepoliaClient } from './sepolia-rpc.mjs';
import { readManagedAdapter, readRequestBudget } from './managed-vrf.mjs';

const ABI=name=>JSON.parse(readFileSync(new URL('../contracts/out/'+name+'.sol/'+name+'.json',import.meta.url))).abi;
const same=(a,b)=>a.toLowerCase()===b.toLowerCase();
const Tx=(to,abi,functionName,args=[])=>({to,data:encodeFunctionData({abi,functionName,args})});
const subscriptionABI=parseAbi(['function getSubscription(uint256 id) view returns (uint96,uint96,uint64,address,address[])']);

export function createSinglePacks({client,factory,cash,listingAssets,localAdapter,allowedCoordinator,allowedKey,expectedSeries,confirmations=2,
  sellerFeeBps=0,supportsTimeoutRefunds=false}) {
  const factoryABI=ABI('SinglePackFactory'), packABI=ABI('SinglePack'), adapterABI=ABI('BasePackVRF'), seriesABI=ABI('PackSeries');
  const assets=new Map(listingAssets.map(item=>[item.address.toLowerCase(),item]));
  const call=(address,abi,functionName,args=[],blockNumber)=>client.readContract({address,abi,functionName,args,blockNumber});
  const fact=(method,args,block)=>call(factory,factoryABI,method,args,block);
  const pack=(pool,method,args,block)=>call(pool,packABI,method,args,block);
  const adapter=(target,method,args,block)=>call(target,adapterABI,method,args,block);
  const castOwner=address=>isAddress(address??'')?getAddress(address):zeroAddress;
  async function optionalFactory(method,fallback) {
    try { return await fact(method); }
    catch (error) {
      const missing=error.walk?.(cause=>cause instanceof ContractFunctionZeroDataError ||
        (cause instanceof ContractFunctionRevertedError && !cause.data &&
          (!cause.reason||cause.reason==='execution reverted')));
      if (!missing) throw error;
      return fallback;
    }
  }
  async function verifyFactory() {
    const [actualCash,series]=await Promise.all([fact('cash'),fact('series')]);
    if (!same(actualCash,cash)||(expectedSeries&&!same(series,expectedSeries))) throw new Error('Single-pack factory configuration mismatch.');
    managedAdapter=await readManagedAdapter(client,series);
    [sellerFeeBps,supportsTimeoutRefunds]=await Promise.all([
      optionalFactory('sellerFeeBps',0),optionalFactory('SUPPORTS_TIMEOUT_REFUNDS',false),
    ]);
  }
  let managedAdapter, indexedAt, indexedCount=0n, pools=[];
  async function list() {
    const head=await client.getBlockNumber({cacheTime:0});
    if (head<BigInt(confirmations)) return [];
    const block=await client.getBlock({blockNumber:head-BigInt(confirmations)});
    if (indexedAt?.hash===block.hash) return pools;
    const compatible=indexedAt&&indexedAt.number<block.number&&
      (await client.getBlock({blockNumber:indexedAt.number})).hash===indexedAt.hash;
    const start=compatible?indexedCount:0n;
    const count=await fact('poolCount',[],block.number);
    const result=compatible?pools.slice():[];
    for (let index=start;index<count;index+=32n) {
      const length=Number(count-index<32n?count-index:32n);
      const rows=await Promise.all(Array.from({length},async (_,i)=>{
        const address=await fact('pools',[index+BigInt(i)],block.number);
        const [sponsor,adapter]=await Promise.all(['sponsor','randomness'].map(method=>pack(address,method,[],block.number)));
        return {id:address.toLowerCase(),sponsor,adapter};
      }));
      result.push(...rows);
    }
    if ((await client.getBlock({blockNumber:block.number})).hash!==block.hash) throw new Error('Single-pack catalog changed during reads.');
    indexedAt=block;
    indexedCount=count;
    pools=result;
    return pools;
  }
  let marketCache, marketRefresh, marketExpires=0;
  async function readMarket() {
    const rows=await list();
    if (!rows.length) return {pools:rows,salePoolIds:[]};
    const block=await client.getBlockNumber({cacheTime:0});
    const onSale=[];
    for (let index=0;index<rows.length;index+=20) {
      const available=await Promise.all(rows.slice(index,index+20).map(async row=>
        await pack(row.id,'forSale',[],block)>0n?row:null));
      onSale.push(...available.filter(Boolean));
    }
    const remaining=managedAdapter&&onSale.some(row=>same(row.adapter,managedAdapter))
      ?await readRequestBudget(client,managedAdapter,block):null;
    return {pools:rows,salePoolIds:onSale.filter(row=>remaining!==0||!same(row.adapter,managedAdapter)).map(row=>row.id)};
  }
  async function market() {
    if (marketCache&&Date.now()<marketExpires) return marketCache;
    marketRefresh??=readMarket().then(result=>{
      marketCache=result;
      marketExpires=Date.now()+3_000;
      return result;
    }).finally(()=>{marketRefresh=undefined;});
    return marketRefresh;
  }
  async function checked(id,block) {
    const address=castOwner(id);
    if (address===zeroAddress||!await fact('isPool',[address],block)) throw new RangeError('Select a single-pack pool.');
    return address;
  }
  async function load(pool,block) {
    const read=(name,args)=>pack(pool,name,args,block);
    const [state,sponsor,price,source,lotCount,orderCount,head,available,required,balance,platformFee,pendingFee,refundReserve]=await Promise.all([
      ...['state','sponsor','price','randomness','lotCount','orderCount','head','forSale','requiredCash'].map(name=>read(name)),
      call(cash,erc20Abi,'balanceOf',[pool],block),
      sellerFeeBps?read('platformFeesAccrued'):0n,sellerFeeBps?read('pendingPlatformFees'):0n,
      supportsTimeoutRefunds?read('pendingRefundReserve'):null,
    ]);
    const lots=await Promise.all(Array.from({length:Number(lotCount)},(_,i)=>read('lotAt',[BigInt(i)])));
    const orders=await Promise.all(Array.from({length:Number(orderCount)},(_,i)=>read('orderAt',[BigInt(i)])));
    return {state,sponsor,price,source,head,available,required,balance,lots,orders,platformFee,pendingFee,refundReserve,
      free:balance-required-platformFee-(refundReserve??pendingFee)};
  }
  async function snapshot(id,wallet) {
    const account=castOwner(wallet);
    const block=await client.getBlock();
    const pool=await checked(id,block.number), d=await load(pool,block.number);
    const safe=d.lots.every(lot=>lot.assets.every(leg=>assets.has(leg.token.toLowerCase())));
    const displayLots=d.lots.map((lot,index)=>({index,bid:money(lot.bid),assigned:lot.assigned,recovered:lot.recovered,
      recoverable:!lot.recovered&&(lot.returned||(d.state===2&&d.head===BigInt(d.orders.length)&&!lot.assigned)),
      assets:lot.assets.map(leg=>{
        const token=assets.get(leg.token.toLowerCase());
        return {token:leg.token,amountRaw:String(leg.amount),symbol:token?.symbol??'Unlisted asset',
          quantity:token?formatUnits(leg.amount,token.decimals):String(leg.amount)};
      })}));
    const next=d.orders[Number(d.head)];
    const managedRandomness=!!managedAdapter&&same(d.source,managedAdapter);
    const remainingRequests=managedRandomness&&d.state===1?await readRequestBudget(client,managedAdapter,block.number):null;
    const [canExpire,randomnessDeadline]=next&&supportsTimeoutRefunds?await Promise.all([
      pack(pool,'canExpireNext',[],block.number),pack(pool,'randomnessDeadline',[d.head],block.number),
    ]):[false,0n];
    const ready=!!next&&(canExpire||next.ready||(await adapter(d.source,'draws',[next.requestId],block.number))[1]);
    const walletOrders=d.orders.flatMap((order,index)=>same(order.buyer,account)?[{
      index,requestId:String(order.requestId),outcome:order.outcome,until:Number(order.buybackUntil),
      randomnessReady:order.ready,
      active:[1,2].includes(order.outcome)&&BigInt(order.buybackUntil)>block.timestamp,
      canRefund:order.outcome===4||(order.outcome===0&&index===Number(d.head)&&canExpire),
      lot:[1,2,3].includes(order.outcome)?displayLots[Number(order.lot)]:null,
    }]:[]);
    return {id:pool.toLowerCase(),block:Number(block.number),timestamp:Number(block.timestamp),state:d.state,
      sponsor:d.sponsor,isSponsor:same(d.sponsor,account),price:money(d.price),safe,available:Number(d.available),
      sellerFeeBps,platformFee:money(d.platformFee),pendingPlatformFee:money(d.pendingFee),
      reserve:money(d.required),cash:money(d.balance),free:money(d.free),
      refundReserve:money(d.refundReserve??0n),
      pending:d.orders.length-Number(d.head),head:Number(d.head),sold:d.orders.filter(order=>order.outcome<4).length,lots:displayLots,orders:walletOrders,
      ready,canExpire,managedRandomness,remainingRequests,randomnessDeadline:Number(randomnessDeadline)};
  }
  async function approval(token,owner,pool,amount) {
    if (await call(token,erc20Abi,'balanceOf',[owner])<amount) throw new RangeError('Wallet balance is too low for this action.');
    return await call(token,erc20Abi,'allowance',[owner,pool])<amount?[Tx(token,erc20Abi,'approve',[pool,amount])]:[];
  }
  async function verifyAdapter(address,owner) {
    if (!isAddress(address??'')) throw new RangeError('Enter your approved VRF adapter.');
    const registry=await fact('series');
    const [curated,operator,coordinator,lane,sub,native]=await Promise.all([
      call(registry,seriesABI,'adapters',[address]),
      ...['operator','coordinator','keyHash','subscriptionId','payInNative'].map(key=>adapter(address,key)),
    ]);
    if (!curated||!(same(operator,owner)||(managedAdapter&&same(address,managedAdapter)))||
        (allowedCoordinator&&!same(coordinator,allowedCoordinator))||
        (allowedKey&&lane!==allowedKey)) throw new RangeError('Choose an approved adapter owned by your wallet.');
    if (!localAdapter) {
      const [link,eth,,,consumers]=await call(coordinator,subscriptionABI,'getSubscription',[sub]);
      if ((native?eth:link)===0n||!consumers.some(value=>same(value,address)))
        throw new RangeError('Register and fund the Chainlink subscription before listing.');
      if (managedAdapter&&same(address,managedAdapter)&&await readRequestBudget(client,address)===0)
        throw new RangeError('The shared VRF request budget is exhausted.');
    }
  }
  async function plan(id,wallet,body) {
    const owner=castOwner(wallet);
    if (owner===zeroAddress) throw new RangeError('Connect a wallet.');
    const {action,draft}=body;
    if (action==='create') {
      const quote=evaluateListing(draft,listingAssets,'full','single',sellerFeeBps);
      const source=localAdapter??managedAdapter??body.adapter;
      await verifyAdapter(source,owner);
      if (!quote.canOpen) throw new RangeError('The budget does not cover the buyback reserve.');
      return [Tx(factory,factoryABI,'createPool',[source,quote.priceRaw])];
    }
    const pool=await checked(id), block=await client.getBlock(), d=await load(pool,block.number);
    const sponsor=same(d.sponsor,owner);
    const tx=(name,args)=>Tx(pool,packABI,name,args);
    const priced=()=>d.lots.every(lot=>lot.assets.every(leg=>assets.has(leg.token.toLowerCase())));
    const index=Number(body.index);
    switch(action) {
      case 'fund': {
        if (!sponsor||d.state!==0) break;
        const quote=evaluateListing(draft,listingAssets,'full','single',sellerFeeBps);
        if (!quote.canOpen||quote.priceRaw!==d.price) throw new RangeError('Match the draft price and fund the required reserve.');
        await verifyAdapter(d.source,owner);
        const bySymbol=new Map(listingAssets.map(item=>[item.symbol,item.address]));
        const groups=quote.groups.map(group=>({count:group.count,buyback:group.rawBid,
          assets:Object.entries(group.assets).map(([symbol,amount])=>({token:bySymbol.get(symbol),amount}))}));
        const expected=groups.flatMap(group=>Array(group.count).fill(group));
        if (d.lots.length>expected.length||d.lots.some((lot,i)=>lot.bid!==expected[i].buyback||
          lot.assets.length!==expected[i].assets.length||lot.assets.some((leg,j)=>
            !same(leg.token,expected[i].assets[j].token)||leg.amount!==expected[i].assets[j].amount))) {
          throw new RangeError('Restore the already-funded lots to resume.');
        }
        const amounts=new Map(quote.reserveRaw?[[cash,quote.reserveRaw]]:[]);
        for (const lot of expected.slice(d.lots.length)) for (const {token,amount} of lot.assets) {
          amounts.set(token,(amounts.get(token)??0n)+amount);
        }
        const approvals=await Promise.all([...amounts].map(([token,amount])=>approval(token,owner,pool,amount)));
        const registration=await adapter(d.source,'campaigns',[pool]);
        return [...(registration?[]:[Tx(d.source,adapterABI,'registerCampaign',[pool])]),...approvals.flat(),
          ...fundingBatches(groups,d.lots.length,80,80).map(args=>tx('fund',args))];
      }
      case 'buy':
        if (d.state===1&&d.available>0n&&priced()) {
          if (managedAdapter&&same(d.source,managedAdapter)&&await readRequestBudget(client,managedAdapter,block.number)===0)
            throw new RangeError('The shared VRF request budget is exhausted.');
          return [...await approval(cash,owner,pool,d.price),tx('buy')];
        }
        break;
      case 'stock':
      case 'cash':
      case 'sell': {
        const order=d.orders[index];
        if (!order||!same(order.buyer,owner)) break;
        const active=BigInt(order.buybackUntil)>block.timestamp;
        if (order.outcome===1&&(action==='stock'||(action==='cash'&&active))) return [tx('claim',[BigInt(index),action==='cash'])];
        if (order.outcome===2&&active&&action==='sell') {
          const approvals=await Promise.all(d.lots[Number(order.lot)].assets.map(({token,amount})=>approval(token,owner,pool,amount)));
          return [...approvals.flat(),tx('sellClaimed',[BigInt(index)])];
        }
        break;
      }
      case 'close': if (sponsor&&d.state!==2) return [tx('close')]; break;
      case 'withdraw': if (sponsor&&d.state===2&&d.free>0n) return [tx('withdraw')]; break;
      case 'refund':
        if (supportsTimeoutRefunds&&d.orders[index]&&same(d.orders[index].buyer,owner)&&await pack(pool,'canRefund',[BigInt(index)],block.number))
          return [tx('refund',[BigInt(index)])];
        break;
      case 'recover': {
        const lot=d.lots[index];
        if (sponsor&&lot&&!lot.recovered&&(lot.returned||(d.state===2&&d.head===BigInt(d.orders.length)&&!lot.assigned)))
          return [tx('recover',[BigInt(index)])];
        break;
      }
      case 'process': {
        const step=await settlement(pool,block.number);
        if (step.next) return [step.next];
        break;
      }
    }
    throw new RangeError('This action is unavailable for the pool or wallet.');
  }
  async function settlement(pool,block) {
    const [head,count,source]=await Promise.all(['head','orderCount','randomness'].map(name=>pack(pool,name,[],block)));
    if (head===count) return {state:0,requestId:'0',next:null};
    const order=await pack(pool,'orderAt',[head],block);
    let next=null;
    if (order.ready) next=Tx(pool,packABI,'allocateNext');
    else if (supportsTimeoutRefunds&&await pack(pool,'canExpireNext',[],block)) next=Tx(pool,packABI,'expireNext');
    else if ((await adapter(source,'draws',[order.requestId],block))[1])
      next=Tx(source,adapterABI,'publish',[order.requestId]);
    return {state:order.ready?4:3,requestId:String(order.requestId),next,reason:next?null:'Awaiting the original VRF request'};
  }
  async function created(hash) {
    if (!/^0x[0-9a-f]{64}$/i.test(hash??'')) throw new RangeError('Invalid transaction hash.');
    const transaction=await client.getTransactionReceipt({hash});
    const pools=await list();
    if (transaction.status!=='success'||!transaction.to||!same(transaction.to,factory)) throw new RangeError('Invalid factory transaction.');
    for (const log of transaction.logs) {
      if (!same(log.address,factory)) continue;
      const event=decodeEventLog({abi:factoryABI,eventName:'PoolCreated',data:log.data,topics:log.topics});
      const id=event.args.pool.toLowerCase();
      if (pools.some(row=>row.id===id)) return {id};
    }
    return null;
  }
  async function purchase(id,wallet,hash) {
    if (!/^0x[0-9a-f]{64}$/i.test(hash??'')) throw new RangeError('Invalid transaction hash.');
    const account=castOwner(wallet);
    const receipt=await client.getTransactionReceipt({hash});
    if (account===zeroAddress||receipt.status!=='success'||!receipt.to||
        !same(receipt.to,castOwner(id))||!same(receipt.from,account))
      throw new RangeError('Select a pack purchase for this wallet and pool.');
    const pool=await checked(id,receipt.blockNumber);
    const logs=parseEventLogs({abi:packABI,eventName:'Bought',logs:receipt.logs.filter(log=>same(log.address,pool))})
      .filter(log=>same(log.args.buyer,account));
    if (logs.length!==1) throw new RangeError('A confirmed pack purchase event was not found.');
    return {requestId:String(logs[0].args.requestId)};
  }
  return {list,market,plan,snapshot,settlement,created,purchase,verifyFactory,get managedAdapter(){return managedAdapter;},
    get sellerFeeBps(){return sellerFeeBps;}};
}

export async function startSepoliaSingle({listingAssets,cash,coordinator,keyHash,client,url,
  factory=process.env.PACKS_SINGLE_FACTORY,legacyFactory=process.env.PACKS_LEGACY_SINGLE_FACTORY,
  expectedSeries=process.env.PACKS_SERIES_FACTORY,legacySeries=process.env.PACKS_LEGACY_SERIES_FACTORY}={}) {
  if (!factory) return null;
  client??=await openSepoliaClient({url});
  const create=(address,series)=>createSinglePacks({client,factory:getAddress(address),cash,listingAssets,allowedCoordinator:coordinator,
    allowedKey:keyHash,expectedSeries:series,confirmations:Number(process.env.PACKS_CONFIRMATIONS??2)});
  const single=create(factory,expectedSeries);
  await single.verifyFactory();
  if (!legacyFactory) return single;
  const legacy=create(legacyFactory,legacySeries);
  await legacy.verifyFactory();
  const forId=async id=>typeof id==='string'&&(await legacy.list()).some(row=>same(row.id,id))?legacy:single;
  return {...single,
    async list() { return (await Promise.all([legacy.list(),single.list()])).flat(); },
    async market() {
      const [old,current]=await Promise.all([legacy.market(),single.market()]);
      return {pools:[...old.pools,...current.pools],salePoolIds:[...old.salePoolIds,...current.salePoolIds]};
    },
    async snapshot(id,wallet) { return (await forId(id)).snapshot(id,wallet); },
    async purchase(id,wallet,hash) { return (await forId(id)).purchase(id,wallet,hash); },
    async plan(id,wallet,body) { return (body.action==='create'?single:await forId(id)).plan(id,wallet,body); },
    async settlement(id,block) { return (await forId(id)).settlement(id,block); },
  };
}
