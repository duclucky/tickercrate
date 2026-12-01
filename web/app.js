import { createWallet, mountWalletMenu } from './wallet.js?v=wallet-menu';
import { mountListingEditor } from './listing-editor.js';
import { mountPackFocus, mountPackOpening } from './pack-opening.js?v=pack-focus';
import { mountDexExit } from './dex-exit.js';
import { mountMarketFreshness, refreshMarketMessage } from './market-freshness.js';

const $=id=>document.getElementById(id);
const state={id:new URLSearchParams(location.search).get('round')||'opening',
  buyer:Number(sessionStorage.getItem('packs-wallet')||50),
  view:new URLSearchParams(location.search).get('view')==='create'?'sponsor':'buyer',data:null,busy:false,rounds:[],
  testnet:false,account:null,inventoryView:'slots',inventoryFilter:'all',cardSize:1};
const provider=window.ethereum;
const seriesView=new URLSearchParams(location.search).get('series');
let catalogRefresh=false;
let seriesState={enabled:false,series:[]}, newEdition=true, noticeKey=null;
const noticeStorageKey=(account,id)=>'packs-notice:'+account.toLowerCase()+':'+id;
const selectedSeries=()=>$('series-select').value;
const recipeKey=()=>['packs-series-recipe',seriesState.factory,state.account?.toLowerCase(),selectedSeries()].join(':');
const escapeHtml=value=>String(value).replace(/[&<>]/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;'})[char]);
const wallet=createWallet(provider);
const tradeWallet=mountWalletMenu($('connect'),{connect,logout});
const sponsorWallet=mountWalletMenu($('connect-sponsor'),{connect,logout,prompt:'Connect sponsor wallet'});
let listingEditor;
const stamp=time=>new Intl.DateTimeFormat('en',{dateStyle:'medium',timeStyle:'short'}).format(new Date(time*1000));
const quantity=value=>value+' USDC';
const percent=new Intl.NumberFormat('en',{style:'percent',maximumFractionDigits:1});
const signedCash=value=>quantity(Number(value)>0?'+'+value:value);
const assetList=lot=>lot.assets??[lot];
const contents=lot=>assetList(lot).map(asset=>asset.quantity+' '+asset.symbol).join(' + ');
const isBasket=lot=>assetList(lot).length>1;
const referenceCharts=new Map([['AAPLc','aapl'],['testAAPL','aapl'],['NVDAc','nvda'],['testNVDA','nvda']]);
const cardSizes=['80%','100%','125%'];
const shelf=$('shelf-window');
const opening=mountPackOpening($('round-opening'));
const focusedPack=mountPackFocus('Group Pack');
let focusedCommit;
const freshness=mountMarketFreshness($('market-freshness'),syncTradeControls);
function syncTradeControls() {
  for (const control of document.querySelectorAll('[data-action="commit"],#group-dex-swap')) {
    control.disabled=state.busy||freshness.stale;
  }
}
const markupCache=new WeakMap();
function renderMarkup(node,markup) {
  if (markupCache.get(node)===markup) return false;
  node.innerHTML=markup;
  markupCache.set(node,markup);
  return true;
}
const showStatus=(message,error=false)=>{
  $('status').textContent=message;
  $('status').className=error?'error':'';
};
async function api(path,body) {
  const response=await fetch(path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const value=await response.json();
  if (!response.ok) throw new Error(value.error);
  return value;
}
const scope=()=>'?'+new URLSearchParams(state.testnet?{id:state.id,wallet:state.account||''}:{id:state.id,buyer:state.buyer});
const button=(action,label,alternate=false)=>'<button type="button" class="action'+(alternate?' alt':'')+'" data-action="'+action+'">'+label+'</button>';
const requestSwap=(scope,body)=>api('/api/dex/swap'+scope,body);
const dexExit=mountDexExit({request:requestSwap,isStale:()=>freshness.stale,async execute(scope,body,account) {
  const result=await requestSwap(scope,body);
  const hash=state.testnet?await wallet.send(account,result.transactions,confirmed):result.transaction;
  record(hash);
},onSettled:()=>refresh()});

function choices(d,currentWallet) {
  if (state.testnet&&!currentWallet) return state.account?
    '<p class="dim">Loading wallet details…</p>':'<p class="dim">Connect a Base Sepolia wallet to participate.</p>';
  if (d.status==='Open'&&!d.committed&&d.vrf?.remainingRequests===0)
    return '<p class="dim">New commitments are paused because the shared VRF request budget is exhausted.</p>';
  if (d.status==='Open'&&!d.committed&&d.purchaseEligible===false)
    return '<p class="dim">New commitments are unavailable because this round contains an unlisted asset.</p>';
  if (d.status==='Open'&&!d.committed) return '<button type="button" class="action" data-action="commit" aria-label="Commit '+quantity(d.price)+'"><span>Commit '+quantity(d.price)+'</span><span aria-hidden="true">→</span></button>';
  if (d.status==='Open') return '<p class="dim">Your commitment is confirmed.</p>';
  if (['Expired','Cancelled'].includes(d.status)&&d.committed&&!d.claimed) return (
    d.randomnessExpired?'<p>Randomness timed out. You can claim your full commitment.</p>':'')+button('refund','Claim '+quantity(d.price)+' refund');
  if (['Expired','Cancelled'].includes(d.status)&&d.committed&&d.claimed) return '<p>Refund paid to this wallet.</p>';
  if (d.status==='Expired') return '<p class="dim">This round has expired.</p>';
  if (d.state>=2&&d.state<=4) {
    if (!state.testnet) return button('settle','Run test draw');
    if (d.vrf.managed) {
      if (d.state===2&&(!d.vrf.added||!d.vrf.funded||d.vrf.remainingRequests===0))
        return '<p>Waiting for the shared Chainlink subscription to become available.</p>';
      if (d.state===2) return '<p>The settlement worker will request the Chainlink draw.</p>';
      if (d.state===4||d.drawReady) return '<p>The draw is ready. The settlement worker will allocate stock lots.</p>';
    }
    if (d.state===2) return d.vrf.added&&d.vrf.funded?button('request','Request Chainlink VRF'):'<p>Waiting for a registered, funded VRF subscription.</p>';
    if (d.state===4) return button('allocate','Allocate stock lots');
    return d.drawReady?button('publish','Publish verified random word'):'<p>Chainlink is processing the draw.'+
      (d.randomnessDeadline?' Refunds open if no result arrives by '+stamp(d.randomnessDeadline)+'.':'')+'</p>';
  }
  if (d.assignment&&!d.claimed) return button('stock',assetList(d.assignment).length>1?'Claim basket':'Claim stock')+
    (d.activeBid?button('cash','Take '+quantity(d.assignment.bid),true):'');
  if (d.assignment?.returned) return '<p>Buyback paid to this wallet.</p>';
  if (d.assignment&&d.claimed&&d.activeBid) {
    if (d.assignment.canDeliver===false) return '<p>Return every asset to this wallet to use the buyback.</p>';
    return button('sell','Sell back for '+quantity(d.assignment.bid));
  }
  if (d.assignment&&d.claimed) return '<p>Stock delivered to this wallet.</p>';
  return '<p class="dim">This wallet has no unsettled pack in this round.</p>';
}

function cashPreview(outcomes) {
  if (!outcomes) return '';
  return '<details class="cash-fold"><summary>Cash exit <strong>'+outcomes.minimumBid+'–'+outcomes.maximumBid+' USDC</strong></summary>'+
    '<section class="cash-preview" aria-label="Cash outcomes"><dl>'+
    '<dt>Lowest bid</dt><dd>'+quantity(outcomes.minimumBid)+' <small>('+signedCash(outcomes.minimumDelta)+')</small></dd>'+
    '<dt>Highest bid</dt><dd>'+quantity(outcomes.maximumBid)+' <small>('+signedCash(outcomes.maximumDelta)+')</small></dd>'+
    '<dt>Average bid</dt><dd>'+quantity(outcomes.averageBid)+'</dd>'+
    '<dt>Bid covers entry</dt><dd>'+percent.format(outcomes.atLeastEntryCount/outcomes.lotCount)+'</dd>'+
    '</dl><p class="dim">30-minute buyback after allocation. Full entry refund if underfilled. Network fees excluded.</p></section></details>';
}

function shelfCards(entries) {
  const slots=[];
  const layers=Math.max(0,...entries.map(({lot})=>lot.count));
  for (let layer=0;layer<layers;layer++) {
    for (const entry of entries) if (layer<entry.lot.count) slots.push(entry);
  }
  return '<div class="lot-gallery shelf-stack">'+slots.map(({lot,index},slot)=>{
    const assets=assetList(lot), basket=isBasket(lot), code=assets.map(asset=>asset.symbol).join(' + ');
    const charts=assets.map(asset=>referenceCharts.get(asset.symbol)).filter(Boolean);
    const reference=charts.length?'<span class="slot-snapshot" aria-hidden="true">'+charts.map(chart=>
      '<img src="/cabinet-'+chart+'-chart.svg" alt="" loading="lazy">').join('')+'</span>':'';
    return '<article class="lot-card machine-slot" data-symbol="'+assets[0].symbol+'" data-kind="'+(basket?'basket':'single')+
      '"><button type="button" class="lot-trigger" data-lot-index="'+index+'" tabindex="'+(slot===0?'0':'-1')+
      '" aria-haspopup="dialog" aria-label="View '+lot.label+' details"><span class="lot-front">'+
      '<span class="slot-label"><span class="slot-quote"><span><strong>'+code+'</strong><small>'+lot.label+'</small></span>'+
      '<span class="slot-odds"><strong>'+percent.format(lot.odds)+'</strong><small>Type odds</small></span></span></span>'+
      '<span class="lot-face"><span class="slot-art-label"><strong>'+(basket?'Basket':'Stock')+'</strong>'+
      (lot.bid==='0'?'<small>Market exit · Uniswap v3</small>':'<span class="slot-art-value">'+lot.bid+' <small>USDC</small></span><small>Fixed buyback</small>')+'</span>'+reference+
      '<span class="slot-holdings">'+(charts.length?'<small>Chart snapshot</small>':'')+'<span class="slot-units">'+contents(lot)+'</span></span></span></span>'+
      '</button></article>';
  }).join('')+'</div>';
}

function inventoryCards(entries) {
  return '<div class="lot-gallery">'+entries.map(({lot,index})=>{
    const assets=assetList(lot), basket=isBasket(lot), code=assets.map(asset=>asset.symbol).join(' + ');
    return '<article class="lot-card" data-symbol="'+assets[0].symbol+'" data-kind="'+(basket?'basket':'single')+
      '"><button type="button" class="lot-trigger" data-lot-index="'+index+'" aria-haspopup="dialog" aria-label="View '+lot.label+' details"><span class="lot-front"><span class="lot-face">'+
      '<span class="lot-kind">'+(basket?'Basket':'Single stock')+'</span><strong class="lot-symbol">'+code+'</strong></span>'+
      '<span class="lot-body"><span class="lot-contents">'+contents(lot)+'</span><span class="lot-metrics">'+
      '<span><small>'+ (lot.bid==='0'?'Market exit':'Buyback')+'</small><strong>'+(lot.bid==='0'?'Uniswap v3':quantity(lot.bid))+'</strong></span>'+
      '<span><small>Draw odds</small><strong>'+percent.format(lot.odds)+'</strong></span>'+
      '</span><span class="lot-footer"><span>'+lot.count+' '+(lot.count===1?'lot':'lots')+'</span><span>Details ↺</span></span></span>'+
      '</span></button></article>';
  }).join('')+'</div>';
}

function inventoryTable(entries) {
  const exitLabel=entries.some(({lot})=>lot.bid==='0')?'Exit':'Buyback';
  return '<div class="table-wrap"><table><caption class="visually-hidden">Round lots and draw odds</caption>'+
    '<thead><tr><th scope="col">Lot</th><th scope="col">'+exitLabel+'</th><th scope="col">Draw odds</th></tr></thead><tbody>'+
    entries.map(({lot,index})=>'<tr><th scope="row"><details class="lot-reveal" name="round-lot">'+
      '<summary class="lot-table-link" data-lot-index="'+index+'">'+lot.label+'</summary>'+
      '<div class="lot-table-details"></div></details><small>'+contents(lot)+' · '+lot.count+' '+(lot.count===1?'lot':'lots')+'</small></th>'+
    '<td>'+(lot.bid==='0'?'Uniswap v3':quantity(lot.bid))+'</td><td>'+percent.format(lot.odds)+'</td></tr>').join('')+'</tbody></table></div>';
}

function renderInventory() {
  const inventory=state.data?.inventory??[];
  const entries=inventory.map((lot,index)=>({lot,index})).filter(({lot})=>state.inventoryFilter==='all'||
    isBasket(lot)===(state.inventoryFilter==='basket'));
  const total=inventory.reduce((sum,lot)=>sum+lot.count,0);
  const slots=state.inventoryView==='slots';
  shelf.dataset.layout=state.inventoryView;
  $('shelf-instructions').hidden=!slots;
  for (const button of $('inventory').querySelectorAll('[data-inventory-view],[data-inventory-filter]')) {
    const active=button.dataset.inventoryView===state.inventoryView||button.dataset.inventoryFilter===state.inventoryFilter;
    button.setAttribute('aria-pressed',String(active));
  }
  let markup='<p class="inventory-empty">'+(total?'No lots match this filter.':'Lots will appear here once the sponsor funds the round.')+'</p>';
  if (entries.length) {
    if (slots) markup=shelfCards(entries);
    else markup=state.inventoryView==='cards'?inventoryCards(entries):inventoryTable(entries);
  }
  renderMarkup($('inventory-results'),markup);
  const count=entries.reduce((sum,{lot})=>sum+lot.count,0);
  const shelfLabel=count+' of '+total+' lots shown';
  if ($('shelf-count').textContent!==shelfLabel) $('shelf-count').textContent=shelfLabel;
  renderCardSize();
}

function renderCardSize() {
  $('inventory-results').dataset.size=state.cardSize;
  $('zoom-level').textContent=cardSizes[state.cardSize];
  $('zoom-out').disabled=state.cardSize===0;
  $('zoom-in').disabled=state.cardSize===cardSizes.length-1;
  $('zoom-level').parentElement.hidden=state.inventoryView==='table';
}

function renderTerminal(d) {
  const inventory=d.inventory.map((lot,index)=>({lot,index}));
  const total=inventory.reduce((sum,{lot})=>sum+lot.count,0);
  const odds=inventory.slice().sort((a,b)=>b.lot.odds-a.lot.odds);
  renderMarkup($('odds-results'),odds.length?'<ul class="odds-list">'+odds.map(({lot,index})=>{
    const assets=assetList(lot), symbols=assets.map(asset=>asset.symbol).join(' + ');
    const exit=lot.bid==='0'?'Uniswap v3':quantity(lot.bid)+' buyback';
    return '<li><button type="button" class="odds-slot" data-lot-index="'+index+'" aria-haspopup="dialog" aria-label="View '+lot.label+', '+exit+'">'+
      '<span class="odds-thumb" aria-hidden="true" data-symbol="'+assets[0].symbol+'" data-kind="'+(isBasket(lot)?'basket':'single')+'"></span>'+
      '<span class="odds-name"><strong>'+symbols+'</strong><small>'+exit+' · '+lot.count+' '+(lot.count===1?'lot':'lots')+'</small></span>'+
      '<strong class="odds-value">'+percent.format(lot.odds)+'</strong></button></li>';
  }).join('')+'</ul>':'<p class="muted rack-empty">Odds appear once stock is funded.</p>');
  renderMarkup($('terminal-status'),'<div><dt>Inventory</dt><dd>'+total+' lots</dd></div>'+
    '<div><dt>Wallets</dt><dd>'+d.count+' / '+d.threshold+'</dd></div>'+
    '<div><dt>Escrow</dt><dd>'+quantity(d.ledger.escrow)+'</dd></div>'+
    '<div><dt>Round</dt><dd>'+d.status+'</dd></div>');
  $('terminal-status').hidden=false;
}

function lotDetails(lot,inspector=false) {
  return '<header class="lot-back-title"><small>'+(isBasket(lot)?'Stock basket':'Single stock')+'</small><h3'+
    (inspector?' id="lot-inspector-title"':'')+'>'+lot.label+'</h3></header>'+
    '<ul class="asset-details" aria-label="Assets per pack">'+assetList(lot).map(({symbol,quantity:units,token})=>
    '<li>'+(state.testnet?'<a href="https://sepolia.basescan.org/token/'+token+'" target="_blank" rel="noopener noreferrer">'+
      symbol+' <span aria-hidden="true">↗</span></a>':'<span>'+symbol+'</span>')+
    '<strong>'+units+'</strong></li>').join('')+'</ul><dl class="lot-detail-metrics">'+
    (lot.bid==='0'?'<div><dt>Market exit</dt><dd>'+(assetList(lot).some(asset=>asset.unlisted)?'Unavailable for unlisted assets':'Uniswap v3')+'</dd></div>':'<div><dt>Buyback</dt><dd>'+quantity(lot.bid)+'</dd></div>'+
      '<div><dt>vs entry</dt><dd>'+signedCash(lot.cashDelta)+'</dd></div>')+'<div><dt>Draw odds</dt><dd>'+
    percent.format(lot.odds)+'</dd></div><div><dt>Lots of this type</dt><dd>'+lot.count+'</dd></div></dl>'+
    '<p class="lot-back-note">'+(lot.bid==='0'?(assetList(lot).some(asset=>asset.unlisted)
      ?'On-chain amounts are shown in raw units for unlisted assets.':'Claim the assets to keep them or swap at the available market price.')
      :'If drawn, keep the assets or take the bid.')+'</p>';
}

let roundOptionsKey;
function renderWalletBalance() {
  const d=state.data;
  if (state.testnet&&!state.account) $('balance').textContent='Wallet disconnected';
  else if (state.testnet&&(!d?.hasWallet||d.address.toLowerCase()!==state.account.toLowerCase()))
    $('balance').textContent='Wallet connected · Balance unavailable';
  else if (d) $('balance').textContent=quantity(d.balance)+' available · '+d.address.slice(0,6)+'…'+d.address.slice(-4);
}

function setWalletAccount(account) {
  if (state.account?.toLowerCase()!==account?.toLowerCase()) opening.update();
  state.account=account;
  tradeWallet(account);
  sponsorWallet(account);
  renderWalletBalance();
}

function render() {
  const d=state.data;
  if (!d) return;
  const currentWallet=state.testnet?d.hasWallet&&d.address.toLowerCase()===state.account?.toLowerCase():d.buyer===state.buyer;
  renderWalletBalance();
  const visibleRounds=seriesView?state.rounds.filter(round=>round.series===seriesView):state.rounds;
  const optionsKey=JSON.stringify(visibleRounds.map(({id,title})=>[id,title]));
  const ledgerOptionsKey=JSON.stringify([state.rounds,state.id]);
  $('series-link').hidden=!d.series;
  $('round-notice').hidden=!noticeKey||!currentWallet||!d.committed||!state.account||!d.commitTerms||d.state===6;
  if (!$('round-notice').hidden) {
    try {
      $('round-notice').textContent=localStorage.getItem(noticeStorageKey(state.account,d.id))?
        'Turn off pack notifications':'Notify me when the pack opens';
    } catch { $('round-notice').hidden=true; }
  }
  if (d.series) $('series-link').href='/?series='+encodeURIComponent(d.series);
  const rounds=$('rounds');
  if (optionsKey!==roundOptionsKey) {
    const qa=document.createElement('optgroup');
    qa.label='QA test rounds';
    const ordinary=[];
    for (const {id,title} of visibleRounds) {
      const option=new Option(title,id);
      if (title.startsWith('TickerCrate QA ')) qa.append(option);
      else ordinary.push(option);
    }
    rounds.replaceChildren(...ordinary);
    if (qa.childElementCount) rounds.append(qa);
    roundOptionsKey=optionsKey;
  }
  if (rounds.value!==state.id) rounds.value=state.id;
  rounds.parentElement.hidden=!visibleRounds.length;
  rounds.disabled=state.busy;
  const currentRound=d.id===state.id;
  const assigned=currentWallet&&currentRound&&d.assignment?'<div class="assignment"><p class="dim">Lot '+
    d.assignment.index+(d.assignment.bid==='0'?'':' · '+quantity(d.assignment.bid)+' fixed bid')+'</p><ul>'+
    assetList(d.assignment).map(asset=>{
      const symbol=state.testnet?'<a href="https://sepolia.basescan.org/token/'+asset.token+'" target="_blank" rel="noopener noreferrer">'+
        asset.symbol+'</a>':asset.symbol;
      return '<li>'+asset.walletStock+' '+symbol+' in wallet</li>';
    }).join('')+'</ul></div>':'';
  const open=d.status==='Open';
  renderMarkup($('round-overview'),'<div class="round-top"><h2>'+escapeHtml(d.title)+'</h2><span class="badge'+(open?' badge-open':'')+'">'+d.status+'</span></div>'+
    '<div class="round-display"><div class="round-offer"><span class="pack-limit">Quantity<strong>1 <small>/ wallet</small></strong></span>'+
    '<span class="round-price-label">Price per pack</span><div class="round-price">'+d.price+' <small>USDC</small></div></div>'+
    '<div class="round-progress"><strong>Wallets committed</strong><span class="count">'+d.count+'<small> / '+d.threshold+'</small></span></div>'+
    '<progress aria-label="Wallet threshold" max="'+d.threshold+'" value="'+d.count+'"></progress>'+
    '<p class="round-deadline dim">'+(open?Math.max(0,d.threshold-d.count)+' more to open · ':'')+'Closes '+stamp(d.deadline)+'</p></div>');
  if (currentWallet&&currentRound) {
    const waiting=d.committed&&!d.randomnessExpired&&(open?'Waiting for more wallets':d.state===2?'Waiting for VRF request':
      d.state===3?'Waiting for Chainlink VRF':d.state===4?'Allocating stock lots':null);
    const view={waiting,assigned:d.assignment?assetList(d.assignment):null};
    opening.update(d.id+':'+d.address,view);
    if (focusedCommit?.scope===scope()) {
      if (waiting||view.assigned) focusedPack.update(focusedCommit,view);
      else if (d.status==='Expired'||d.status==='Cancelled') focusedPack.close(focusedCommit);
    }
  } else opening.update();
  if (focusedCommit&&focusedCommit.scope!==scope()) focusedPack.close(focusedCommit);
  const settlement=$('round-settlement');
  const cashOpen=settlement.querySelector('.cash-fold')?.open;
  const swap=state.dex&&assigned&&d.claimed&&d.assignment.released&&!d.assignment.returned&&assetList(d.assignment).some(asset=>asset.canDeliver);
  const settlementChanged=renderMarkup(settlement,assigned+
    (assigned&&d.commitTerms?'<p><a href="/api/round/proof?id='+encodeURIComponent(d.id)+'" target="_blank" rel="noopener">Verify allocation</a></p>':'')+
    (assigned&&d.activeBid?'<p class="dim">Cash bid expires '+stamp(d.buybackUntil)+'</p>':'')+
    (state.testnet&&d.vrf.requestId?'<p class="mono dim">VRF request '+d.vrf.requestId+'</p>':'')+
    '<div class="round-controls">'+(open?cashPreview(d.cashOutcomes):'')+'<div class="round-actions actions">'+choices(d,currentWallet)+
    (swap?'<button type="button" class="action alt" id="group-dex-swap">Swap to USDC</button>':'')+'</div></div>'+
    (state.testnet?'<a class="contract-link" href="https://sepolia.basescan.org/address/'+d.contract+'" target="_blank" rel="noopener noreferrer">View round contract ↗</a>':''));
  if (settlementChanged&&cashOpen) {
    const fold=settlement.querySelector('.cash-fold');
    if (fold) fold.open=true;
  }
  $('round-jump').textContent=open?'Round terms · '+quantity(d.price):'Round status';
  $('round-jump').hidden=false;
  renderInventory();
  renderTerminal(d);
  const ledgerChanged=renderMarkup($('ledger'),'<div class="listing-heading"><h2>Escrow and inventory</h2><div id="ledger-select"></div></div>'+
    '<dl><dt>USDC in escrow</dt><dd>'+quantity(d.ledger.escrow)+'</dd><dt>Refund liability</dt><dd>'+quantity(d.ledger.refund)+
    '</dd><dt>Buyback liability</dt><dd>'+quantity(d.ledger.buyback)+'</dd>'+
    (d.sellerFeeBps?'<dt>Accrued platform fees</dt><dd>'+quantity(d.ledger.platformFee)+'</dd>':'')+
    '<dt>Withdrawable cash</dt><dd>'+quantity(d.ledger.free)+
    '</dd><dt>Lots awaiting recovery</dt><dd>'+d.ledger.recoverable+'</dd><dt>Lots recovered</dt><dd>'+d.ledger.recovered+'</dd></dl>'+
    '<div class="actions">'+(d.ledger.recoverable&&(!state.testnet||currentWallet)?'<button type="button" class="secondary" data-action="recover">Return stock to inventory</button>':'')+
    (Number(d.ledger.free)>0&&(!state.testnet||(currentWallet&&d.isSponsor))?'<button type="button" class="secondary" data-action="withdraw">Withdraw available USDC</button>':'')+
    (state.testnet&&currentWallet&&d.status==='Expired'?'<button type="button" class="secondary" data-action="cancel">Finalize expired round</button>':'')+'</div>'+
    '<p class="mono" id="ledger-block"></p>');
  if (ledgerChanged||$('ledger-select').dataset.rounds!==ledgerOptionsKey) {
    const selector=document.createElement('select');
    selector.setAttribute('aria-label','Campaign ledger');
    for (const round of state.rounds) selector.add(new Option(round.title,round.id,undefined,round.id===state.id));
    selector.addEventListener('change',()=>selectRound(selector.value));
    selector.disabled=state.busy;
    $('ledger-select').replaceChildren(selector);
    $('ledger-select').dataset.rounds=ledgerOptionsKey;
  }
  $('ledger-block').textContent='Contract '+d.contract+' · Block '+d.block;
  if (state.busy) for (const button of document.querySelectorAll('[data-action]')) button.disabled=true;
  syncTradeControls();
  listingEditor?.sync();
}

function selectRound(id) {
  if (state.view==='sponsor') newEdition=false;
  if (state.id!==id) opening.update();
  state.id=id;
  shelf.scrollTo(0,0);
  const params=new URLSearchParams(location.search);
  params.set('round',id);
  history.replaceState(null,'','?'+params);
  return refresh();
}

let refreshId=0;
async function refresh(silent=false) {
  if (!state.id) return;
  const token=++refreshId;
  try {
    const data=await api('/api/round'+scope());
    if (token!==refreshId || (silent&&state.busy)) return;
    freshness.confirm(data.block);
    if (silent&&!catalogRefresh&&data.block===state.data?.block&&data.id===state.data?.id&&data.address===state.data?.address) return;
    state.data=data;
    catalogRefresh=false;
    render();
    if (!silent) showStatus('');
  } catch(error) {
    if (token!==refreshId) return;
    freshness.fail();
    if (!silent) showStatus(error.message,true);
  }
}
function view(which) {
  state.view=which;
  for (const tab of ['buyer','sponsor']) {
    $(tab+'-view').hidden=tab!==which;
    $(tab+'-tab').setAttribute('aria-pressed',String(tab===which));
  }
  const params=new URLSearchParams(location.search);
  if (which==='sponsor') params.set('view','create');
  else params.delete('view');
  history.replaceState(null,'',params.size?'?'+params:location.pathname);
  if (which==='sponsor'&&state.testnet) loadSeries().catch(error=>showStatus(error.message,true));
}
function toggleBusy(busy) {
  state.busy=busy;
  $('main').setAttribute('aria-busy',String(busy));
  $('wallet').disabled=busy;
  $('connect').disabled=busy;
  $('connect-sponsor').disabled=busy;
  for (const el of document.querySelectorAll('[data-action], #rounds, #ledger select, #draft input, #use-draft-terms')) el.disabled=busy;
  syncTradeControls();
  listingEditor?.setBusy(busy);
}
function record(transaction) {
  const node=$('receipt');
  node.textContent=(state.testnet?'Confirmed Base Sepolia transaction':'Confirmed local transaction')+' · ';
  if (state.testnet) {
    const link=document.createElement('a');
    link.href='https://sepolia.basescan.org/tx/'+transaction;
    link.textContent=transaction;
    link.target='_blank';
    link.rel='noopener noreferrer';
    node.append(link);
  } else node.append(transaction);
  node.className='mono';
  node.hidden=false;
}
async function confirmed(hash) {
  for (let i=0;i<75;i++) {
    const {status}=await api('/api/receipt?'+new URLSearchParams({hash}));
    if (status==='success') return;
    if (status==='reverted') throw new Error('The transaction reverted. Check the current campaign state.');
    await new Promise(resolve=>setTimeout(resolve,2000));
  }
  throw new Error('The transaction is still pending. Check your wallet before trying again.');
}
async function perform(action,trigger) {
  if (state.busy) return;
  if (action==='commit'&&freshness.stale) {
    showStatus(refreshMarketMessage,true);
    return;
  }
  const correctWallet=state.testnet?state.data?.address.toLowerCase()===state.account?.toLowerCase():state.data?.buyer===state.buyer;
  if (state.data?.id!==state.id || !correctWallet) {
    showStatus('Wait for the selected wallet and round to load.');
    return;
  }
  const focus=action==='commit'?{scope:scope()}:null;
  if (focus) {
    focusedCommit=focus;
    focusedPack.start(focus,trigger,{heading:'Confirm commitment',waiting:state.testnet?
      'Review the commitment in your wallet.':'Submitting your commitment…'});
  }
  toggleBusy(true);
  showStatus(action==='settle'?'Requesting the seed and allocating lots…':'Waiting for the local transaction…');
  try {
    if (state.testnet) {
      const account=state.account;
      const termsHash=action==='commit'?state.data.commitTerms?.termsHash:undefined;
      const {transactions}=await api('/api/prepare'+scope(),{action,termsHash});
      showStatus('Confirm the transaction in your wallet.');
      const hash=await wallet.send(account,transactions,confirmed);
      await refresh();
      record(hash);
    } else {
      const result=await api('/api/action'+scope(),{action});
      state.data=result;
      render();
      record(result.transaction);
    }
    showStatus('Transaction confirmed.');
  } catch(error) {
    if (focus) focusedPack.close(focus);
    await refresh();
    showStatus(error.message,true);
  } finally {toggleBusy(false);}
}
function listingAvailability(quote) {
  if (!state.testnet) return {canList:true};
  if (!state.listingAssetCount) return {canList:false,hint:'Configure Base Sepolia listing tokens to enable wallet funding.'};
  if (!state.account) return {canList:false,hint:'Connect the sponsor wallet to fund a Base Sepolia draft.'};
  if (seriesState.enabled&&newEdition&&selectedSeries()) {
    const owned=seriesState.series.some(series=>series.id===selectedSeries()&&series.owner.toLowerCase()===state.account.toLowerCase());
    return {canList:owned&&(!!seriesState.managedAdapter||/^0x[\da-f]{40}$/i.test($('series-adapter').value.trim()))&&
      Date.parse($('series-cutoff').value)>Date.now(),hint:'Review the edition terms and fund with the organizer wallet.'};
  }
  const d=state.data;
  if (!d||d.id!==state.id||d.address.toLowerCase()!==state.account.toLowerCase()||
      !d.isSponsor||d.state!==0||d.timestamp>=d.deadline) {
    return {canList:false,hint:'Select an unexpired Draft you sponsor in the campaign ledger.'};
  }
  const fixed={threshold:d.threshold,price:d.price};
  const matches=quote?.threshold===fixed.threshold&&quote?.price===fixed.price;
  if (!matches) return {canList:false,fixed,hint:'The selected draft fixes '+fixed.threshold+' wallets at '+quantity(fixed.price)+'.'};
  if (!d.vrf.added||!d.vrf.funded||d.vrf.remainingRequests===0)
    return {canList:false,hint:'The Chainlink subscription is unavailable for new packs.'};
  return {canList:true};
}
let packHistoryOffset=null, historyGeneration=0;
async function loadWalletPacks(reset=true) {
  const account=state.account;
  const panel=$('wallet-packs'), list=$('wallet-pack-list'), message=$('wallet-pack-message');
  panel.hidden=!state.testnet||!account;
  if (reset) {
    list.replaceChildren();
    packHistoryOffset=null;
  }
  const generation=++historyGeneration;
  if (panel.hidden||!panel.open) return;
  const more=$('wallet-pack-more');
  more.disabled=true;
  try {
    const result=await api('/api/wallet/packs?'+new URLSearchParams({wallet:account,offset:packHistoryOffset??0}));
    if (generation!==historyGeneration||account!==state.account) return;
    for (const pack of result.packs) {
      const item=document.createElement('li');
      const edition=document.createElement('a');
      edition.href='/?round='+encodeURIComponent(pack.id);
      edition.textContent=pack.title;
      item.append(edition,' - '+pack.status+' - Paid '+quantity(pack.paid));
      if (pack.assets.length) item.append(' - '+pack.assets.map(asset=>asset.quantity+' '+asset.symbol).join(' + '));
      if (pack.cashReceived) item.append(' - Received '+quantity(pack.cashReceived));
      if (pack.activeBid) item.append(' - '+quantity(pack.activeBid)+' until '+stamp(pack.buybackUntil));
      list.append(item);
    }
    packHistoryOffset=result.nextOffset;
    more.hidden=packHistoryOffset===null;
    message.textContent=list.childElementCount?'':packHistoryOffset===null?'No packs found.':'No packs on this page.';
  } catch(error) {
    if (generation===historyGeneration) message.textContent=error.message;
  } finally {
    if (generation===historyGeneration) more.disabled=false;
  }
}
$('wallet-packs').addEventListener('toggle',()=>{if ($('wallet-packs').open) loadWalletPacks();});
$('wallet-pack-more').addEventListener('click',()=>loadWalletPacks(false));

$('round-notice').addEventListener('click',async ()=>{
  const control=$('round-notice');
  if (!state.account||!noticeKey||!('serviceWorker' in navigator)||control.disabled) return;
  control.disabled=true;
  const account=state.account, id=state.id, storage=noticeStorageKey(account,id);
  try {
    const operation=localStorage.getItem(storage)?'revoke':'subscribe';
    if (operation==='subscribe'&&await Notification.requestPermission()!=='granted')
      throw new Error('Allow browser notifications to enable pack alerts.');
    await navigator.serviceWorker.register('/push-worker.js');
    const registration=await navigator.serviceWorker.ready;
    let subscription=await registration.pushManager.getSubscription();
    if (!subscription&&operation==='subscribe') {
      subscription=await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:noticeKey});
    }
    if (!subscription) {
      localStorage.removeItem(storage);
      render();
      return;
    }
    const body={wallet:account,campaign:id,operation,subscription:subscription.toJSON()};
    const {nonce,message}=await api('/api/notices/challenge',body);
    const hex='0x'+Array.from(new TextEncoder().encode(message),byte=>byte.toString(16).padStart(2,'0')).join('');
    const signature=await provider.request({method:'personal_sign',params:[hex,account]});
    const {enabled}=await api('/api/notices/apply',{...body,nonce,signature});
    if (enabled) localStorage.setItem(storage,'1');
    else localStorage.removeItem(storage);
    render();
    showStatus(enabled?'Pack notifications enabled on this browser.':'Pack notifications turned off on this browser.');
  } catch(error) {showStatus(error.message,true);}
  finally {control.disabled=false;}
});

