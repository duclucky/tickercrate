import { getAddress } from 'viem';
import { micro } from './economics.mjs';
import { evaluateListing } from './listing.mjs';
import { verifyGroupMarket, verifySingleMarket } from './mcp-draw.mjs';

const isSame=(a,b)=>a.toLowerCase()===b.toLowerCase();
const date=seconds=>seconds?new Date(seconds*1000).toISOString():null;
const groupUrl=(origin,id)=>new URL('/?round='+id,origin).href;
const singleUrl=(origin,id)=>new URL('/single?pool='+id,origin).href;
const explorerUrl=id=>'https://sepolia.basescan.org/address/'+id;
const assetsFor=lots=>[...new Set(lots.flatMap(lot=>lot.assets.map(asset=>asset.symbol)))].sort();
const initialPageSize=4;

async function readPage(rows,read) {
  const results=[];
  for (let i=0;i<rows.length;i+=2) results.push(...await Promise.all(rows.slice(i,i+2).map(read)));
  return results;
}

function groupPosition(summary,d,url) {
  const toGo=Math.max(0,d.threshold-d.count);
  let stage='awaiting_vrf', nextAction='wait', statusDetail='Chainlink has not returned the random word.';
  if (['Expired','Cancelled'].includes(d.status)) {
    stage=d.claimed?'refunded':'refund_available';
    nextAction=d.claimed?'none':'claim_refund';
    statusDetail=d.claimed?'The commitment was refunded.':'The contract allows this wallet to claim its commitment back.';
  } else if (d.state===1) {
    stage='awaiting_threshold';
    statusDetail='The pool still needs '+toGo+' commitment(s) before it can draw.';
  } else if (d.state===2) {
    stage='awaiting_vrf_request';
    statusDetail=d.vrf.added&&d.vrf.funded&&d.vrf.remainingRequests!==0?
      'The pool reached its threshold and is waiting for a VRF request.':'The shared VRF subscription is unavailable for this draw.';
  } else if (d.state===4||d.drawReady) {
    stage='awaiting_allocation';
    statusDetail='The random word is ready and the buyer allocation is pending.';
  } else if (d.state===5) {
    stage=d.assignment?.returned?'sold_back':d.claimed?'claimed':'claim_available';
    nextAction=d.claimed?'none':'claim_pack';
    statusDetail=d.claimed?'This commitment has been settled.':'A basket has been assigned to this wallet.';
  }
  return {kind:'group',id:summary.id,title:summary.title,stage,nextAction,statusDetail,url,block:String(d.block),
    priceUsdc:summary.paid??d.price,requestId:d.vrf.requestId,commitments:d.count,threshold:d.threshold,
    commitsNeeded:toGo,closesAt:date(d.deadline),refundEligibleAt:date(d.randomnessDeadline),assignment:d.assignment?.index??null,
    assets:summary.assets?.length?summary.assets:d.assignment?.assets??[],
    cashReceivedUsdc:stage==='refunded'?(summary.paid??d.price):stage==='sold_back'?
      (summary.cashReceived??d.assignment.bid):null};
}

function singlePosition(pool,order,url) {
  let stage='awaiting_vrf',nextAction='wait',statusDetail='Chainlink or the settlement queue is processing this order.';
  if (order.outcome===5||order.canRefund) {
    stage=order.outcome===5?'refunded':'refund_available';
    nextAction=order.outcome===5?'none':'claim_refund';
    statusDetail=order.outcome===5?'The order was refunded.':'The contract allows this wallet to claim the order payment back.';
  } else if (order.outcome===1) {
    stage='claim_available';
    nextAction='claim_pack';
    statusDetail='A basket has been assigned to this order.';
  } else if ([2,3].includes(order.outcome)) {
    stage=order.outcome===2?'claimed':'sold_back';
    nextAction='none';
    statusDetail='This order has been settled.';
  } else if (order.randomnessReady||pool.head===order.index&&pool.ready) {
    stage='awaiting_allocation';
    statusDetail='The random word is ready and the order allocation is pending.';
  }
  return {kind:'single',id:pool.id,orderIndex:order.index,requestId:order.requestId,stage,nextAction,statusDetail,
    url,block:String(pool.block),priceUsdc:pool.price,assets:order.lot?.assets??[],assignment:order.lot?.index??null,
    refundEligibleAt:pool.head===order.index?date(pool.randomnessDeadline):null};
}

