import { cashOutcomes, micro, money } from './economics.mjs';

const sum=values=>values.reduce((total,value)=>total+value,0n);
const maximum=(a,b)=>a>b?a:b;
const minimum=(a,b)=>a<b?a:b;
const ceilDiv=(a,b)=>(a+b-1n)/b;
const descending=(a,b)=>a===b?0:a>b?-1:1;
const lotLimit=100;
export const basketAssetLimit=4;
export const listingCatalogLimit=16;

export const demoListingAssets=[
  {symbol:'AAPLc',decimals:8},
  {symbol:'NVDAc',decimals:8},
];

export const demoListing={
  groups:[
    {count:30,amounts:{AAPLc:'0.15'},bid:''},
    {count:20,amounts:{NVDAc:'0.1'},bid:''},
    {count:10,amounts:{AAPLc:'0.2',NVDAc:'0.05'},bid:''},
  ],
  terms:{AAPLc:{cost:'120',reference:'120'},NVDAc:{cost:'200',reference:'200'}},
  fees:'20',target:'20',bidPercent:'90',
};

export const localMarketAssets=[
  ...demoListingAssets.map(asset=>({...asset,sampleCost:demoListing.terms[asset.symbol].cost})),
  ...[['MSFTc','160'],['TSLAc','100'],['AMZNc','80'],['GOOGLc','95'],['METAc','140'],['PLTRc','45']]
    .map(([symbol,sampleCost])=>({symbol,decimals:8,sampleCost})),
];

export const listingTemplates=[
  {id:'one',label:'Single stock',stocks:1,lots:[12],baskets:[[0]]},
  {id:'pair',label:'Two-stock basket',stocks:2,lots:[12],baskets:[[0,1]]},
  {id:'mix',label:'Mixed lot sizes',stocks:2,lots:[6,4,2],baskets:[[0],[1],[0,1]]},
  {id:'four',label:'Four-stock basket',stocks:4,lots:[8],baskets:[[0,1,2,3]]},
];

export function templateGroups(templateId,catalog,kind='group') {
  const template=listingTemplates.find(item=>item.id===templateId);
  if (!template||catalog.length<template.stocks) throw new RangeError('This template needs more supported stocks.');
  return template.baskets.map((indices,i)=>({count:template.lots[i]/(kind==='single'?2:1),bid:'',
    amounts:Object.fromEntries(indices.map(index=>{
      const {symbol,decimals}=catalog[index];
      return [symbol,['1','0.1','0.01'][Math.min(2,decimals)]];
    }))}));
}

function assetAmount(value,{symbol,decimals}) {
  if (value===''||value===undefined) return 0n;
  if (typeof value!=='string'||!/^\d{1,12}(?:\.\d+)?$/.test(value)||value.length>37)
    throw new RangeError('Enter a valid '+symbol+' quantity.');
  const [whole,fraction='']=value.split('.');
  if (fraction.length>decimals) throw new RangeError(symbol+' supports '+decimals+' decimal places.');
  return BigInt(whole+fraction.padEnd(decimals,'0'));
}

function usdc(value,label) {
  try { return micro(value); }
  catch { throw new RangeError(label+' needs a USDC amount with up to six decimal places.'); }
}

function validatePolicy(policy,groups,catalog) {
  if (!policy||typeof policy!=='object'||Array.isArray(policy)) throw new RangeError('Invalid listing policy.');
  const quantities=policy.minimumHoldings??{};
  if (typeof quantities!=='object'||Array.isArray(quantities)) throw new RangeError('Invalid stock minimums.');
  const core=Object.entries(quantities).map(([symbol,value])=>{
    const asset=catalog.find(asset=>asset.symbol===symbol);
    if (!asset) throw new RangeError('Select a supported stock for the pack minimum.');
    const amount=assetAmount(value,asset);
    if (amount===0n) throw new RangeError('Each stock minimum must be above zero.');
    return [symbol,amount];
  });
  const floor=policy.minimumBuyback===undefined?0n:usdc(policy.minimumBuyback,'Minimum buyback');
  for (const [index,group] of groups.entries()) {
    if (group.rawBid<floor||core.some(([symbol,amount])=>(group.assets[symbol]??0n)<amount))
      throw new RangeError('Lot group '+(index+1)+' does not meet the listing policy.');
  }
}

