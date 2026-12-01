import { readFileSync } from 'node:fs';
import { ContractFunctionRevertedError, ContractFunctionZeroDataError, encodeFunctionData, erc20Abi, formatUnits, getAddress, isAddress, parseAbi, zeroAddress } from 'viem';
import { cashOutcomes, money } from './economics.mjs';
import { evaluateListing, listingCatalogLimit } from './listing.mjs';
import { fundingBatches } from './funding.mjs';
import { confirmedTermsHash, serializeCommitTerms } from './commit-terms.mjs';
import { readDrawReceipt } from './draw.mjs';
import { createSeriesCatalog } from './series.mjs';
import { openSepoliaClient } from './sepolia-rpc.mjs';
import { readManagedAdapter, readRequestBudget } from './managed-vrf.mjs';

export const coordinator='0x5C210eF41CD1a72de73bF76eC39637bB0d3d7BEE';
export const keyHash='0x9e1344a1247c8a1785d0a4681a27152bffdb43666ae5bf7d14d24a5efd44bf71';
export const sepoliaUsdc='0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const states=['Draft','Open','Sealed','Waiting for VRF','Ready to allocate','Allocated','Cancelled'];
const coordinatorAbi=parseAbi(['function getSubscription(uint256 id) view returns (uint96 balance,uint96 nativeBalance,uint64 reqCount,address subOwner,address[] consumers)']);
const artifact=(name)=>JSON.parse(readFileSync(new URL('../contracts/out/'+name+'.sol/'+name+'.json',import.meta.url))).abi;
const eq=(a,b)=>a.toLowerCase()===b.toLowerCase();
const viewAccount=(v)=>isAddress(v??'')?getAddress(v):zeroAddress;
const transaction=(to,abi,functionName,args=[])=>({to,data:encodeFunctionData({abi,functionName,args})});
const configAddresses=raw=>[...new Set(raw.split(',').map(a=>a.trim()).filter(Boolean).map(a=>getAddress(a)))];