async function loadSeries(preferred=selectedSeries()) {
  seriesState=await api('/api/series');
  $('series-tools').hidden=!seriesState.enabled;
  const owned=seriesState.series.filter(series=>series.owner.toLowerCase()===state.account?.toLowerCase());
  $('series-select').replaceChildren(new Option('Select series',''),...owned.map(series=>new Option(series.title,series.id)));
  const seriesId=preferred||seriesView;
  if (owned.some(series=>series.id===seriesId)) $('series-select').value=seriesId;
  if (seriesState.defaultAdapter&&!$('series-adapter').value) $('series-adapter').value=seriesState.defaultAdapter;
  const adapterInput=$('series-adapter');
  (adapterInput.closest('.field-with-help')??adapterInput.closest('label')).hidden=!!seriesState.managedAdapter;
  $('series-existing').textContent=newEdition?'Open an existing draft':'Use a new edition';
  listingEditor?.sync();
}

async function catalogResult(hash) {
  for (let attempt=0;attempt<45;attempt++) {
    const {result}=await api('/api/series/transaction?hash='+encodeURIComponent(hash));
    if (result) return result;
    await new Promise(resolve=>setTimeout(resolve,2000));
  }
  throw new Error('The wallet transaction is confirmed. Refresh after the factory event reaches the required confirmations.');
}

