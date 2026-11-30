import { demoListing, demoListingAssets, evaluateListing, listingTemplates, templateGroups } from './listing.mjs';

const fieldHelp = {
  'series-select':'Choose the series that will contain this round.',
  'series-name':'Give your series a name buyers can recognize across rounds.',
  'series-adapter':'Use the address of the approved Chainlink adapter for this series.',
  'series-cutoff':'The round opens once enough wallets commit. If this time passes first, buyers can claim their USDC back.',
  'series-reduced':'Reserve enough USDC for the highest bids that could be assigned. This frees cash when you offer more lots than spots.',
  'active-lot':'Choose which group of identical baskets to edit.',
  threshold:'How many wallets must commit for the round to open.',
  price:'The fixed amount each buyer locks. Set it before publishing the round.',
  budget:'The most USDC you can lock for buybacks. The estimate shows how much the contract requires.',
  'listing-fees':'Estimated setup, funding and settlement costs for a round that fills, in USDC.',
  'listing-target':'The profit you aim to make on the whole round. The default adds 10% to the highest modeled filled-round cost.',
  'listing-bid-rate':'The share of the basket value to offer if a buyer sells it back. You can override the bid for any group.',
  'listing-risk-drop':'Try a price decline to see what the returned inventory could be worth if the round underfills.',
  'listing-underfill-fees':'Costs you would still pay if the round underfills, including funding and recovery. A blank field uses the filled-round fee estimate.',
};

const groupHelp = {
  count:'How many identical copies of this basket to include.',
  amount:'The number of units of this token in one basket. Leave blank to omit this token.',
  bid:'The USDC a buyer receives by selling this basket back during the buyback window.',
  cost:'Your purchase cost in USDC for one full unit of this token. Use your actual cost basis.',
  reference:'An optional current price estimate for one token. This helps model a price move on returned inventory.',
};

export function estimateWithSampleCosts(draft,catalog,reservePolicy,kind,feeRate) {
  const missing=catalog.filter(({symbol})=>!draft.terms[symbol]?.cost&&draft.groups.some(group=>Number(group.amounts[symbol])>0));
  if (!missing.length) return null;
  const terms={...draft.terms};
  for (const {symbol} of missing) terms[symbol]={...terms[symbol],cost:'40'};
  try { return evaluateListing({...draft,terms},catalog,reservePolicy,kind,feeRate); }
  catch { return null; }
}

export function samplePricingText(quote) {
  return 'Example using 40 USDC for each missing unit cost. Break-even '+quote.breakEvenPrice+
    ' USDC per pack · seller fee '+quote.feePerPack+' USDC per pack. Enter your actual costs to continue.';
}

export function mountListingTemplates(container,catalog,kind,apply) {
  const select=container.querySelector('select');
  const button=container.querySelector('button');
  const message=container.querySelector('[role="status"]');
  const available=listingTemplates.filter(template=>template.stocks<=catalog.length);
  select.append(...available.map(template=>new Option(template.label,template.id)));
  container.hidden=!available.length;
  function setBusy(busy) {
    select.disabled=busy;
    button.disabled=busy||!select.value;
  }
  select.addEventListener('change',()=>{message.textContent='';setBusy(false);});
  button.addEventListener('click',()=>{
    apply(templateGroups(select.value,catalog,kind));
    message.textContent='Template applied. Review the basket quantities and costs before listing.';
  });
  setBusy(false);
  return setBusy;
}