export function createMarketTools({chain,single,dex,dexOnly,origin}) {
  const blockNetwork=84532;
  async function catalog(kind) {
    if (kind!=='single') await chain.refreshCatalog();
    const groups=kind==='single'?[]:chain.list().slice().reverse();
    const singles=kind==='group'||!single?[]:(await single.list()).slice().reverse();
    return {groups,singles};
  }

  async function findPools({kind='all',symbol,maxPriceUsdc,openOnly=true,offset=0,limit=initialPageSize}) {
    const {groups,singles}=await catalog(kind);
    const page=[...groups.map(row=>({...row,kind:'group'})),...singles.map(row=>({...row,kind:'single'}))];
    const pools=await readPage(page.slice(offset,offset+limit),async row=>{
      if (row.kind==='group') {
        const view=await chain.snapshot(row.id);
        return {...row,status:view.status,priceUsdc:view.price,assets:assetsFor(view.inventory),block:String(view.block),
          available:view.status==='Open'&&view.purchaseEligible&&view.vrf.remainingRequests!==0?
            Math.max(0,view.threshold-view.count):0,
          threshold:view.threshold,commitments:view.count,closesAt:date(view.deadline),
          termsHash:view.commitTerms?.termsHash??null,url:groupUrl(origin,row.id)};
      }
      const view=await single.snapshot(row.id);
      return {...row,status:['Draft','Open','Closed'][view.state],priceUsdc:view.price,assets:assetsFor(view.lots),
        available:view.safe&&view.remainingRequests!==0?view.available:0,pending:view.pending,
        block:String(view.block),closesAt:null,url:singleUrl(origin,row.id)};
    });
    const cap=maxPriceUsdc===undefined?null:micro(maxPriceUsdc);
    const query=symbol?.toLowerCase();
    return {chainId:blockNetwork,scanned:pools.length,totalCatalogItems:page.length,nextOffset:offset+limit<page.length?offset+limit:null,
      pools:pools.filter(row=>(!openOnly||row.available>0)&&(cap===null||micro(row.priceUsdc)<=cap)&&
        (!query||row.assets.some(asset=>asset.toLowerCase()===query||asset.toLowerCase()==='test'+query)))};
  }

  async function getWalletPacks({wallet,kind='all',pool,offset=0,limit=initialPageSize}) {
    const account=getAddress(wallet);
    const {groups,singles}=await catalog(kind);
    const matches=row=>pool&&isSame(row.id,pool);
    const [selectedGroups,selectedSingles]=pool?[groups.filter(matches),singles.filter(matches)]:
      [groups.slice(offset,offset+limit),singles.slice(offset,offset+limit)];
    if (pool&&!selectedGroups.length&&!selectedSingles.length) throw new RangeError('The selected pool is not in the TickerCrate catalog.');
    const history=selectedGroups.length&&!pool?await chain.walletPacks(account,{offset,limit}):null;
    const activeGroups=history?.packs??selectedGroups;
    const groupPacks=await readPage(activeGroups,async summary=>{
      const data=await chain.snapshot(summary.id,account);
      return data.committed?groupPosition(summary,data,groupUrl(origin,summary.id)):null;
    });
    const singlePacks=await readPage(selectedSingles,async ({id})=>{
      const data=await single.snapshot(id,account);
      return data.orders.map(order=>singlePosition(data,order,singleUrl(origin,id)));
    });
    return {chainId:blockNetwork,wallet:account,positions:[...groupPacks.filter(Boolean),...singlePacks.flat()],
      scanned:{group:selectedGroups.length,single:selectedSingles.length},
      nextOffset:!pool&&offset+limit<Math.max(groups.length,singles.length)?offset+limit:null};
  }

  async function verifyAllocation({kind='group',pool,wallet,orderIndex}) {
    const {groups,singles}=await catalog(kind);
    const markets=kind==='group'?groups:singles;
    if (!markets.some(row=>isSame(row.id,pool))) throw new RangeError('Select a pool of the requested type from the TickerCrate catalog.');
    if (kind==='single'&&orderIndex===undefined) throw new RangeError('Provide the zero-based Single orderIndex to verify.');
    const result=kind==='group'?await verifyGroupMarket(chain,pool,wallet):await verifySingleMarket(chain.client,pool,orderIndex);
    return {chainId:blockNetwork,kind,pool,...result,explorerUrl:explorerUrl(pool),
      ...(kind==='group'?{proofUrl:new URL('/api/round/proof?id='+pool,origin).href}:{url:singleUrl(origin,pool)})};
  }

  async function previewListing({kind,baskets,unitCosts,referencePrices={},priceUsdc,threshold,feesUsdc='0',
    targetProfitUsdc='0',plannedSales,openingFeesUsdc='0'}) {
    const draft={dexOnly,groups:baskets.map(({count,assets})=>({count,amounts:assets})),
      terms:Object.fromEntries(Object.entries(unitCosts).map(([symbol,cost])=>[symbol,{cost,reference:referencePrices[symbol]}])),
      price:priceUsdc,threshold,fees:feesUsdc,target:targetProfitUsdc,bidPercent:'90',plannedSales,openingFees:openingFeesUsdc};
    const assets=chain.listingAssets;
    const quote=evaluateListing(draft,assets,'full',kind,kind==='single'?single?.sellerFeeBps??chain.sellerFeeBps:chain.sellerFeeBps);
    let routes=[],routeStatus=dexOnly?'verified':'unavailable',routeIssue;
    if (dexOnly) {
      try { routes=await dex.verifyListing(draft,assets,kind); }
      catch (error) {
        if (!(error instanceof RangeError)) throw error;
        routeStatus='missing_route';
        routeIssue=error.message;
      }
    }
    return {chainId:blockNetwork,kind,priceUsdc:quote.price,suggestedPriceUsdc:quote.suggestedPrice,
      breakEvenPriceUsdc:quote.breakEvenPrice,capitalRequiredUsdc:quote.capitalRequired,feeBps:quote.sellerFeeBps,
      feePerPackUsdc:quote.feePerPack,expectedSellerProceedsUsdc:quote.sellerProceeds,estimatedMarginUsdc:quote.estimatedMargin,
      lotCount:quote.lotCount,threshold:quote.threshold,plannedSales:quote.plannedSales,underfill:quote.underfill,
      routeStatus,routeIssue,routes,readyForReview:quote.canOpen&&routeStatus==='verified',
      createUrl:new URL(kind==='single'?'/single?view=create':'/?view=create',origin).href};
  }

  return {findPools,getWalletPacks,verifyAllocation,previewListing};
}