$('series-create').addEventListener('click',async ()=>{
  const account=state.account;
  if (state.busy||!account) {showStatus('Connect the organizer wallet.',true);return;}
  toggleBusy(true);
  try {
    const {transactions}=await api('/api/series/prepare'+scope(),{title:$('series-name').value});
    const hash=await wallet.send(account,transactions,confirmed);
    const result=await catalogResult(hash);
    newEdition=true;
    await loadSeries(result.id);
    $('series-name').value='';
    showStatus('Series created. Configure its first edition below.');
  } catch(error) {showStatus(error.message,true);}
  finally {toggleBusy(false);}
});
for (const id of ['series-select','series-adapter','series-cutoff','series-reduced']) {
  $(id).addEventListener('change',()=>{newEdition=true;listingEditor?.sync();});
}
$('series-existing').addEventListener('click',()=>{
  newEdition=!newEdition;
  $('series-existing').textContent=newEdition?'Open an existing draft':'Use a new edition';
  listingEditor?.sync();
});
$('series-recipe').addEventListener('click',()=>{
  try {
    const saved=JSON.parse(localStorage.getItem(recipeKey()));
    if (!saved) {showStatus('This browser has no saved recipe for the selected series.',true);return;}
    listingEditor.load(saved.draft);
    $('series-adapter').value=saved.adapter;
    $('series-reduced').checked=saved.reduced;
    listingEditor.sync();
  } catch {showStatus('This browser could not load the saved recipe.',true);}
});

