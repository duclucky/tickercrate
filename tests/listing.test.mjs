import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateListing } from '../src/listing.mjs';

const catalog=[{symbol:'AAPLc',decimals:8},{symbol:'NVDAc',decimals:8}];
const listing={
  groups:[
    {count:30,amounts:{AAPLc:'0.15'},bid:'17'},
    {count:20,amounts:{NVDAc:'0.1'},bid:'19'},
    {count:10,amounts:{AAPLc:'0.2',NVDAc:'0.05'},bid:'28'},
  ],
  terms:{AAPLc:{cost:'120',reference:'120'},NVDAc:{cost:'200',reference:'200'}},
  fees:'20',target:'20',bidPercent:'90',
};

test('a market-exit listing prices inventory without requiring a cash reserve',()=>{
  const quote=evaluateListing({...listing,dexOnly:true,budget:'0'},catalog);
  assert.deepEqual([quote.reserve,quote.price,quote.worstExposure,quote.canOpen],['0','22.8','1100',true]);
  assert.deepEqual(quote.groups.map(group=>group.bid),['0','0','0']);
});

test('the shared listing calculator fills suggested inputs and recomputes the final offer',()=>{
  const quote=evaluateListing(listing,catalog);
  assert.deepEqual([quote.threshold,quote.price,quote.reserve,quote.worstExposure,quote.worstMargin],
    [50,'22.8','1170','1100','20']);
  assert.deepEqual(quote.groups.map(group=>group.suggestedBid),['16.2','18','30.6']);
  assert.equal(quote.cash.averageBid,'19.5');
  assert.equal(quote.referenceAverage,'21.333333');
  assert.equal(quote.cash.atLeastEntryCount,10);
  const changed=evaluateListing({...listing,price:'20',budget:'1000'},catalog);
  assert.deepEqual([changed.price,changed.suggestedPrice,changed.worstMargin,changed.shortfall,changed.canOpen],
    ['20','22.8','-120','170',false]);
});

test('pricing uses the more expensive exit per lot and rounds the suggestion up',()=>{
  const quote=evaluateListing({
    groups:[{count:2,amounts:{AAPLc:'0.15'},bid:'21.001'},{count:1,amounts:{NVDAc:'0.1'}}],
    terms:listing.terms,fees:'0',target:'0',bidPercent:'90',
  },catalog);
  assert.deepEqual([quote.threshold,quote.suggestedPrice,quote.worstExposure,quote.worstMargin], [2,'21.01','42.002','0.018']);
  assert.equal(quote.groups[1].bid,'18');
  assert.throws(()=>evaluateListing({...listing,threshold:61},catalog),/threshold/i);
  assert.throws(()=>evaluateListing({...listing,terms:{}},catalog),/cost/i);
});

test('a capped reserve covers the largest assignable cash bids without changing price or margin',()=>{
  const draft={...listing,price:'20',groups:listing.groups.map((group,index)=>({...group,bid:['16','18','21'][index]}))};
  const full=evaluateListing(draft,catalog);
  const reduced=evaluateListing(draft,catalog,'top-k');
  assert.deepEqual([full.reserve,reduced.reserve,reduced.reserveSavings,reduced.price,reduced.worstMargin],
    ['1050','890','160','20',full.worstMargin]);
});

test('the template estimates inventory loss on underfill and prices a positive filled-round target',()=>{
  const quote=evaluateListing({...listing,target:'',underfillDrop:'20',underfillFees:'3',price:'20'},catalog,'top-k');
  assert.deepEqual([quote.targetProfit,quote.breakEvenPrice,quote.suggestedPrice,quote.profitShortfall],
    ['112','22.4','24.64','232']);
  assert.deepEqual(quote.underfill,{
    drop:'20',fees:'3',basis:'1280',valueBeforeDrop:'1280',valueAfterDrop:'1024',result:'-259',
    usesCostBasis:false,
  });
  assert.equal(quote.capitalRequired, '2280');
});