export function mountHelp(root,help=fieldHelp) {
  const tooltip=document.createElement('div');
  tooltip.className='field-tooltip';
  tooltip.hidden=true;
  tooltip.setAttribute('aria-hidden','true');
  document.body.append(tooltip);
  let current, closing, pinned=false, id=0;
  const keepOpen=()=>clearTimeout(closing);
  function closeSoon() {
    keepOpen();
    closing=setTimeout(()=>{if (!pinned&&document.activeElement!==current) close();},150);
  }
  function close() {
    keepOpen();
    if (current) current.setAttribute('aria-expanded','false');
    current=null;
    pinned=false;
    tooltip.hidden=true;
  }
  function place() {
    if (!current) return;
    const rect=current.getBoundingClientRect();
    if (!current.isConnected||!rect.width||rect.bottom<0||rect.top>window.innerHeight) {
      close();
      return;
    }
    const width=tooltip.offsetWidth, height=tooltip.offsetHeight;
    tooltip.style.left=Math.max(8,Math.min(rect.left,window.innerWidth-width-8))+'px';
    tooltip.style.top=(rect.bottom+height+8>window.innerHeight?Math.max(8,rect.top-height-8):rect.bottom+8)+'px';
  }
  function attach(input,text) {
    if (!input||!text||input.dataset.helpAttached) return;
    const label=input.labels?.[0];
    if (!label) return;
    input.dataset.helpAttached='true';
    input.id||='stock-listing-field-'+(++id);
    const wrap=document.createElement('div');
    wrap.className='field-with-help';
    const heading=document.createElement('div');
    heading.className='field-caption';
    const control=document.createElement('button');
    control.type='button';
    control.className='field-help-button';
    control.textContent='?';
    control.setAttribute('aria-label','Help for '+label.textContent.trim());
    control.setAttribute('aria-expanded','false');
    const desc=document.createElement('span');
    desc.id=input.id+'-help';
    desc.hidden=true;
    desc.textContent=text;
    input.setAttribute('aria-describedby',desc.id);
    control.setAttribute('aria-describedby',desc.id);
    label.htmlFor=input.id;
    if (label.contains(input)) {
      label.replaceWith(wrap);
      heading.append(label,control);
      if (input.type==='checkbox') heading.prepend(input);
      wrap.append(heading);
      if (input.type!=='checkbox') wrap.append(input);
      wrap.append(desc);
    } else {
      label.replaceWith(heading);
      heading.append(label,control,desc);
    }
    const show=()=>{
      if (current&&current!==control) close();
      keepOpen();
      current=control;
      tooltip.textContent=text;
      tooltip.hidden=false;
      control.setAttribute('aria-expanded','true');
      place();
    };
    control.addEventListener('pointerenter',show);
    control.addEventListener('focus',show);
    control.addEventListener('pointerleave',closeSoon);
    control.addEventListener('blur',()=>{if (current===control) close();});
    control.addEventListener('click',()=>{
      if (current===control&&pinned) close();
      else {show();pinned=true;}
    });
  }
  tooltip.addEventListener('pointerenter',keepOpen);
  tooltip.addEventListener('pointerleave',closeSoon);
  root.addEventListener('keydown',event=>{
    if (event.key==='Escape'&&current) {event.stopPropagation();close();}
  });
  document.addEventListener('pointerdown',event=>{if (current&&!current.contains(event.target)&&!tooltip.contains(event.target)) close();});
  window.addEventListener('resize',place);
  window.addEventListener('scroll',place,true);
  for (const [name,text] of Object.entries(help)) attach(document.getElementById(name),text);
  return function addGroupHelp(row) {
    for (const [name,text] of Object.entries(groupHelp)) {
      for (const input of row.querySelectorAll('[data-'+name+']')) attach(input,text);
    }
  };
}