async function createListing(values) {
  if (state.busy) return;
  toggleBusy(true);
  try {
    if (state.testnet) {
      showStatus('Checking campaign terms and wallet balances…');
      const account=state.account;
      if (seriesState.enabled&&newEdition&&selectedSeries()) {
        const id=selectedSeries();
        const series=await api('/api/series/'+id);
        const adapter=seriesState.managedAdapter??$('series-adapter').value.trim(), reduced=$('series-reduced').checked;
        const deadline=Math.floor(Date.parse($('series-cutoff').value)/1000);
        const expectedEdition=String(BigInt(series.editions.at(-1)?.edition??0)+1n);
        const {transactions}=await api('/api/series/'+id+'/prepare'+scope(),{...values,adapter,reduced,deadline,expectedEdition});
        const hash=await wallet.send(account,transactions,confirmed);
        const {campaign}=await catalogResult(hash);
        try {localStorage.setItem(recipeKey(),JSON.stringify({draft:values,adapter,reduced}));}
        catch { /* An edition can still be funded when local recipe storage is unavailable. */ }
        const rounds=(await api('/api/rounds')).rounds;
        catalogRefresh=JSON.stringify(rounds)!==JSON.stringify(state.rounds);
        state.rounds=rounds;
        await selectRound(campaign);
        newEdition=false;
        $('series-existing').textContent='Use a new edition';
      }
      const {transactions}=await api('/api/listing/prepare'+scope(),values);
      let signed=0;
      showStatus('Confirm the first of '+transactions.length+' wallet transactions.');
      const hash=await wallet.send(account,transactions,async hash=>{
        await confirmed(hash);
        signed++;
        showStatus(signed+' of '+transactions.length+' wallet transactions confirmed.');
      });
      await refresh();
      record(hash);
    } else {
      showStatus('Funding inventory and USDC escrow…');
      const {id,title,transaction}=await api('/api/create',values);
      state.rounds.push({id,title});
      await selectRound(id);
      record(transaction);
    }
    showStatus('Campaign funded and open.');
  } catch(error) {
    if (state.testnet) await refresh();
    showStatus(error.message,true);
  }
  finally {toggleBusy(false);}
}