export async function startSepolia({url=process.env.BASE_SEPOLIA_RPC_URL, addresses=process.env.PACKS_CAMPAIGNS||'',
  assets=process.env.PACKS_LISTING_ASSETS||'',factory=process.env.PACKS_SERIES_FACTORY,
  factoryBlock=process.env.PACKS_SERIES_FACTORY_BLOCK,confirmations=Number(process.env.PACKS_CONFIRMATIONS??2),
  legacyFactory=process.env.PACKS_LEGACY_SERIES_FACTORY,legacyBlock=process.env.PACKS_LEGACY_SERIES_FACTORY_BLOCK,
  dexOnly=process.env.PACKS_DEX_ONLY==='1'}={}) {
  const client=await openSepoliaClient({url});
  const roundAbi=artifact('GroupPack'), adapterAbi=artifact('BasePackVRF');
  const contracts=configAddresses(addresses);
  const rounds=new Map();
  const tokens=new Map();
  const get=(address,abi,functionName,args=[],blockNumber)=>client.readContract({address,abi,functionName,args,blockNumber});
  const packRead=(address,method,args=[],block)=>get(address,roundAbi,method,args,block);
  const adapterRead=(address,method,args=[],block)=>get(address,adapterAbi,method,args,block);
  async function optionalLimit(address,method) {
    try { return await packRead(address,method); }
    catch(error) {
      const missing=error.walk?.(cause=>cause instanceof ContractFunctionZeroDataError ||
        (cause instanceof ContractFunctionRevertedError && !cause.data &&
          (!cause.reason || cause.reason==='execution reverted')));
      if (missing) return 0n;
      throw error;
    }
  }
  const readAssets=(round,index,[token,amount],block)=>round.supportsBaskets
    ?packRead(round.address,'lotAssets',[BigInt(index)],block):[{token,amount}];

  async function identify(address) {
    if (tokens.has(address)) return tokens.get(address);
    const [symbol,decimals]=await Promise.all(['symbol','decimals'].map(method=>get(address,erc20Abi,method)));
    if (!/^[A-Za-z0-9._-]{1,24}$/.test(symbol) || decimals>24) throw new Error('Unsupported campaign token metadata.');
    const info={symbol,decimals};
    tokens.set(address,info);
    return info;
  }
  const [code,usdcDecimals]=await Promise.all([
    client.getCode({address:coordinator}),get(sepoliaUsdc,erc20Abi,'decimals'),
  ]);
  if (!code || code==='0x' || usdcDecimals!==6) throw new Error('Base Sepolia coordinator or USDC verification failed.');
  const listingAddresses=configAddresses(assets);
  if (listingAddresses.length>listingCatalogLimit||listingAddresses.some(address=>eq(address,sepoliaUsdc)))
    throw new Error('Configure up to '+listingCatalogLimit+' distinct stock tokens for listing.');
  const listingAssets=await Promise.all(listingAddresses.map(async address=>({...(await identify(address)),address})));
  const listingTokens=new Map(listingAssets.map(asset=>[asset.symbol,asset.address]));
  const catalogAssets=new Map(listingAssets.map(asset=>[asset.address.toLowerCase(),asset]));
  if (listingTokens.size!==listingAssets.length) throw new Error('Listing tokens must have distinct symbols.');
  async function loadRound(address,title,allowUnregistered=false) {
    const [cash,adapter,sponsor,basketLimit,fundingLimit,assetLimit,termsVersion,reservePolicy,sellerFeeBps,timeout]=await Promise.all([
      ...['cash','randomness','sponsor'].map(method=>packRead(address,method)),
      optionalLimit(address,'MAX_BASKET_ASSETS'),optionalLimit(address,'MAX_FUNDING_LOTS'),optionalLimit(address,'MAX_FUNDING_ASSETS'),
      optionalLimit(address,'TERMS_VERSION'),optionalLimit(address,'RESERVE_POLICY'),optionalLimit(address,'sellerFeeBps'),
      optionalLimit(address,'RANDOMNESS_TIMEOUT'),
    ]);
    if (!eq(cash,sepoliaUsdc)) throw new Error('Campaign must use Circle Base Sepolia USDC.');
    if (fundingLimit>100n||assetLimit>400n||(assetLimit!==0n&&assetLimit<4n)) throw new Error('Unsupported campaign funding limit.');
    const [target,lane,registered,subscription,native]=await Promise.all([
      adapterRead(adapter,'coordinator'),adapterRead(adapter,'keyHash'),adapterRead(adapter,'campaigns',[address]),
      adapterRead(adapter,'subscriptionId'),adapterRead(adapter,'payInNative'),
    ]);
    if (!eq(target,coordinator) || !eq(lane,keyHash) || (!registered&&!allowUnregistered))
      throw new Error('Campaign is not registered with the supported Base Sepolia VRF adapter.');
    return {id:address.toLowerCase(),title,
      address,adapter,sponsor,subscription,native,supportsBaskets:basketLimit>=2n,sellerFeeBps:Number(sellerFeeBps),timeout:timeout>0n,
      fundingLimit:Number(fundingLimit),assetLimit:assetLimit?Number(assetLimit):undefined,guarded:[1,2].includes(termsVersion),reservePolicy:reservePolicy===1?'top-k':'full'};
  }
  for (const [number,address] of contracts.entries()) {
    rounds.set(address.toLowerCase(),await loadRound(address,'Stock pack round '+(number+1)));
  }
  const managedAdapter=factory?await readManagedAdapter(client,getAddress(factory)):null;
  const makeCatalog=(target,fromBlock,managed)=>createSeriesCatalog({client,address:getAddress(target),fromBlock,confirmations,
    abi:artifact('PackSeries'),transaction,coordinator,keyHash,adapterAbi,sepoliaUsdc,managedAdapter:managed});
  const catalog=factory?makeCatalog(factory,factoryBlock,managedAdapter):null;
  const legacy=legacyFactory?makeCatalog(legacyFactory,legacyBlock):null;
  const sellerFeeBps=catalog?Number(await optionalLimit(catalog.address,'sellerFeeBps')):0;
  let discovered=new Map();
  let catalogRefresh;
  async function scanCatalogs() {
    if (!catalog) return;
    const [current,previous]=await Promise.all([catalog.sync(),legacy?.sync()]);
    const entries=[...new Map([...(previous??[]),...current])];
    const confirmed=new Map();
    for (let i=0;i<entries.length;i+=3) {
      const batch=await Promise.all(entries.slice(i,i+3).map(async ([key,meta])=>{
        const series=current.has(key)?meta.series:null;
        const known=discovered.get(key);
        if (known?.title===meta.title&&known.series===series&&known.edition===meta.edition) return [key,known];
        return [key,{...await loadRound(meta.address,meta.title,true),series,edition:meta.edition}];
      }));
      for (const [key,round] of batch) confirmed.set(key,round);
    }
    discovered=confirmed;
  }
  async function refreshCatalog() {
    catalogRefresh??=scanCatalogs().finally(()=>{catalogRefresh=undefined;});
    return catalogRefresh;
  }
  async function subscription(round,block) {
    const managed=!!managedAdapter&&eq(round.adapter,managedAdapter);
    try {
      const [[balance,nativeBalance,,owner,consumers],remainingRequests]=await Promise.all([
        get(coordinator,coordinatorAbi,'getSubscription',[round.subscription],block),
        managed?readRequestBudget(client,round.adapter,block):null,
      ]);
      const added=consumers.some(a=>eq(a,round.adapter));
      const funded=(round.native?nativeBalance:balance)>0n;
      return {id:String(round.subscription),owner,payment:round.native?'ETH':'LINK',added,funded,managed,remainingRequests};
    } catch {
      return {id:String(round.subscription),payment:round.native?'ETH':'LINK',added:false,funded:false,managed,unavailable:true};
    }
  }
  const indexedRound=id=>discovered.get(id.toLowerCase())??rounds.get(id.toLowerCase());
  function roundFor(id) {
    const round=indexedRound(id);
    if (!round) throw new RangeError('Select a configured Base Sepolia campaign.');
    return round;
  }
  async function snapshot(id,wallet,{preferIndexed=false}={}) {
    if (!preferIndexed||!indexedRound(id)) await refreshCatalog();
    const round=roundFor(id), account=viewAccount(wallet);
    const hasWallet=account!==zeroAddress;
    const block=await client.getBlock();
    const from=(method,args)=>packRead(round.address,method,args,block.number);
    const [state,lotCount,count,threshold,price,deadline,until,requestId,assigned,committed,claimed,refund,buyback,pool,balance,sub,terms,platformFee]=
      await Promise.all([
        from('state'),from('lotCount'),from('committedCount'),from('threshold'),from('packPrice'),from('deadline'),
        from('buybackUntil'),from('requestId'),hasWallet?from('assignment',[account]):0n,
        hasWallet?from('committed',[account]):false,hasWallet?from('claimed',[account]):false,
        from('refundLiability'),from('buybackLiability'),get(sepoliaUsdc,erc20Abi,'balanceOf',[round.address],block.number),
        hasWallet?get(sepoliaUsdc,erc20Abi,'balanceOf',[account],block.number):0n,subscription(round,block.number),
        round.guarded?from('commitTerms'):null,round.sellerFeeBps?from('platformFeesAccrued'):0n,
      ]);
    if (lotCount>100n) throw new Error('Campaign inventory exceeds the supported size.');
    const [randomnessExpired,randomnessDeadline]=round.timeout&&[2,3].includes(state)
      ?await Promise.all([from('randomnessExpired'),from('randomnessDeadline')]):[false,0n];
    const drawReady=state===3 && !randomnessExpired && (await adapterRead(round.adapter,'draws',[requestId],block.number))[1];
    const indexes=Array.from({length:Number(lotCount)},(_,i)=>BigInt(i));
    const [rawLots,baskets]=await Promise.all([
      Promise.all(indexes.map(index=>from('lots',[index]))),
      round.supportsBaskets?Promise.all(indexes.map(index=>from('lotAssets',[index]))):null,
    ]);
    const compositions=baskets??rawLots.map(([token,amount])=>[{token,amount}]);
    const inventoryTokens=[...new Set(compositions.flatMap(assets=>assets.map(asset=>asset.token)))];
    const purchaseEligible=!dexOnly||inventoryTokens.every(token=>catalogAssets.has(token.toLowerCase()));
    if (!dexOnly) await Promise.all(inventoryTokens.map(identify));
    const metadata=token=>dexOnly?catalogAssets.get(token.toLowerCase()):tokens.get(token);
    const describe=(lot,index)=>{
      const assets=compositions[index].map(({token,amount})=>{
        const info=metadata(token);
        return {token,symbol:info?.symbol??'Unlisted asset',quantity:info?formatUnits(amount,info.decimals):String(amount),
          ...(info?{}:{unlisted:true})};
      });
      return {...assets[0],index:index+1,assets,bid:money(lot[2]),cashDelta:money(lot[2]-price),
        assigned:lot[3],returned:lot[4],released:lot[5]};
    };
    const inventory=new Map();
    for (const [i,lot] of rawLots.entries()) {
      const details=describe(lot,i);
      const key=[...details.assets.map(asset=>asset.token+'/'+asset.quantity).sort(),details.bid].join('/');
      const label=details.assets.map(asset=>asset.symbol).join(' + ')+(details.assets.length>1?' basket':' lot');
      if (!inventory.has(key)) inventory.set(key,{...details,label,count:0,odds:0});
      const row=inventory.get(key);
      row.count++;
      row.odds=row.count/rawLots.length;
    }
    const assignment=assigned?describe(rawLots[Number(assigned)-1],Number(assigned)-1):null;
    if (assignment) {
      const holdings=await Promise.all(compositions[Number(assigned)-1].map(async ({token,amount})=>{
        const info=metadata(token);
        if (!info) return {amountRaw:String(amount),walletStock:null,canDeliver:false};
        const raw=await get(token,erc20Abi,'balanceOf',[account],block.number);
        return {amountRaw:String(amount),walletStock:formatUnits(raw,info.decimals),canDeliver:raw>=amount};
      }));
      assignment.assets=assignment.assets.map((asset,i)=>({...asset,...holdings[i]}));
      assignment.walletStock=holdings[0].walletStock;
      assignment.canDeliver=holdings.every(asset=>asset.canDeliver);
    }
    const withinBidWindow=state===5&&block.timestamp<until;
    const activeBid=withinBidWindow&&!!assignment&&assignment.bid!=='0';
    const over=state===5||state===6;
    const liveBuyback=state===5&&!withinBidWindow?0n:buyback;
    const recovery=over?rawLots.findIndex(lot=>!lot[5]&&(!lot[3]||lot[4])):-1;
    return {id:round.id,title:round.title,address:account,hasWallet,chainId:84532,state,
      block:Number(block.number),timestamp:Number(block.timestamp),deadline:Number(deadline),
      status:randomnessExpired||(state===1&&block.timestamp>=deadline)?'Expired':states[state],
      contract:round.address,sponsor:round.sponsor,isSponsor:eq(account,round.sponsor),count:Number(count),threshold,price:money(price),
      sellerFeeBps:round.sellerFeeBps,
      committed,claimed,assignment,activeBid,buybackUntil:Number(until),balance:money(balance),drawReady,purchaseEligible,
      randomnessExpired,randomnessDeadline:Number(randomnessDeadline),
      vrf:{...sub,requestId:requestId?String(requestId):null},
      ledger:{escrow:money(pool),refund:money(refund),buyback:money(liveBuyback),platformFee:money(platformFee),
        free:over?money(pool-refund-liveBuyback-platformFee):'0',
        recoverable:over?rawLots.filter(lot=>!lot[5]&&(!lot[3]||lot[4])).length:0,
        recovered:rawLots.filter(lot=>lot[5]&&(!lot[3]||lot[4])).length},
      inventory:[...inventory.values()],recovery,lotCount:Number(lotCount),
      cashOutcomes:rawLots.some(lot=>lot[2])?cashOutcomes(rawLots.map(lot=>lot[2]),price):null,supportsBaskets:round.supportsBaskets,
      reservePolicy:round.reservePolicy,series:round.series,edition:round.edition,
      commitTerms:terms?serializeCommitTerms(terms):null,
    };
  }
  async function proof(id) {
    await refreshCatalog();
    const round=roundFor(id);
    if (!round.guarded) throw new RangeError('This campaign predates verifiable commit terms.');
    const block=await client.getBlock();
    const receipt=await readDrawReceipt({chainId:84532,campaign:round.address,block,
      read:(method,args)=>packRead(round.address,method,args,block.number),
    });
    if ((await client.getBlock({blockNumber:block.number})).hash!==block.hash)
      throw new RangeError('The chain changed while preparing the receipt. Retry at the latest block.');
    return receipt;
  }
  async function approval(token,owner,spender,amount,block) {
    const approved=await get(token,erc20Abi,'allowance',[owner,spender],block);
    return approved<amount?[transaction(token,erc20Abi,'approve',[spender,amount])]:[];
  }

  async function planListing(id,wallet,draft) {
    await refreshCatalog();
    const round=roundFor(id), account=viewAccount(wallet);
    if (!eq(round.sponsor,account)) throw new RangeError('Connect the selected draft’s sponsor wallet.');
    if (!listingAssets.length) throw new RangeError('Listing stock tokens are not configured.');
    if (draft?.policy!==undefined&&!round.guarded) throw new RangeError('Select a campaign with verifiable commit terms.');
    const quote=evaluateListing(draft,listingAssets,round.reservePolicy,'group',round.sellerFeeBps);
    if (!quote.canOpen) throw new RangeError('The draft budget does not cover the required reserve.');
    const {number:block,timestamp}=await client.getBlock();
    const [state,deadline,threshold,price,lotCount,vrf]=await Promise.all([
      ...['state','deadline','threshold','packPrice','lotCount'].map(method=>packRead(round.address,method,[],block)),
      subscription(round,block),
    ]);
    if (state!==0||timestamp>=deadline) throw new RangeError('Select an unexpired Draft campaign.');
    if (!vrf.added||!vrf.funded) throw new RangeError('Register the adapter and fund its Chainlink subscription.');
    if (vrf.remainingRequests===0) throw new RangeError('The shared VRF request budget is exhausted.');
    const registration=await adapterRead(round.adapter,'campaigns',[round.address],block);
    if (threshold!==quote.threshold||price!==quote.priceRaw)
      throw new RangeError('Match the draft’s fixed threshold and commit price before listing.');
    const groups=quote.groups.map(group=>({count:group.count,buyback:group.rawBid,
      assets:Object.entries(group.assets).map(([symbol,amount])=>({token:listingTokens.get(symbol),amount})),
    }));
    const lots=groups.flatMap(({count,assets,buyback})=>Array(count).fill({assets,buyback}));
    if (!round.supportsBaskets&&lots.some(lot=>lot.assets.length>1)) throw new RangeError('This campaign supports single-asset lots only.');
    if (lotCount>BigInt(lots.length)) throw new RangeError('The funded inventory differs from this draft.');
    const fundedLots=Number(lotCount);
    const matches=await Promise.all(lots.slice(0,fundedLots).map(async ({assets,buyback},index)=>{
      const lot=await packRead(round.address,'lots',[BigInt(index)],block);
      const funded=await readAssets(round,index,lot,block);
      return lot[2]===buyback&&funded.length===assets.length&&funded.every((asset,i)=>
        eq(asset.token,assets[i].token)&&asset.amount===assets[i].amount);
    }));
    if (matches.some(match=>!match)) throw new RangeError('The funded inventory differs from this draft. Restore the funded lot details to resume.');
    const remaining=lots.slice(fundedLots);
    const required=new Map(quote.reserveRaw?[[sepoliaUsdc,quote.reserveRaw]]:[]);
    for (const {assets} of remaining) {
      for (const {token,amount} of assets) required.set(token,(required.get(token)??0n)+amount);
    }
    const approvals=await Promise.all([...required].map(async ([token,amount])=>{
      if (await get(token,erc20Abi,'balanceOf',[account],block)<amount)
        throw new RangeError('The sponsor wallet lacks required '+(eq(token,sepoliaUsdc)?'USDC':tokens.get(token).symbol)+'.');
      return approval(token,account,round.address,amount,block);
    }));
    const register=registration?[]:[transaction(round.adapter,adapterAbi,'registerCampaign',[round.address])];
    if (round.fundingLimit) {
      const batches=fundingBatches(groups,fundedLots,round.fundingLimit,round.assetLimit);
      return [...register,...approvals.flat(),...batches.map(args=>transaction(round.address,roundAbi,'fundLots',args))];
    }
    const funding=remaining.map(({assets,buyback})=>assets.length===1?
      transaction(round.address,roundAbi,'fundLot',[assets[0].token,assets[0].amount,buyback]):
      transaction(round.address,roundAbi,'fundBasket',[assets,buyback]));
    return [...register,...approvals.flat(),...funding,transaction(round.address,roundAbi,'open')];
  }

  async function plan(id,wallet,action,expectedHash) {
    const address=viewAccount(wallet);
    if (address===zeroAddress) throw new RangeError('Connect a wallet before sending a transaction.');
    if (expectedHash!==undefined&&action!=='commit') throw new RangeError('A terms hash is only used to commit.');
    const d=await snapshot(id,address);
    const round=roundFor(id);
    const pack=(method,args)=>transaction(round.address,roundAbi,method,args);
    const allowance=(token,amount)=>approval(token,address,round.address,amount);
    switch(action) {
      case 'commit': {
        if (d.status!=='Open'||d.committed) break;
        if (!d.purchaseEligible) throw new RangeError('This round contains assets outside the supported listing catalog.');
        if (d.vrf.remainingRequests===0) throw new RangeError('The shared VRF request budget is exhausted.');
        const price=await packRead(round.address,'packPrice',[],BigInt(d.block));
        if (round.guarded) {
          const hash=confirmedTermsHash(d.commitTerms,expectedHash);
          return [...await allowance(sepoliaUsdc,price),pack('commitWithTerms',[hash])];
        }
        if (expectedHash!==undefined) throw new RangeError('This campaign does not support a terms hash.');
        return [...await allowance(sepoliaUsdc,price),pack('commit')];
      }
      case 'refund': if (['Expired','Cancelled'].includes(d.status)&&d.committed&&!d.claimed) return [pack('refund')]; break;
      case 'cancel': if (d.status==='Expired'||(d.state===0&&d.timestamp>=d.deadline)) return [pack('cancelExpired')]; break;
      case 'stock': if (d.state===5&&d.assignment&&!d.claimed) return [pack('claim',[false])]; break;
      case 'cash': if (d.activeBid&&d.assignment&&!d.claimed) return [pack('claim',[true])]; break;
      case 'sell': {
        if (!d.activeBid||!d.assignment?.canDeliver||!d.claimed||d.assignment.returned) break;
        const index=d.assignment.index-1;
        const lot=await packRead(round.address,'lots',[BigInt(index)],BigInt(d.block));
        const assets=await readAssets(round,index,lot,BigInt(d.block));
        const approvals=await Promise.all(assets.map(({token,amount})=>allowance(token,amount)));
        return [...approvals.flat(),pack('sellClaimed')];
      }
      case 'request':
        if (d.state!==2||d.randomnessExpired) break;
        if (!d.vrf.added||!d.vrf.funded) throw new RangeError('Register the adapter and fund its Chainlink subscription.');
        if (d.vrf.remainingRequests===0) throw new RangeError('The shared VRF request budget is exhausted.');
        return [pack('requestDraw')];
      case 'publish':
        if (d.drawReady) return [transaction(round.adapter,adapterAbi,'publish',[BigInt(d.vrf.requestId)])];
        break;
      case 'allocate': if (d.state===4) return [pack('allocate')]; break;
      case 'withdraw': if (d.isSponsor&&d.ledger.free!=='0') return [pack('withdrawFreeCash')]; break;
      case 'recover':
        if (d.recovery>=0) return [pack('recoverInventory',[BigInt(d.recovery),BigInt(Math.min(d.recovery+20,d.lotCount))])];
        break;
    }
    throw new RangeError('This action is unavailable in the current campaign state.');
  }
  function list() {
    return [...new Map([...rounds,...discovered]).values()].map(({id,title,series,edition,adapter})=>({id,title,series,edition,adapter}));
  }
  async function settlement(id,block) {
    const round=roundFor(id);
    const [state,requestId]=await Promise.all(['state','requestId'].map(method=>packRead(round.address,method,[],block)));
    let next=null, reason=null;
    if (round.timeout&&[2,3].includes(state)&&await packRead(round.address,'randomnessExpired',[],block)) {
      next=transaction(round.address,roundAbi,'cancelExpired');
    } else if (state===2) {
      const vrf=await subscription(round,block);
      if (vrf.added&&vrf.funded&&vrf.remainingRequests!==0) next=transaction(round.address,roundAbi,'requestDraw');
      else reason=vrf.remainingRequests===0?'Shared VRF request budget exhausted':'Subscription unavailable or unfunded';
    } else if (state===3) {
      const [,ready]=await adapterRead(round.adapter,'draws',[requestId],block);
      if (ready) next=transaction(round.adapter,adapterAbi,'publish',[requestId]);
      else reason='Awaiting the original VRF request';
    } else if (state===4) next=transaction(round.address,roundAbi,'allocate');
    return {state,requestId:String(requestId),next,reason};
  }
  async function walletPacks(wallet,{offset=0,limit=20}={}) {
    const owner=viewAccount(wallet);
    if (owner===zeroAddress||!Number.isSafeInteger(offset)||offset<0||
        !Number.isSafeInteger(limit)||limit<1||limit>20) throw new RangeError('Choose a wallet and a valid history page.');
    const block=await client.getBlock();
    const campaigns=[...new Map([...rounds,...discovered]).values()].reverse();
    const page=campaigns.slice(offset,offset+limit);
    const packs=await Promise.all(page.map(async round=>{
      const read=(method,args)=>packRead(round.address,method,args,block.number);
      if (!await read('committed',[owner])) return null;
      const [price,state,claimed,deadline,until,assigned]=await Promise.all([
        read('packPrice'),read('state'),read('claimed',[owner]),read('deadline'),read('buybackUntil'),read('assignment',[owner]),
      ]);
      const entry={id:round.id,title:round.title,series:round.series,paid:money(price),assets:[],
        status:states[state],cashReceived:null,canRefund:false,proof:false};
      if (state===6||(state===1&&block.timestamp>=deadline)||
          (round.timeout&&[2,3].includes(state)&&await read('randomnessExpired'))) {
        entry.status=claimed?'Refunded':'Refund available';
        entry.cashReceived=claimed?money(price):null;
        entry.canRefund=!claimed;
      }
      if (assigned) {
        const index=Number(assigned-1n);
        const lot=await read('lots',[BigInt(index)]);
        const composition=await readAssets(round,index,lot,block.number);
        entry.assets=await Promise.all(composition.map(async({token,amount})=>{
          const {symbol,decimals}=await identify(token);
          const balance=await get(token,erc20Abi,'balanceOf',[owner],block.number);
          return {token,symbol,amountRaw:String(amount),quantity:formatUnits(amount,decimals),
            walletBalance:formatUnits(balance,decimals)};
        }));
        entry.status=lot[4]?'Sold back':claimed?'Stock claimed':'Pack ready';
        entry.cashReceived=lot[4]?money(lot[2]):null;
        entry.activeBid=lot[2]&&!lot[4]&&block.timestamp<until?money(lot[2]):null;
        entry.buybackUntil=Number(until);
        entry.proof=round.guarded;
      }
      return entry;
    }));
    return {chainId:84532,wallet:owner,block:String(block.number),packs:packs.filter(Boolean),
      nextOffset:offset+limit<campaigns.length?offset+limit:null};
  }
  async function describeSeries(id) {
    const series=catalog.get(id);
    const block=await client.getBlock();
    const editions=await Promise.all(series.editions.map(async item=>{
      const [price,state,threshold,count,deadline]=await Promise.all(
        ['packPrice','state','threshold','committedCount','deadline'].map(method=>packRead(item.address,method,[],block.number)));
      const timedOut=discovered.get(item.address.toLowerCase())?.timeout&&[2,3].includes(state)&&
        await packRead(item.address,'randomnessExpired',[],block.number);
      const status=timedOut||(state===1&&block.timestamp>=deadline)?'Expired':states[state];
      return {...item,sponsor:series.owner,price:money(price),status,threshold,count:Number(count),deadline:Number(deadline)};
    }));
    return {...series,editions};
  }
  async function planEdition(id,wallet,draft) {
    if (!catalog||viewAccount(wallet)===zeroAddress) throw new RangeError('Connect the series owner wallet.');
    if (!/^\d+$/.test(id)) throw new RangeError('Select an existing series.');
    const quote=evaluateListing(draft,listingAssets,draft.reduced?'top-k':'full','group',sellerFeeBps);
    if (!quote.canOpen) throw new RangeError('The draft budget does not cover the required reserve.');
    return catalog.edition(id,viewAccount(wallet),{...draft,priceRaw:quote.priceRaw,threshold:quote.threshold});
  }
  async function noticeState(id,wallet,block) {
    const round=discovered.get(id)??rounds.get(id);
    if (!round?.guarded) return null;
    const read=(method,args)=>packRead(round.address,method,args,block);
    if (await read('state')!==5) return null;
    const [drawHash,until,assigned]=await Promise.all([read('drawHash'),read('buybackUntil'),read('assignment',[wallet])]);
    if (!assigned) return null;
    const lot=await read('lots',[assigned-1n]);
    return {drawHash,until:Number(until),assigned:true,sold:lot[4]};
  }
  return {client,list,refreshCatalog,catalog,managedAdapter,describeSeries,walletPacks,settlement,noticeState,snapshot,proof,plan,planListing,planEdition,listingAssets,sellerFeeBps,
    close:()=>{},mode:'sepolia',
    async receive(hash) {
      if (!/^0x[\da-f]{64}$/i.test(hash??'')) throw new RangeError('Invalid transaction hash.');
      try { return (await client.getTransactionReceipt({hash})).status; }
      catch(error) { if (error.name==='TransactionReceiptNotFoundError') return 'pending'; throw error; }
    },
  };
}
