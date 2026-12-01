import { createWallet, mountWalletMenu } from './wallet.js?v=wallet-menu';
import { evaluateListing, templateGroups } from './listing.mjs';
import { estimateWithSampleCosts, mountHelp, mountListingTemplates, samplePricingText } from './listing-editor.js';
import { mountPackFocus, mountPackOpening } from './pack-opening.js?v=pack-focus';
import { mountDexExit } from './dex-exit.js';
import { mountMarketFreshness, refreshMarketMessage } from './market-freshness.js';

const $=id=>document.getElementById(id);
const get=(tag,text='')=>Object.assign(document.createElement(tag),{textContent:text});
const provider=window.ethereum;
const wallet=createWallet(provider);
const walletMenu=mountWalletMenu($('single-connect'),{connect,logout});
const controls=$('single-app');
const addHelp=mountHelp(controls,{
  'single-actor':'Use the sponsor to list, close and recover. Use a buyer to open a pack.',
  'single-pool':'Choose a pool that currently has packs for sale.',
  'single-adapter':'Use a funded Chainlink VRF adapter that the factory has approved.',
  'single-price':'The fixed USDC amount charged for one pack. Leave blank to use the suggestion.',
  'single-target':'Profit you aim to make per sale. Leave blank for 10% of the modeled cost.',
  'single-fees':'Estimate the costs you pay each time someone opens a pack.',
  'single-setup':'Estimate one-time costs such as preparing and funding the pool.',
  'single-planned-sales':'How many packs you expect to sell to recover setup costs. Leave blank to use half the inventory, rounded up.',
  'single-drop':'See how a decline in token prices could affect your inventory if nothing sells.',
});
const params=new URLSearchParams(location.search);
let selection=params.get('pool')??'', account=null, meta, pool, busy=false, quote, review;
let setTemplateBusy;
const focusedPack=mountPackFocus('Single Pack');
let focusedPurchase;
let starterLoaded=false;
let editorOpen=params.get('view')==='create';
const freshness=mountMarketFreshness($('single-freshness'),syncTradeControls);
function syncTradeControls() {
  for (const control of controls.querySelectorAll('[data-action="buy"],[data-single-swap]')) {
    control.disabled=busy||freshness.stale;
  }
}
const trim=id=>$(id).value.trim();
const recipeKey=()=>['single-pack-draft-v1',meta.mode,...meta.assets.map(asset=>asset.address)].join(':');
const testnet=()=>meta?.mode==='sepolia';
const scope=(owner=account)=>'?'+new URLSearchParams(testnet()?{id:selection,wallet:owner??''}:{id:selection,buyer:$('single-actor').value});
const cash=amount=>amount+' USDC';
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function status(message,error=false) {
  $('single-status').textContent=message;
  $('single-status').classList.toggle('error',error);
}
async function api(path,body) {
  const res=await fetch(path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const result=await res.json();
  if (!res.ok) throw new Error(result.error);
  return result;
}
const requestSwap=(scope,body)=>api('/api/dex/swap'+scope,body);
const dexExit=mountDexExit({request:requestSwap,isStale:()=>freshness.stale,async execute(scope,body,owner) {
  const result=await requestSwap(scope,body);
  if (testnet()) await wallet.send(owner,result.transactions,confirmed);
},onSettled:()=>refresh(true)});
function changeId(id) {
  selection=id;
  const query=new URLSearchParams(location.search);
  if (id) query.set('pool',id);
  else query.delete('pool');
  history.replaceState(null,'','/single'+(query.size?'?'+query:''));
}
function input(label,attr,value='') {
  const wrap=get('label',label);
  const field=document.createElement('input');
  field.inputMode='decimal';
  const [name,dataset='']=attr.split('=');
  field.dataset[name]=dataset;
  field.value=value;
  wrap.append(field);
  return wrap;
}
function group(values={count:1,amounts:{},bid:''}) {
  const shell=document.createElement('fieldset');
  shell.className='lot-group single-lot';
  shell.dataset.group='';
  const fields=document.createElement('div');
  fields.className='listing-fields';
  const title=get('legend','Basket group');
  fields.append(input('Lot count','count',values.count),input('Buyback per pack (USDC)','bid',values.bid));
  for (const {symbol} of meta.assets) {
    fields.append(input(symbol+' per pack','amount='+symbol,values.amounts[symbol]??''));
  }
  const remove=get('button','Remove group');
  remove.type='button';
  remove.className='secondary';
  remove.addEventListener('click',()=>{
    if ($('single-groups').childElementCount<=1) return;
    shell.remove();
    update();
  });
  shell.append(title,fields,remove);
  $('single-groups').append(shell);
  addHelp(shell);
  if (meta.dexOnly) shell.querySelector('[data-bid]').closest('.field-with-help').hidden=true;
}
function draft() {
  const terms=Object.fromEntries([...$('single-costs').children].map(row=>[row.dataset.asset,{
    cost:row.querySelector('[data-cost]').value.trim(),reference:row.querySelector('[data-reference]').value.trim(),
  }]));
  const groups=[...$('single-groups').children].map(row=>{
    const amounts={};
    for (const leg of row.querySelectorAll('[data-amount]')) {
      const symbol=leg.dataset.amount;
      if (!leg.value.trim()) continue;
      amounts[symbol]=leg.value.trim();
    }
    return {count:Number(row.querySelector('[data-count]').value),amounts,bid:row.querySelector('[data-bid]').value.trim()};
  });
  return {groups,terms,fees:trim('single-fees')||'0',openingFees:trim('single-setup')||'0',
    plannedSales:trim('single-planned-sales')?Number(trim('single-planned-sales')):undefined,
    target:trim('single-target'),price:trim('single-price'),underfillDrop:trim('single-drop'),bidPercent:'90',dexOnly:meta.dexOnly===true};
}
function update() {
  if (!meta) return;
  try { sessionStorage.setItem(recipeKey(),JSON.stringify({...draft(),adapter:trim('single-adapter')})); }
  catch { /* Keep the current form available when browser storage is disabled. */ }
  estimate();
}
function restore() {
  let saved;
  try { saved=JSON.parse(sessionStorage.getItem(recipeKey())); }
  catch { saved=null; }
  starterLoaded=testnet()&&!saved;
  for (const item of saved?.groups?.length?saved.groups:starterLoaded?templateGroups('one',meta.assets,'single'):[undefined]) group(item);
  for (const {symbol,sampleCost} of meta.assets) {
    const row=document.createElement('fieldset');
    row.className='asset-terms';
    row.dataset.asset=symbol;
    const fields=get('div');
    fields.className='listing-fields';
    fields.append(input('Unit cost (USDC)','cost='+symbol,saved?.terms?.[symbol]?.cost??sampleCost??''),
      input('Reference (optional)','reference='+symbol,saved?.terms?.[symbol]?.reference??sampleCost??''));
    row.append(get('legend',symbol),fields);
    $('single-costs').append(row);
  }
  addHelp($('single-costs'));
  if (!saved) return;
  for (const [id,key] of Object.entries({'single-adapter':'adapter','single-price':'price','single-target':'target',
    'single-fees':'fees','single-setup':'openingFees','single-planned-sales':'plannedSales','single-drop':'underfillDrop'})) {
    if (saved[key]!==undefined) $(id).value=saved[key];
  }
}
function economics(q) {
  const list=document.createElement('dl');
  const sales=q.salesToCoverSetup;
  const metrics=[
    ['Price per pack',cash(q.price)],['Suggested price',cash(q.suggestedPrice)],['Break-even per pack',cash(q.breakEvenPrice)],
    ...(q.sellerFeeBps?[['Seller fee ('+(q.sellerFeeBps/100)+'%)',cash(q.platformFee)],
      ['Seller proceeds after fee',cash(q.sellerProceeds)]]:[]),
    ['Profit target per pack',cash(q.targetProfit)],['Lowest modeled profit per sale',cash(q.worstMargin)],
    ...(q.openingFees==='0'?[]:[['Setup per pack at '+q.plannedSales+' planned sales',cash(q.setupPerSale)],
      ['Sales to cover setup costs',sales==null?'Can’t recover setup at this price':String(sales)]]),
    ...(meta.dexOnly?[['Stock cost',cash(q.capitalRequired)]]:
      [['USDC reserved for buybacks',cash(q.reserve)],['Stock cost + USDC reserve',cash(q.capitalRequired)]]),
    ['If nothing sells and prices fall '+q.underfill.drop+'%',cash(q.underfill.result)],
  ];
  for (const [label,value] of metrics) list.append(get('dt',label),get('dd',value));
  return list;
}
function estimate() {
  quote=null;
  const container=$('single-quote');
  const starterQuote=$('single-starter-quote');
  starterQuote.hidden=true;
  const fields=draft();
  try {
    if (meta.assets.length>4) {
      for (const row of $('single-costs').children) row.hidden=!fields.groups.some(group=>Number(group.amounts[row.dataset.asset])>0);
    }
    $('single-planned-sales').placeholder=String(Math.max(1,Math.ceil(fields.groups.reduce((total,group)=>total+group.count,0)/2)));
    const result=evaluateListing(fields,meta.assets,'full','single',meta.sellerFeeBps??0);
    quote={fields,result};
    $('single-price').placeholder=result.suggestedPrice;
    $('single-target').placeholder=result.targetProfit;
    container.replaceChildren(economics(result));
    if (result.profitShortfall!=='0') container.append(get('p','Current price misses the target by '+cash(result.profitShortfall)+' per sale.'));
  } catch(error) {
    const sample=testnet()&&estimateWithSampleCosts(fields,meta.assets,'full','single',meta.sellerFeeBps??0);
    if (sample) {
      starterQuote.hidden=false;
      starterQuote.textContent=samplePricingText(sample);
      container.replaceChildren(get('p','Add your unit costs to calculate the final price.'));
    } else container.replaceChildren(get('p',error.message));
  }
  $('single-apply-price').hidden=!quote||quote.result.profitShortfall==='0';
  const sponsorReady=testnet()?!!account:$('single-actor').value==='0';
  $('single-list').disabled=!meta?.enabled||!sponsorReady||!quote||busy;
  setTemplateBusy?.(busy);
}
function button(label,action,index) {
  const el=get('button',label);
  el.type='button';
  el.className='secondary';
  el.dataset.action=action;
  el.disabled=busy;
  el.addEventListener('click',()=>act({action,index},el));
  return el;
}
function basket(lot) {return lot.assets.map(leg=>leg.quantity+' '+leg.symbol).join(' + ');}
function editorVisibility() {
  const show=meta?.enabled&&(testnet()?editorOpen:$('single-actor').value==='0');
  $('single-form').hidden=!show;
  $('single-toggle-create').setAttribute('aria-expanded',String(!!show));
  $('single-toggle-create').textContent=show?'Hide listing form':'List a pool';
  controls.classList.toggle('shop-only',!show);
}
function poolSummary() {
  const offer=get('div');
  offer.className='single-offer';
  const headline=get('div');
  headline.append(get('span','Price per pack'),get('strong',cash(pool.price)));
  const badge=get('span',['Draft','Open','Closed'][pool.state]);
  badge.className='badge'+(pool.state===1?' badge-open':'');
  const figures=get('dl');
  for (const [key,value] of [['Available',pool.available],['Purchased',pool.sold]]) {
    figures.append(get('dt',key),get('dd',String(value)));
  }
  offer.append(headline,badge,figures);
  return offer;
}
const orderRows=new Map();
let orderScope;
function renderOrders() {
  if (focusedPurchase&&focusedPurchase.scope!==scope()) focusedPack.close(focusedPurchase);
  const list=$('single-order-list');
  const scopeKey=pool?pool.id+':'+(testnet()?account?.toLowerCase():$('single-actor').value):null;
  if (orderScope!==scopeKey) {
    list.replaceChildren();
    orderRows.clear();
    orderScope=scopeKey;
  }
  $('single-orders').hidden=!pool;
  if (!pool) return;
  $('single-empty-orders').hidden=!!pool.orders.length;
  const indexes=new Set(pool.orders.map(order=>order.index));
  for (const [index,row] of orderRows) {
    if (indexes.has(index)) continue;
    row.item.remove();
    orderRows.delete(index);
  }
  for (const order of pool.orders) {
    let row=orderRows.get(order.index);
    if (!row) {
      const item=get('article');
      item.className='single-order';
      const stage=get('div');
      stage.className='pack-opening';
      const details=get('div');
      details.className='single-order-details';
      item.append(get('h4','Pack '+(order.index+1)),stage,details);
      row={item,opening:mountPackOpening(stage),details};
      orderRows.set(order.index,row);
      list.prepend(item);
    }
    const refundedOrExpiring=order.canRefund||order.outcome>=4;
    let waiting;
    if (!refundedOrExpiring&&order.outcome===0) {
      if (order.index>pool.head) waiting='Queued behind earlier openings';
      else waiting=pool.ready?'Randomness received. Allocating basket…':'Waiting for Chainlink VRF';
    }
    const view={waiting,assigned:order.lot?.assets};
    row.opening.update(order.requestId,view);
    if (focusedPurchase?.scope===scope()&&focusedPurchase?.requestId===order.requestId) {
      if (waiting||view.assigned) focusedPack.update(focusedPurchase,view);
      else focusedPack.close(focusedPurchase);
    }
    const detailKey=JSON.stringify([order.requestId,order.outcome,order.active,order.until,order.lot?.bid,order.canRefund]);
    if (row.detailKey!==detailKey) {
      const details=[get('p','VRF request '+order.requestId)];
      details[0].className='mono';
      if (order.active) details.push(get('p','Buyback ends '+new Date(order.until*1000).toLocaleString()));
      if (order.outcome===1) {
        details.push(button('Claim basket','stock',order.index));
        if (order.active) details.push(button('Take '+cash(order.lot.bid),'cash',order.index));
      }
      if (order.outcome===2) {
        details.push(get('p','Stock claimed'));
        if (order.active) details.push(button('Sell back for '+cash(order.lot.bid),'sell',order.index));
        if (meta.dex) {
          const swap=get('button','Swap to USDC');
          swap.type='button';
          swap.className='secondary';
          swap.dataset.singleSwap='';
          swap.addEventListener('click',()=>{
            if (!busy&&!freshness.stale) dexExit.open({assets:order.lot.assets,scope:scope(),account,orderIndex:order.index});
          });
          details.push(swap);
        }
      }
      if (order.outcome===3) details.push(get('p','Paid '+cash(order.lot.bid)));
      if (order.canRefund) {
        details.push(get('p','Randomness timed out. Your full payment is available.'));
        details.push(button('Claim '+cash(pool.price)+' refund','refund',order.index));
      }
      if (order.outcome===5) details.push(get('p','Refunded '+cash(pool.price)));
      row.details.replaceChildren(...details);
      row.detailKey=detailKey;
    }
    for (const action of row.details.querySelectorAll('button')) action.disabled=busy;
  }
}
function render() {
  const target=$('single-overview');
  const inventoryPanel=$('single-inventory');
  target.replaceChildren();
  inventoryPanel.replaceChildren();
  renderOrders();
  if (!pool) {
    const empty=get('div');
    empty.className='single-empty';
    const open=meta?.salePoolIds?.length;
    empty.append(get('h3',open?'Choose a pool':'No packs on sale'),
      get('p',open?'Select a pool to see its inventory and price.':'Pools appear here when sellers open them for purchases.'));
    target.append(empty);
    return;
  }
  const actions=document.createElement('div');
  actions.className='actions';
  if (pool.state===1&&pool.available&&pool.safe) {
    actions.append(pool.remainingRequests===0?get('p','New openings are paused because the shared VRF request budget is exhausted.'):
      button('Open pack for '+cash(pool.price),'buy'));
  }
  if (!testnet()&&pool.pending) actions.append(button('Simulate VRF draw','simulate'));
  if (!pool.managedRandomness) {
    if (pool.canExpire) actions.append(button('Process expired order','process'));
    else if (testnet()&&pool.ready) actions.append(button('Process available draw','process'));
  }
  if (pool.isSponsor&&pool.state!==2) actions.append(button('Close pool','close'));
  if (pool.isSponsor&&pool.state===2&&pool.free!=='0') actions.append(button('Withdraw '+cash(pool.free),'withdraw'));
  if (pool.pending) target.append(get('p',pool.pending+' paid opening'+(pool.pending===1?' is':'s are')+' awaiting allocation.'));
  if (!pool.safe) target.append(get('p','This pool includes an unlisted asset.'));
  target.append(poolSummary(),actions);
  const inventory=document.createElement('ul');
  inventory.className='single-inventory';
  for (const lot of pool.lots) {
    const entry=get('li',basket(lot)+' · '+(lot.bid==='0'?'Uniswap v3':cash(lot.bid)+' buyback'));
    if (lot.assigned) entry.append(' · Assigned');
    if (lot.recovered) entry.append(' · Recovered');
    if (pool.isSponsor&&lot.recoverable) entry.append(button('Recover basket '+(lot.index+1),'recover',lot.index));
    inventory.append(entry);
  }
  if (pool.lots.length) inventoryPanel.append(get('h3','Pool inventory'),inventory);
  if (testnet()) {
    const explorer=get('a','View pool contract');
    explorer.href='https://sepolia.basescan.org/address/'+pool.id;
    explorer.target='_blank';
    explorer.rel='noopener';
    inventoryPanel.append(explorer);
  }
  syncTradeControls();
}
let pickerKey;
let expandLinkedHistory=params.has('pool');
function syncPoolPickers() {
  const saleIds=new Set(meta.salePoolIds??[]);
  if (pool&&(pool.state!==1||!pool.available||!pool.safe||pool.remainingRequests===0)) saleIds.delete(pool.id);
  const open=meta.pools.filter(row=>saleIds.has(row.id));
  const past=meta.pools.filter(row=>!saleIds.has(row.id));
  const openPicker=$('single-pool'), pastPicker=$('single-past-pool');
  const key=JSON.stringify([open.map(row=>row.id),past.map(row=>row.id)]);
  if (key!==pickerKey) {
    const items=rows=>rows.map(row=>new Option('Pool '+row.id.slice(0,10),row.id));
    openPicker.replaceChildren(new Option('Select a pool',''),...items(open));
    pastPicker.replaceChildren(new Option('Select a past pool or draft',''),...items(past));
    pickerKey=key;
  }
  openPicker.value=saleIds.has(selection)?selection:'';
  pastPicker.value=past.some(row=>row.id===selection)?selection:'';
  $('single-market-picker').hidden=!open.length;
  $('single-pool-history').hidden=!past.length;
  if (expandLinkedHistory&&pastPicker.value) $('single-pool-history').open=true;
  expandLinkedHistory=false;
}
let refreshing=0;
async function refresh(updateList=false) {
  const generation=++refreshing;
  try {
    if (updateList) {
      const latest=await api('/api/singles?view=market');
      if (generation!==refreshing) return;
      meta=latest;
      if (!selection&&meta.salePoolIds?.length) changeId(meta.salePoolIds.at(-1));
    }
    const data=selection&&meta.enabled?await api('/api/single'+scope()):null;
    if (generation!==refreshing) return;
    freshness.confirm(data?.block);
    if (!updateList&&pool&&pool?.block===data?.block&&pool?.id===data?.id&&pool?.isSponsor===data?.isSponsor) return;
    pool=data;
    syncPoolPickers();
    render();
  } catch(error) {
    if (generation!==refreshing) return;
    freshness.fail();
    throw error;
  }
}
async function confirmed(hash) {
  for (let attempt=0;attempt<60;attempt++) {
    const {status}=await api('/api/receipt?hash='+encodeURIComponent(hash));
    if (status==='success') return;
    if (status==='reverted') throw new Error('The transaction reverted.');
    await delay(1800);
  }
  throw new Error('The transaction is still pending. Refresh before retrying.');
}
async function execute(body,owner=account) {
  const result=await api('/api/single/action'+scope(owner),body);
  if (!testnet()) return result;
  const hash=await wallet.send(owner,result.transactions,confirmed);
  if (body.action!=='create') return {hash};
  for (let attempt=0;attempt<45;attempt++) {
    const result=await api('/api/single/transaction?hash='+encodeURIComponent(hash));
    if (result?.id) return result;
    await delay(2000);
  }
  throw new Error('The pool is awaiting confirmations. Refresh and select the draft to resume.');
}
async function act(body,trigger) {
  if (busy) return;
  if (body.action==='buy'&&freshness.stale) {status(refreshMarketMessage,true);return;}
  if (testnet()&&!account) { status('Connect a wallet to continue.',true);return; }
  const focus=body.action==='buy'?{scope:scope()}:null;
  if (focus) {
    focusedPurchase=focus;
    focusedPack.start(focus,trigger,{heading:'Confirm purchase',waiting:testnet()?
      'Review the purchase in your wallet.':'Submitting your purchase…'});
  }
  busy=true;
  render();
  estimate();
  try {
    status('Confirming the transaction…');
    const result=await execute(body);
    if (focus&&focusedPack.isOpen(focus)) {
      focusedPack.update(focus,{waiting:'Purchase confirmed. Preparing your opening…'});
      const purchase=await api('/api/single/purchase'+focus.scope+'&hash='+encodeURIComponent(result.hash??result.transaction)).catch(()=>null);
      if (purchase) focus.requestId=purchase.requestId;
      else focusedPack.close(focus);
    }
    await refresh(true);
    status('Transaction confirmed.');
  } catch(error) {
    if (focus) focusedPack.close(focus);
    status(error.message,true);
  }
  finally {busy=false;render();estimate();}
}
$('single-form').addEventListener('input',update);
$('single-add').addEventListener('click',()=>{if ($('single-groups').childElementCount<100) group();update();});
$('single-apply-price').addEventListener('click',()=>{if (quote) $('single-price').value=quote.result.suggestedPrice;update();$('single-price').focus();});
function refreshSelection() {
  pool=null;
  render();
  editorVisibility();
  estimate();
  return refresh().catch(error=>status(error.message,true));
}
function setWalletAccount(next) {
  if (next?.toLowerCase()===account?.toLowerCase()) return false;
  account=next;
  walletMenu(account);
  return true;
}
$('single-pool').addEventListener('change',()=>{changeId($('single-pool').value);refreshSelection();});
$('single-past-pool').addEventListener('change',()=>{changeId($('single-past-pool').value);refreshSelection();});
$('single-actor').addEventListener('change',refreshSelection);
$('single-toggle-create').addEventListener('click',()=>{
  editorOpen=!editorOpen;
  editorVisibility();
});
async function connect() {
  try {
    if (setWalletAccount(await wallet.connect())) await refreshSelection();
  }
  catch(error) {status(error.message,true);}
}
function logout() {
  wallet.logout();
  if (setWalletAccount(null)&&meta) refreshSelection();
}
wallet.onAccountChange(next=>{
  if (setWalletAccount(next)&&meta) refreshSelection();
});
$('single-form').addEventListener('submit',async event=>{
  event.preventDefault();
  estimate();
  if ($('single-list').disabled||!quote) return;
  const candidate={...quote,owner:account};
  if (meta.dexOnly) {
    busy=true;
    estimate();
    status('Checking Uniswap v3 routes…');
    try {
      const {routes}=await api('/api/dex/check',{draft:candidate.fields,kind:'single'});
      if (JSON.stringify(candidate.fields)!==JSON.stringify(draft())) {
        status('The inventory changed. Check the revised listing.');
        return;
      }
      status('Verified '+routes.length+' token-size routes to USDC.');
    } catch(error) {status(error.message,true);return;}
    finally {busy=false;estimate();}
    if ($('single-list').disabled) return;
  }
  if (testnet()&&candidate.owner?.toLowerCase()!==account?.toLowerCase()) {
    status('Your account changed. Review the listing again.',true);
    return;
  }
  review=candidate;
  const details=$('single-review-details');
  details.replaceChildren(economics(review.result));
  const inventory=document.createElement('ul');
  for (const row of review.fields.groups) inventory.append(get('li',row.count+' × '+
    Object.entries(row.amounts).map(([symbol,amount])=>amount+' '+symbol).join(' + ')));
  details.append(inventory);
  if (meta.dexOnly) details.append(get('p','All listed quantities have a verified Uniswap v3 route to USDC.'));
  $('single-review').showModal();
});
$('single-back').addEventListener('click',()=>$('single-review').close());
$('single-confirm').addEventListener('click',async()=>{
  if (busy||!review) return;
  const {owner,fields,result}=review;
  review=null;
  $('single-review').close();
  if (testnet()&&owner?.toLowerCase()!==account?.toLowerCase()) {
    status('Your account changed. Review the listing again.',true);
    return;
  }
  const draftToFund={...fields,price:result.price};
  busy=true;
  estimate();
  try {
    status('Preparing the pool…');
    if (!(pool?.state===0&&pool?.isSponsor)) {
      const {id}=await execute({action:'create',draft:draftToFund,adapter:trim('single-adapter')},owner);
      changeId(id);
      await refresh(true);
    }
    await execute({action:'fund',draft:draftToFund},owner);
    await refresh(true);
    status('Pool funded and open.');
  } catch(error) {status(error.message,true);}
  finally {busy=false;render();estimate();}
});
try {
  meta=await api('/api/singles?view=market');
  $('single-network').textContent=testnet()?'Base Sepolia':'Local Anvil';
  $('single-connect').hidden=!testnet();
  $('single-toggle-create').hidden=!testnet()||!meta.enabled;
  $('demo-control').hidden=testnet();
  $('single-adapter').closest('.field-with-help').hidden=!testnet()||!!meta.managedAdapter;
  if (testnet()) setWalletAccount(await wallet.restore());
  editorVisibility();
  if (meta.assets.length) restore();
  if (meta.defaultAdapter&&!trim('single-adapter')) $('single-adapter').value=meta.defaultAdapter;
  if (meta.dexOnly) {
    $('single-baskets-title').textContent='Stock baskets';
    $('single-cost-note').hidden=false;
    $('single-cost-note').textContent=testnet()?'Enter what you paid per token.':'Sample token costs are prefilled. You can edit them.';
  }
  setTemplateBusy=mountListingTemplates($('single-template'),meta.assets,'single',presets=>{
    $('single-groups').replaceChildren();
    presets.forEach(group);
    $('single-price').value='';
    $('single-planned-sales').value='';
    update();
  });
  if (starterLoaded) $('single-template-choice').value='one';
  estimate();
  if (!meta.enabled) status('Single-pack pools are awaiting factory deployment on this network.');
  if (!selection&&meta.salePoolIds?.length) changeId(meta.salePoolIds.at(-1));
  await refresh();
  let polling=false;
  setInterval(async ()=>{
    if (polling||busy||document.hidden) return;
    polling=true;
    try { await refresh(!pool?.orders.some(order=>order.outcome===0)); }
    catch { /* The availability banner is updated by refresh. */ }
    finally { polling=false; }
  },5000);
} catch(error) {
  if ($('single-loading')) $('single-overview').replaceChildren(get('p','Unable to load pools. Reload to try again.'));
  status(error.message,true);
} finally { $('single-market').setAttribute('aria-busy','false'); }