$('buyer-tab').addEventListener('click',()=>view('buyer'));
$('sponsor-tab').addEventListener('click',()=>view('sponsor'));
$('wallet').addEventListener('change',()=>{
  state.buyer=Number($('wallet').value);
  opening.update();
  sessionStorage.setItem('packs-wallet',String(state.buyer));
  refresh();
});
async function updateWallet(account) {
  setWalletAccount(account);
  if (state.data) render();
  try {
    await Promise.all([loadWalletPacks(),refresh(state.busy),state.view==='sponsor'?loadSeries():null]);
  } catch(error) {showStatus(error.message,true);}
  listingEditor?.sync();
}
async function connect() {
  try {await updateWallet(await wallet.connect());}
  catch(error) {showStatus(error.message,true);}
}
function logout() {
  wallet.logout();
  updateWallet(null);
}
const lotInspector=$('lot-inspector');
const lotInspectorPanel=$('lot-inspector-panel');
let inspectorTrigger;
function showLotInspector(trigger) {
  if (state.data?.id!==state.id||lotInspector.open) return;
  const lot=state.data.inventory[Number(trigger.dataset.lotIndex)];
  if (!lot) return;
  const sourceCard=trigger.closest('.lot-card');
  const origin=(sourceCard??trigger).getBoundingClientRect();
  const kind=isBasket(lot)?'basket':'single';
  inspectorTrigger=trigger;
  lotInspector.dataset.kind=kind;
  renderMarkup($('lot-inspector-details'),lotDetails(lot,true));
  lotInspector.showModal();
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  const destination=lotInspector.getBoundingClientRect();
  const dx=origin.left+origin.width/2-destination.left-destination.width/2;
  const dy=origin.top+origin.height/2-destination.top-destination.height/2;
  const flight=document.createElement('div');
  flight.className='lot-card lot-flight'+(sourceCard?.classList.contains('machine-slot')?' machine-slot':'');
  flight.setAttribute('aria-hidden','true');
  flight.dataset.kind=kind;
  flight.dataset.symbol=assetList(lot)[0].symbol;
  const front=sourceCard?.querySelector('.lot-front');
  if (front) flight.append(front.cloneNode(true));
  else {
    const label=document.createElement('strong');
    label.className='lot-flight-title';
    label.textContent=lot.label;
    flight.append(label);
  }
  sourceCard?.classList.add('lot-card-in-flight');
  lotInspector.append(flight);
  const timing={duration:490,easing:'linear'};
  const travel=flight.animate([
    {transform:`translate(${dx}px,${dy}px) scale(${origin.width/destination.width},${origin.height/destination.height})`,opacity:1,easing:'cubic-bezier(.18,.78,.28,1)'},
    {transform:'translate(0,0) scale(1) rotateY(0)',opacity:1,offset:.69,easing:'ease-in'},
    {transform:'perspective(900px) rotateY(-72deg) scale(.99)',opacity:0,offset:.91},
    {transform:'perspective(900px) rotateY(-72deg) scale(.99)',opacity:0},
  ],timing);
  lotInspectorPanel.animate([
    {opacity:0,transform:'perspective(900px) rotateY(36deg) scale(.97)'},
    {opacity:0,transform:'perspective(900px) rotateY(36deg) scale(.97)',offset:.72,easing:'ease-out'},
    {opacity:1,transform:'none'},
  ],timing);
  travel.finished.then(()=>flight.remove(),()=>flight.remove());
}
$('lot-inspector-close').addEventListener('click',()=>lotInspector.close());
lotInspector.addEventListener('click',event=>{if (event.target===lotInspector) lotInspector.close();});
lotInspector.addEventListener('close',()=>{
  lotInspectorPanel.getAnimations().forEach(animation=>animation.cancel());
  lotInspector.querySelector('.lot-flight')?.remove();
  inspectorTrigger?.closest('.lot-card')?.classList.remove('lot-card-in-flight');
  inspectorTrigger?.focus({preventScroll:true});
  inspectorTrigger=undefined;
});
shelf.addEventListener('toggle',event=>{
  const details=event.target;
  if (!details.matches('.lot-reveal')||state.data?.id!==state.id) return;
  const summary=details.firstElementChild;
  const lot=state.data.inventory[Number(summary.dataset.lotIndex)];
  if (!lot) return;
  if (details.open) renderMarkup(details.lastElementChild,lotDetails(lot));
},true);
shelf.addEventListener('focusin',event=>{
  if (!event.target.matches('.machine-slot > .lot-trigger')) return;
  const previous=shelf.querySelector('.machine-slot > .lot-trigger[tabindex="0"]');
  if (previous) previous.tabIndex=-1;
  event.target.tabIndex=0;
});
shelf.addEventListener('keydown',event=>{
  if (event.altKey||event.ctrlKey||event.metaKey) return;
  const details=event.target.closest('.lot-reveal');
  if (event.key==='Escape'&&details?.open) {
    details.open=false;
    details.firstElementChild.focus();
    event.preventDefault();
    return;
  }
  if (!event.target.matches('.machine-slot > .lot-trigger')) return;
  const grid=event.target.closest('.shelf-stack');
  const cards=Array.from(grid.querySelectorAll('.machine-slot > .lot-trigger'));
  const columns=Number(getComputedStyle(grid).getPropertyValue('--shelf-columns'));
  const index=cards.indexOf(event.target);
  const destinations={ArrowDown:index+columns,ArrowUp:index-columns,ArrowRight:index+1,ArrowLeft:index-1,Home:0,End:cards.length-1};
  if (!(event.key in destinations)) return;
  event.preventDefault();
  cards[destinations[event.key]]?.focus();
});
let shelfDrag;
let suppressShelfClick=false;
shelf.addEventListener('pointerdown',event=>{
  suppressShelfClick=false;
  if (state.inventoryView!=='slots'||event.pointerType!=='mouse'||event.button!==0||
    !event.target.closest('#inventory-results')) return;
  shelfDrag={pointer:event.pointerId,x:event.clientX,y:event.clientY,left:shelf.scrollLeft,top:shelf.scrollTop,active:false};
});
shelf.addEventListener('pointermove',event=>{
  if (!shelfDrag||event.pointerId!==shelfDrag.pointer) return;
  const x=event.clientX-shelfDrag.x,y=event.clientY-shelfDrag.y;
  if (!shelfDrag.active&&Math.hypot(x,y)<7) return;
  if (!shelfDrag.active) {
    shelf.setPointerCapture(event.pointerId);
    shelf.classList.add('dragging');
    shelfDrag.active=true;
  }
  shelf.scrollTo(shelfDrag.left-x,shelfDrag.top-y);
});
for (const name of ['pointerup','pointercancel','lostpointercapture','pointerleave']) {
  shelf.addEventListener(name,event=>{
    if (event.pointerId!==shelfDrag?.pointer||(name==='pointerleave'&&shelfDrag.active)) return;
    suppressShelfClick=shelfDrag.active;
    shelf.classList.remove('dragging');
    shelfDrag=undefined;
  });
}
shelf.addEventListener('click',event=>{
  if (!suppressShelfClick||!event.detail) return;
  suppressShelfClick=false;
  event.preventDefault();
  event.stopPropagation();
},true);
$('inventory').addEventListener('click',event=>{
  const control=event.target.closest('button');
  if (!control) return;
  if (control.matches('.lot-trigger')) return showLotInspector(control);
  if (control.dataset.inventoryView||control.dataset.inventoryFilter) {
    if (control.dataset.inventoryView) state.inventoryView=control.dataset.inventoryView;
    if (control.dataset.inventoryFilter) state.inventoryFilter=control.dataset.inventoryFilter;
    shelf.scrollTo(0,0);
    renderInventory();
  }
});
$('odds-rack').addEventListener('click',event=>{
  const control=event.target.closest('.odds-slot');
  if (control) showLotInspector(control);
});
$('zoom-out').addEventListener('click',()=>{state.cardSize=Math.max(0,state.cardSize-1);renderCardSize();});
$('zoom-in').addEventListener('click',()=>{state.cardSize=Math.min(cardSizes.length-1,state.cardSize+1);renderCardSize();});
document.addEventListener('click',event=>{
  if (event.target.closest('#group-dex-swap')&&!state.busy&&!freshness.stale) {
    dexExit.open({assets:assetList(state.data.assignment).filter(asset=>asset.canDeliver),scope:scope(),account:state.account});
    return;
  }
  const trigger=event.target.closest('[data-action]');
  if (trigger) perform(trigger.dataset.action,trigger);
});
$('rounds').addEventListener('change',event=>selectRound(event.currentTarget.value));
try {
  const latest=await api('/api/rounds');
  $('single-mode-link').hidden=!latest.singleEnabled;
  state.testnet=latest.mode==='sepolia';
  state.dex=latest.dex;
  state.dexOnly=latest.dexOnly;
  const assets=latest.listingAssets??[];
  state.listingAssetCount=assets.length;
  state.rounds=latest.rounds;
  if (!state.rounds.some(round=>round.id===state.id)) {
    state.id=(seriesView?state.rounds.filter(round=>round.series===seriesView).at(-1):state.rounds[0])?.id;
  }
  if (state.testnet) {
    $('wallet').hidden=true;
    $('wallet-label').hidden=true;
    $('connect').hidden=false;
    $('connect-sponsor').hidden=false;
    $('network').textContent='Base Sepolia · Testnet';
    $('environment').textContent='Base Sepolia · Test assets · Chainlink VRF v2.5';
    setWalletAccount(await wallet.restore());
    if ('serviceWorker' in navigator&&'PushManager' in window&&'Notification' in window) {
      api('/api/notices').then(({publicKey})=>{
        noticeKey=publicKey;
        if (state.data) render();
      }).catch(()=>{});
    }
    wallet.onAccountChange(updateWallet);
  } else {
    if (!Number.isInteger(state.buyer)||state.buyer<1||state.buyer>latest.walletCount) state.buyer=50;
    for (let i=1;i<=latest.walletCount;i++) $('wallet').add(new Option('Wallet '+i,String(i),undefined,i===state.buyer));
  }
  listingEditor=mountListingEditor({assets,testnet:state.testnet,availability:listingAvailability,onList:createListing,dexOnly:state.dexOnly,
    checkRoutes:draft=>api('/api/dex/check',{draft}),
    sellerFeeBps:()=>state.testnet&&state.data&&!(newEdition&&selectedSeries())
      ?state.data.sellerFeeBps??0:latest.sellerFeeBps??0,
    reservePolicy:()=>newEdition&&selectedSeries()?($('series-reduced').checked?'top-k':'full'):state.data?.reservePolicy??'full'});
  view(state.view);
  if (state.id) await refresh();
  else showStatus(seriesView?'No confirmed editions in this series yet.':latest.seriesEnabled?'Select Create to start a series.':'No campaign is configured.');
  loadWalletPacks();
  let polling=false;
  setInterval(async ()=>{
    if (polling||state.busy||document.hidden) return;
    polling=true;
    try {
      if (state.testnet&&latest.seriesEnabled) {
        const rounds=(await api('/api/rounds')).rounds;
        catalogRefresh=JSON.stringify(rounds)!==JSON.stringify(state.rounds);
        state.rounds=rounds;
        if (!state.id) state.id=state.rounds.filter(round=>!seriesView||round.series===seriesView).at(-1)?.id;
      }
      await refresh(true);
    } catch { freshness.fail(); }
    finally { polling=false; }
  },4000);
} catch(error) {showStatus(error.message,true);}