export function mountListingEditor({assets,testnet,availability,onList,dexOnly=false,checkRoutes,reservePolicy=()=>'full',sellerFeeBps=()=>0}) {
  const element=id=>document.getElementById(id);
  const example=!testnet||!assets.length;
  const catalog=assets.length?assets:demoListingAssets;
  const form=element('draft');
  const addGroupHelp=mountHelp(element('sponsor-view'));
  const groups=element('lot-groups');
  const source=element('active-lot');
  const terms=element('asset-terms');
  const dialog=element('listing-review');
  const draftKey='packs-listing-v1:'+ (testnet?catalog.map(asset=>asset.address??asset.symbol).join(','):'local');
  const threshold=element('threshold'), price=element('price'), budget=element('budget');
  const fees=element('listing-fees'), target=element('listing-target'), bidRate=element('listing-bid-rate');
  const drop=element('listing-risk-drop'), underfillFees=element('listing-underfill-fees');
  let current, review, busy=false, selected=0, optionLabels='';
  const value=input=>input.value.trim();
  const override=input=>input.dataset.custom?value(input):'';
  const cash=amount=>amount+' USDC';
  const pct=new Intl.NumberFormat('en',{style:'percent',maximumFractionDigits:1});
  const hidden=(id,hide)=>{element(id).hidden=hide;};
  const setAuto=(input,amount)=>{if (!input.dataset.custom) input.value=amount;};
  const setCustom=(input,amount)=>{input.value=amount;input.dataset.custom='true';};
  const eligible=()=>availability(current?.quote);
  const routeStatus=element('listing-route-status');
  if (dexOnly) {
    routeStatus.hidden=false;
    routeStatus.textContent='Every token needs a verified Uniswap v3 route to USDC.';
    for (const input of [budget,bidRate,element('series-reduced')]) input.closest('.field-with-help').hidden=true;
    element('preview-bid').previousElementSibling.textContent='Market exit';
    element('listing-funding-hint').textContent='Review the stock inventory and its exit routes before funding.';
    element('group-pricing-title').textContent='Stock costs, reference prices and fees';
    element('group-pricing-hint').textContent='Use your actual purchase costs and include network and operating fees.';
  }

  function addGroup(group={count:1,amounts:{}}) {
    const row=document.createElement('fieldset');
    row.className='lot-group';
    row.dataset.group='';
    row.innerHTML='<legend>Lot group</legend><div class="listing-fields">'+
      '<label>Lot count<input type="number" min="1" max="100" data-count></label>'+
      catalog.map(({symbol})=>'<label>'+symbol+' per lot<input inputmode="decimal" data-amount="'+symbol+'"></label>').join('')+
      '<label>Bid per lot (USDC)<input inputmode="decimal" data-suggested data-bid></label></div>'+
      '<div class="listing-heading group-footer"><small data-group-quote></small>'+
      '<button type="button" class="secondary" data-remove>Remove group</button></div>';
    row.querySelector('[data-count]').value=group.count;
    for (const input of row.querySelectorAll('[data-amount]')) input.value=group.amounts[input.dataset.amount]??'';
    if (group.bid) setCustom(row.querySelector('[data-bid]'),group.bid);
    groups.append(row);
    addGroupHelp(row);
    if (dexOnly) row.querySelector('[data-bid]').closest('.field-with-help').hidden=true;
    return row;
  }

  let saved;
  try { saved=JSON.parse(sessionStorage.getItem(draftKey)); }
  catch { saved=null; }
  const starter=!saved&&!example;
  const initial=saved??(example?(dexOnly?{...demoListing,fees:'0',target:''}:demoListing):
    {groups:templateGroups('one',catalog),terms:{},fees:'0',target:'',bidPercent:demoListing.bidPercent});
  for (const {symbol,sampleCost} of catalog) {
    const row=document.createElement('fieldset');
    row.className='asset-terms';
    row.dataset.asset=symbol;
    row.innerHTML='<legend>'+symbol+'</legend><div class="listing-fields">'+
      '<label>Unit cost (USDC)<input data-cost inputmode="decimal"></label>'+
      '<label>Reference (optional)<input data-reference inputmode="decimal"></label></div>';
    row.querySelector('[data-cost]').value=initial.terms[symbol]?.cost??sampleCost??'';
    row.querySelector('[data-reference]').value=initial.terms[symbol]?.reference??sampleCost??'';
    terms.append(row);
    addGroupHelp(row);
  }
  initial.groups.forEach(addGroup);
  if (starter) terms.closest('details').open=true;
  if (Number.isInteger(initial.selectedGroup)) selected=Math.max(0,Math.min(initial.selectedGroup,groups.childElementCount-1));
  fees.value=initial.fees;
  if (initial.target) setCustom(target,initial.target);
  drop.value=initial.underfillDrop??'20';
  underfillFees.value=initial.underfillFees??'';
  bidRate.value=initial.bidPercent;
  if (initial.threshold!==undefined&&initial.threshold!==null) setCustom(threshold,initial.threshold);
  if (initial.price) setCustom(price,initial.price);
  if (initial.budget) setCustom(budget,initial.budget);
  element('listing-source').textContent=example
    ?'Sample prices and quantities. Edit any field to model your own round.'
    :'Use your actual cost per token. Enter a separate reference price to model the buyer’s stock value.';

  function readDraft() {
    return {
      groups:[...groups.children].map(row=>({
        count:Number(value(row.querySelector('[data-count]'))),
        amounts:Object.fromEntries([...row.querySelectorAll('[data-amount]')].filter(value).map(input=>[input.dataset.amount,value(input)])),
        bid:override(row.querySelector('[data-bid]')),
      })),
      terms:Object.fromEntries([...terms.children].map(row=>[row.dataset.asset,{
        cost:value(row.querySelector('[data-cost]')),reference:value(row.querySelector('[data-reference]')),
      }])),
      threshold:override(threshold)?Number(value(threshold)):undefined,
      price:override(price),budget:override(budget),fees:value(fees),target:override(target),bidPercent:value(bidRate),
      underfillDrop:value(drop),underfillFees:value(underfillFees),
      dexOnly,
    };
  }
  function updateDraft() {
    try { sessionStorage.setItem(draftKey,JSON.stringify({...readDraft(),selectedGroup:selected})); }
    catch { /* A private browser can disallow draft storage. */ }
    sync();
  }
  function drawCard(draft,quote) {
    const active=draft.groups[selected];
    const entries=Object.entries(active.amounts).filter(([,amount])=>Number(amount)>0);
    const listed=quote?.groups[selected];
    const count=active.count;
    const total=draft.groups.reduce((sum,group)=>sum+group.count,0);
    const validCount=entries.length>0&&total>=count&&total<=100&&draft.groups.every(group=>Number.isInteger(group.count)&&group.count>0);
    element('lot-preview').dataset.symbol=entries[0]?.[0]??'';
    element('lot-preview').dataset.kind=entries.length>1?'basket':'single';
    element('preview-tickers').textContent=entries.map(([symbol])=>symbol).join(' + ')||'Choose stock';
    element('preview-kind').textContent=entries.length>1?'Stock basket':'Stock lot';
    element('preview-bid').textContent=dexOnly?'Uniswap v3':listed?cash(listed.bid):'—';
    element('preview-odds').textContent=validCount?pct.format(count/total):'—';
    element('preview-shares').textContent=entries.map(([symbol,amount])=>amount+' '+symbol).join(' + ')||'Enter quantities to preview this lot.';
    element('preview-count').textContent=validCount?count+' of '+total+' lots':'—';
  }
  function syncSources(draft,rows) {
    const labels=draft.groups.map((group,index)=>{
      const symbols=Object.keys(group.amounts).filter(symbol=>Number(group.amounts[symbol])>0);
      return 'Lot '+(index+1)+(symbols.length?' · '+symbols.join(' + '):' · Empty');
    });
    const key=JSON.stringify(labels);
    if (optionLabels!==key) {
      source.replaceChildren(...labels.map((label,i)=>new Option(label,String(i))));
      optionLabels=key;
    }
    source.value=String(selected);
    source.disabled=busy;
    rows.forEach((row,i)=>{
      row.hidden=i!==selected;
      row.querySelector('legend').textContent='Lot group '+(i+1);
      row.querySelector('[data-remove]').disabled=busy||rows.length===1;
    });
  }
  function summary(quote,{showTerms=true}={}) {
    return '<dl>'+(showTerms?'<dt>Commit per wallet</dt><dd>'+cash(quote.price)+'</dd>'+
      '<dt>Lots / wallet threshold</dt><dd>'+quote.lotCount+' / '+quote.threshold+'</dd>':'')+
      (dexOnly?'':'<dt>USDC to escrow</dt><dd>'+cash(quote.reserve)+'</dd>')+
      (quote.reserveSavings==='0'?'':'<dt>Reserve saved</dt><dd>'+cash(quote.reserveSavings)+'</dd>')+
      '<dt>Gross proceeds if filled</dt><dd>'+cash(quote.gross)+'</dd>'+
      (quote.sellerFeeBps?'<dt>Seller fee ('+(quote.sellerFeeBps/100)+'%)</dt><dd>'+cash(quote.platformFee)+'</dd>'+
        '<dt>Seller proceeds after fee</dt><dd>'+cash(quote.sellerProceeds)+'</dd>':'')+
      '<dt>Lowest modeled profit if filled</dt><dd class="'+(quote.worstMargin.startsWith('-')?'shortfall':'')+'">'+cash(quote.worstMargin)+'</dd>'+
      '<dt>'+(dexOnly?'Stock cost':'Stock cost + USDC reserve')+'</dt><dd>'+cash(quote.capitalRequired)+'</dd>'+
      (dexOnly?'':'<dt>Average cash bid</dt><dd>'+cash(quote.cash.averageBid)+'</dd>'+
      '<dt>Cash bid covers entry</dt><dd>'+pct.format(quote.cash.atLeastEntryCount/quote.lotCount)+'</dd>')+
      (quote.referenceAverage===null?'':'<dt>Average stock reference*</dt><dd>'+cash(quote.referenceAverage)+'</dd>')+
      '</dl>';
  }
  function guidance(quote,{collapseSuggestions=false}={}) {
    const shortfall=quote.profitShortfall!=='0';
    const additional=quote.additionalWalletsToTarget;
    const risk=quote.underfill;
    const adjustment=shortfall&&additional>0
      ?'At this price, a threshold of '+(quote.threshold+additional)+' wallets reaches the target if that many commit.'
      :shortfall?(dexOnly?'Apply the suggested price or revise the basket quantities.':'Apply the suggested price or revise the basket quantities and bids.'):
        'The entered terms meet the modeled profit target if the round fills.';
    const suggested='<dl>'+
      '<dt>Suggested wallet threshold</dt><dd>'+quote.suggestedThreshold+' wallets</dd>'+
      '<dt>Suggested price per pack</dt><dd><strong>'+cash(quote.suggestedPrice)+'</strong></dd>'+
      '<dt>Break-even price if filled</dt><dd>'+cash(quote.breakEvenPrice)+'</dd>'+
      '<dt>Target profit per round</dt><dd>'+cash(quote.targetProfit)+'</dd></dl>';
    const targetWarning=shortfall?'<p class="shortfall">Current terms miss the modeled target by '+cash(quote.profitShortfall)+'.</p>':'';
    const guidanceText='<p class="muted">'+adjustment+'</p>';
    return '<section class="pricing-guidance" aria-label="Seller economics">'+
      (collapseSuggestions?targetWarning+
        '<details class="listing-review-suggestions"><summary>Pricing estimates and suggested settings</summary>'+
        '<p class="muted">Go back to editing to apply a suggestion.</p>'+suggested+guidanceText+'</details>':
        '<h3>Recommended setup</h3>'+suggested+targetWarning+guidanceText)+
      '<h3>If the round underfills</h3><dl>'+
      '<dt>Stock basis</dt><dd>'+cash(risk.basis)+'</dd>'+
      '<dt>Stock value after '+risk.drop+'% drop</dt><dd>'+cash(risk.valueAfterDrop)+'</dd>'+
      '<dt>Underfill costs</dt><dd>'+cash(risk.fees)+'</dd>'+
      '<dt>Modeled result</dt><dd class="'+(risk.result.startsWith('-')?'shortfall':'')+'">'+cash(risk.result)+'</dd></dl>'+
      '<p class="muted">The sponsor gets the stock'+(dexOnly?'':' and unused USDC reserve')+' back. The estimate uses '+(risk.usesCostBasis?
        'purchase cost where a reference price is blank.':'the entered reference prices.')+'</p>'+
      (risk.result.startsWith('-')?'<p class="muted">Fewer or smaller baskets reduce the amount exposed to a price drop.</p>':'')+'</section>';
  }
  function sync() {
    const rows=[...groups.children];
    const draft=readDraft();
    const starterQuote=element('group-starter-quote');
    starterQuote.hidden=true;
    syncSources(draft,rows);
    if (catalog.length>4) {
      for (const row of terms.children) row.hidden=!draft.groups.some(group=>Number(group.amounts[row.dataset.asset])>0);
    }
    try {
      const quote=evaluateListing(draft,catalog,reservePolicy(),'group',sellerFeeBps());
      current={draft,quote};
      setAuto(threshold,quote.threshold);
      setAuto(price,quote.price);
      setAuto(budget,quote.budget);
      setAuto(target,quote.targetProfit);
      rows.forEach((row,i)=>{
        const group=quote.groups[i];
        setAuto(row.querySelector('[data-bid]'),group.bid);
        row.querySelector('[data-group-quote]').textContent='Cost '+cash(group.cost)+(dexOnly?'':' · suggested bid '+cash(group.suggestedBid));
      });
      element('estimate').innerHTML=guidance(quote)+summary(quote)+
        (quote.canOpen?'':'<p class="shortfall">'+cash(quote.shortfall)+' short of the required reserve.</p>');
    } catch(error) {
      current=null;
      for (const row of rows) row.querySelector('[data-group-quote]').textContent='';
      const sample=testnet&&estimateWithSampleCosts(draft,catalog,reservePolicy(),'group',sellerFeeBps());
      if (sample) {
        starterQuote.hidden=false;
        starterQuote.textContent=samplePricingText(sample);
        element('estimate').textContent='Add your unit costs to calculate the final price.';
      } else element('estimate').textContent=error.message;
    }
    drawCard(draft,current?.quote);
    const gate=eligible();
    hidden('apply-profitable-price',!current||current.quote.profitShortfall==='0'||!!gate.fixed);
    element('apply-profitable-price').disabled=busy;
    element('listing-hint').textContent=gate.hint??'';
    hidden('listing-hint',!gate.hint);
    hidden('use-draft-terms',!gate.fixed);
    element('review-draft').disabled=busy||!current?.quote.canOpen||!gate.canList;
    element('add-lot').disabled=busy||rows.length>=100;
    element('reset-suggestions').disabled=busy;
    setTemplateBusy(busy);
  }

  const setTemplateBusy=mountListingTemplates(element('group-template'),catalog,'group',presets=>{
    groups.replaceChildren();
    presets.forEach(addGroup);
    selected=0;
    for (const input of [threshold,price,budget]) {
      delete input.dataset.custom;
      input.value='';
    }
    const {terms:enteredCosts}=readDraft();
    if (presets.some(group=>Object.keys(group.amounts).some(symbol=>!enteredCosts[symbol]?.cost)))
      terms.closest('details').open=true;
    updateDraft();
  });
  if (starter) element('group-template-choice').value='one';

  form.addEventListener('input',event=>{
    if (event.target===source||event.target.closest('.listing-template')) return;
    if (event.target.matches('[data-suggested]')) event.target.dataset.custom='true';
    updateDraft();
  });
  form.addEventListener('focusout',event=>{
    if (event.target.matches('[data-suggested]')&&!value(event.target)) {
      delete event.target.dataset.custom;
      updateDraft();
    }
  });
  groups.addEventListener('click',event=>{
    const remove=event.target.closest('[data-remove]');
    if (remove&&groups.childElementCount>1) {
      remove.closest('[data-group]').remove();
      selected=Math.min(selected,groups.childElementCount-1);
      updateDraft();
      source.focus();
    }
  });
  element('add-lot').addEventListener('click',()=>{
    const row=addGroup();
    selected=groups.childElementCount-1;
    updateDraft();
    row.querySelector('[data-amount]').focus();
  });
  source.addEventListener('change',()=>{
    selected=Number(source.value);
    updateDraft();
  });
  element('reset-suggestions').addEventListener('click',()=>{
    for (const input of form.querySelectorAll('[data-suggested]')) delete input.dataset.custom;
    updateDraft();
  });
  element('use-draft-terms').addEventListener('click',()=>{
    const fixed=eligible().fixed;
    if (!fixed) return;
    setCustom(threshold,fixed.threshold);
    setCustom(price,fixed.price);
    updateDraft();
  });
  element('apply-profitable-price').addEventListener('click',()=>{
    if (!current) return;
    setCustom(price,current.quote.suggestedPrice);
    updateDraft();
    price.focus();
  });
  form.addEventListener('submit',async event=>{
    event.preventDefault();
    sync();
    if (element('review-draft').disabled) return;
    const candidate=current;
    if (dexOnly) {
      busy=true;
      sync();
      routeStatus.classList.remove('error');
      routeStatus.textContent='Checking Uniswap v3 routes…';
      try {
        const {routes}=await checkRoutes(candidate.draft);
        if (JSON.stringify(candidate.draft)!==JSON.stringify(readDraft())) {
          routeStatus.textContent='The inventory changed. Check the revised listing.';
          return;
        }
        routeStatus.textContent='Verified '+routes.length+' token-size routes to USDC.';
      } catch(error) {
        routeStatus.textContent=error.message;
        routeStatus.classList.add('error');
        return;
      } finally {busy=false;sync();}
      if (!eligible().canList) return;
    }
    review=candidate;
    const inventory=review.draft.groups.map(({count,amounts},i)=>{
      const contents=Object.entries(review.quote.groups[i].assets).map(([symbol])=>amounts[symbol]+' '+symbol).join(' + ');
      return '<li>'+count+' × '+contents+(dexOnly?'':' <span>· '+cash(review.quote.groups[i].bid)+' bid per lot</span>')+'</li>';
    }).join('');
    const {quote}=review;
    element('listing-final-terms').innerHTML=
      '<div><dt>Commit price</dt><dd>'+cash(quote.price)+'</dd></div>'+
      '<div><dt>Required wallets</dt><dd>'+quote.threshold+' wallets</dd></div>'+
      '<div><dt>Packs to list</dt><dd>'+quote.lotCount+' packs</dd></div>';
    element('review-details').innerHTML=summary(quote,{showTerms:false})+'<h3>Lots to fund</h3><ul>'+inventory+'</ul>'+
      (dexOnly?'<p>All listed quantities have a verified Uniswap v3 route to USDC.</p>':'')+'<p class="muted">'+
      (testnet?'Your wallet will confirm the stock approvals, funding and final round opening.':'The local test wallet will fund the selected inventory and escrow.')+'</p>'+
      guidance(quote,{collapseSuggestions:true});
    dialog.showModal();
  });
  element('edit-listing').addEventListener('click',()=>dialog.close());
  element('confirm-listing').addEventListener('click',()=>{
    if (!review||busy) return;
    const {draft}=review;
    dialog.close();
    review=null;
    void onList(draft);
  });

  sync();
  return {sync,setBusy(value){busy=value;sync();},load(draft) {
    groups.replaceChildren();
    draft.groups.forEach(addGroup);
    selected=0;
    for (const row of terms.children) {
      const term=draft.terms[row.dataset.asset]??{};
      row.querySelector('[data-cost]').value=term.cost??'';
      row.querySelector('[data-reference]').value=term.reference??'';
    }
    for (const [input,amount] of [[threshold,draft.threshold],[price,draft.price],[budget,draft.budget]]) {
      delete input.dataset.custom;
      input.value='';
      if (amount) setCustom(input,amount);
    }
    fees.value=draft.fees;
    delete target.dataset.custom;
    target.value='';
    if (draft.target) setCustom(target,draft.target);
    drop.value=draft.underfillDrop??'20';
    underfillFees.value=draft.underfillFees??'';
    bidRate.value=draft.bidPercent;
    updateDraft();
  }};
}