export function evaluateListing(draft,catalog,reservePolicy='full',kind='group',sellerFeeBps=0) {
  if (!Array.isArray(draft?.groups)||!draft.groups.length||draft.groups.length>lotLimit)
    throw new RangeError('Add at least one lot group.');
  const single=kind==='single';
  if (!Number.isInteger(sellerFeeBps)||sellerFeeBps<0||sellerFeeBps>=10_000)
    throw new RangeError('Invalid platform fee.');
  const feeRate=BigInt(sellerFeeBps);
  const feeAt=price=>price*feeRate/10_000n;
  const dexOnly=draft.dexOnly===true;
  const minimumLots=single?1:2;
  const counts=draft.groups.map(group=>group?.count);
  const lotCount=counts.reduce((total,count)=>total+count,0);
  if (counts.some(count=>!Number.isInteger(count)||count<1)||lotCount<minimumLots||lotCount>lotLimit)
    throw new RangeError('Enter positive lot counts with '+minimumLots+' to 100 lots in total.');
  const suggestedThreshold=Math.max(2,Math.floor(lotCount*5/6));
  const threshold=single?1:draft.threshold??suggestedThreshold;
  if (!Number.isInteger(threshold)||threshold<minimumLots||threshold>lotCount)
    throw new RangeError('Choose a wallet threshold between 2 and '+lotCount+'.');
  const fees=usdc(draft.fees,'Round fees');
  const customTarget=draft.target===''||draft.target===undefined?null:usdc(draft.target,'Target profit');
  const drop=usdc(draft.underfillDrop||'20','Inventory price drop');
  if (drop>100_000_000n) throw new RangeError('Choose an inventory price drop between 0 and 100 percent.');
  const openingFees=single?usdc(draft.openingFees||'0','Pool setup costs'):0n;
  const plannedSales=single?(draft.plannedSales??Math.ceil(lotCount/2)):null;
  if (single&&(!Number.isInteger(plannedSales)||plannedSales<1||plannedSales>lotCount))
    throw new RangeError('Choose planned sales between 1 and '+lotCount+'.');
  const setupPerSale=single?ceilDiv(openingFees,BigInt(plannedSales)):0n;
  const cancellationFees=draft.underfillFees?usdc(draft.underfillFees,'Underfill costs'):single?openingFees:fees;
  const percentage=usdc(draft.bidPercent,'Bid percentage');
  if (percentage>100_000_000n||percentage===0n) throw new RangeError('Choose a bid percentage above 0 and at most 100.');

  const totalAssets=new Map();
  const groups=draft.groups.map(({count,amounts,bid},index)=>{
    if (!amounts||typeof amounts!=='object'||Object.keys(amounts).some(symbol=>!catalog.some(asset=>asset.symbol===symbol)))
      throw new RangeError('Select supported stock assets.');
    const assets=Object.create(null);
    let activeAssets=0;
    let cost=0n, reference=0n, estimatedValue=0n, completeReference=true;
    for (const asset of catalog) {
      const {symbol,decimals}=asset;
      const amount=assetAmount(Object.hasOwn(amounts,symbol)?amounts[symbol]:undefined,asset);
      if (amount===0n) continue;
      if (++activeAssets>basketAssetLimit)
        throw new RangeError('Group '+(index+1)+' supports up to '+basketAssetLimit+' stocks per basket.');
      const terms=draft.terms?.[symbol];
      const scale=10n**BigInt(decimals);
      const assetCost=usdc(terms?.cost,symbol+' unit cost');
      cost+=ceilDiv(amount*assetCost,scale);
      if (terms.reference) {
        const value=amount*usdc(terms.reference,symbol+' unit reference')/scale;
        reference+=value;
        estimatedValue+=value;
      } else {
        completeReference=false;
        estimatedValue+=amount*assetCost/scale;
      }
      assets[symbol]=amount;
      totalAssets.set(symbol,(totalAssets.get(symbol)??0n)+amount*BigInt(count));
    }
    if (!Object.keys(assets).length) throw new RangeError('Enter stock quantities in group '+(index+1)+'.');
    const bidBase=completeReference?minimum(cost,reference):cost;
    const suggestedBid=dexOnly?0n:maximum(1n,bidBase*percentage/100_000_000n);
    const effectiveBid=dexOnly||bid===undefined||bid===''?suggestedBid:usdc(bid,'Group '+(index+1)+' bid');
    if (!effectiveBid&&!dexOnly) throw new RangeError('Each posted bid must be above zero.');
    return {count,assets,bid:money(effectiveBid),suggestedBid:money(suggestedBid),cost:money(cost),
      exposure:maximum(cost,effectiveBid),rawBid:effectiveBid,reference:completeReference?reference:null,estimatedValue,costRaw:cost};
  });
  if (draft.policy!==undefined) validatePolicy(draft.policy,groups,catalog);

  const exposures=groups.flatMap(group=>Array(group.count).fill(group.exposure)).sort(descending);
  const bids=groups.flatMap(group=>Array(group.count).fill(group.rawBid));
  const worst=sum(exposures.slice(0,threshold));
  const estimatePrice=(total)=>maximum(10_000n,ceilDiv(total,BigInt(threshold)*(10_000n-feeRate))*10_000n);
  const modeledCost=worst+fees+setupPerSale;
  const target=customTarget??ceilDiv(modeledCost,10n);
  const breakEven=estimatePrice(modeledCost);
  const suggested=estimatePrice(modeledCost+target);
  const price=draft.price?usdc(draft.price,'Commit price'):suggested;
  if (!price) throw new RangeError('Enter a commit price above zero.');
  const fullReserve=sum(bids);
  const reserve=reservePolicy==='top-k'?sum(bids.slice().sort(descending).slice(0,threshold)):fullReserve;
  const budget=!dexOnly&&draft.budget?usdc(draft.budget,'Reserve budget'):reserve;
  const gross=price*BigInt(threshold);
  const feePerPack=feeAt(price);
  const platformFee=feePerPack*BigInt(threshold);
  const sellerProceeds=gross-platformFee;
  const margin=sellerProceeds-modeledCost;
  let salesToCoverSetup=openingFees===0n?0:null;
  let saleExposure=0n;
  for (let units=1;single&&salesToCoverSetup===null&&units<=lotCount;units++) {
    saleExposure+=exposures[units-1]+fees;
    if ((price-feePerPack)*BigInt(units)-saleExposure>=openingFees) salesToCoverSetup=units;
  }
  let additionalWalletsToTarget=margin>=target?0:null;
  let exposure=worst;
  for (let slots=threshold+1;!single&&additionalWalletsToTarget===null&&slots<=lotCount;slots++) {
    exposure+=exposures[slots-1];
    if ((price-feePerPack)*BigInt(slots)-exposure-fees>=target) additionalWalletsToTarget=slots-threshold;
  }
  const basis=sum(groups.map(group=>group.costRaw*BigInt(group.count)));
  const valueBeforeDrop=sum(groups.map(group=>group.estimatedValue*BigInt(group.count)));
  const valueAfterDrop=valueBeforeDrop*(100_000_000n-drop)/100_000_000n;
  const allReferences=groups.every(group=>group.reference!==null);
  const totalReference=allReferences?sum(groups.map(group=>group.reference*BigInt(group.count))):null;
  return {groups,totalAssets,lotCount,threshold,suggestedThreshold,price:money(price),priceRaw:price,reserveRaw:reserve,
    suggestedPrice:money(suggested),breakEvenPrice:money(breakEven),targetProfit:money(target),budget:money(budget),
    profitShortfall:money(maximum(0n,target-margin)),additionalWalletsToTarget,
    openingFees:money(openingFees),plannedSales,setupPerSale:money(setupPerSale),salesToCoverSetup,
    capitalRequired:money(basis+reserve),underfill:{drop:money(drop),fees:money(cancellationFees),basis:money(basis),
      valueBeforeDrop:money(valueBeforeDrop),valueAfterDrop:money(valueAfterDrop),
      result:money(valueAfterDrop-basis-cancellationFees),usesCostBasis:!allReferences},
    reserve:money(reserve),fullReserve:money(fullReserve),reserveSavings:money(fullReserve-reserve),shortfall:money(maximum(0n,reserve-budget)),canOpen:budget>=reserve,fees:money(fees),
    worstExposure:money(worst),worstMargin:money(margin),gross:money(gross),sellerFeeBps,
    feePerPack:money(feePerPack),platformFee:money(platformFee),sellerProceeds:money(sellerProceeds),
    estimatedMargin:money(sellerProceeds-ceilDiv(sum(exposures)*BigInt(threshold),BigInt(lotCount))-fees-setupPerSale),
    referenceAverage:allReferences?money(totalReference/BigInt(lotCount)):null,cash:cashOutcomes(bids,price)};
}