test('underfill compares stressed reference value with the entire purchase basis and respects old drafts',()=>{
  const draft={...listing,terms:{AAPLc:{cost:'120',reference:'100'},NVDAc:{cost:'200'}},
    price:'22.8',target:'0',underfillDrop:'25',underfillFees:'0'};
  const quote=evaluateListing(draft,catalog,'top-k');
  assert.equal(quote.underfill.valueBeforeDrop,'1150');
  assert.equal(quote.underfill.result,'-417.5');
  assert.equal(quote.underfill.usesCostBasis,true);
  assert.equal(quote.additionalWalletsToTarget,0);
  assert.throws(()=>evaluateListing({...draft,underfillDrop:'101'},catalog),/price drop/i);
});

test('the quote only suggests a higher threshold when the inventory can support the profit target',()=>{
  const draft={...listing,groups:[{count:4,amounts:{AAPLc:'1'},bid:'4'}],
    terms:{AAPLc:{cost:'5'}},threshold:2,price:'7',fees:'1',target:'5'};
  assert.equal(evaluateListing(draft,catalog).additionalWalletsToTarget,1);
  assert.equal(evaluateListing({...draft,price:'4'},catalog).additionalWalletsToTarget,null);
});

test('single lots price one sale and count the worst allocation that covers setup',()=>{
  const draft={...listing,groups:[{count:1,amounts:{AAPLc:'0.15'},bid:'17'}],
    fees:'1',openingFees:'2',target:'2',price:'21'};
  const quote=evaluateListing(draft,catalog,'full','single');
  assert.deepEqual([quote.price,quote.suggestedPrice,quote.salesToCoverSetup,quote.reserve,quote.underfill.fees],
    ['21','23',1,'17','2']);
  assert.equal(evaluateListing({...draft,price:'19'},catalog,'full','single').salesToCoverSetup,null);
});

test('single pricing recovers setup over editable planned sales and flags a shortfall',()=>{
  const draft={...listing,dexOnly:true,groups:[{count:5,amounts:{AAPLc:'0.1'}}],
    fees:'1',openingFees:'10',target:'',price:'15'};
  const estimate=evaluateListing(draft,catalog,'full','single');
  assert.deepEqual([estimate.plannedSales,estimate.breakEvenPrice,estimate.suggestedPrice,estimate.salesToCoverSetup],
    [3,'16.34','17.97',5]);
  const planned=evaluateListing({...draft,plannedSales:5},catalog,'full','single');
  assert.equal(planned.breakEvenPrice,'15');
  assert.throws(()=>evaluateListing({...draft,plannedSales:6},catalog,'full','single'),/planned sales/i);
});

test('catalog can exceed four tokens while a basket with five tokens is rejected',()=>{
  const more=[...catalog,...['MSFTc','TSLAc','AMZNc'].map(symbol=>({symbol,decimals:8}))];
  const terms=Object.fromEntries(more.map(({symbol})=>[symbol,{cost:'1'}]));
  const amounts=Object.fromEntries(more.map(({symbol})=>[symbol,'0.01']));
  assert.throws(()=>evaluateListing({...listing,threshold:2,dexOnly:true,terms,
    groups:[{count:2,amounts}]},more),/up to 4/i);
  delete amounts.NVDAc;
  assert.equal(evaluateListing({...listing,threshold:2,dexOnly:true,terms,
    groups:[{count:2,amounts}]},more).totalAssets.size,4);
});

test('seller fees come out of displayed proceeds and increase the gross target price',()=>{
  const draft={...listing,dexOnly:true,groups:[{count:2,amounts:{AAPLc:'0.1'}}],threshold:2,
    fees:'0',target:'0',price:'20'};
  const group=evaluateListing(draft,catalog,'full','group',200);
  assert.deepEqual([group.price,group.gross,group.platformFee,group.sellerProceeds,group.breakEvenPrice,group.worstMargin],
    ['20','40','0.8','39.2','12.25','15.2']);
  const single=evaluateListing(draft,catalog,'full','single',200);
  assert.deepEqual([single.price,single.platformFee,single.sellerProceeds],['20','0.4','19.6']);
});
