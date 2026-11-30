import { refreshMarketMessage } from './market-freshness.js';

export function mountDexExit({request,execute,onSettled,isStale=()=>false}) {
  const dialog=document.createElement('dialog');
  dialog.setAttribute('aria-labelledby','dex-exit-title');
  dialog.innerHTML='<h2 id="dex-exit-title">Swap to USDC</h2><p>Uniswap v3 · Choose which assets to sell.</p>'+
    '<div class="dex-assets"></div><div class="actions"><button class="secondary" type="button">Close</button></div>';
  const rows=dialog.querySelector('.dex-assets');
  const close=dialog.querySelector('.actions button');
  let busy=false;
  close.addEventListener('click',()=>dialog.close());
  dialog.addEventListener('cancel',event=>{if (busy) event.preventDefault();});
  document.querySelector('main').append(dialog);

  function open({assets,scope,account,orderIndex}) {
    rows.replaceChildren();
    for (const {token,symbol,quantity} of assets) {
      const row=document.createElement('section');
      row.className='dex-asset';
      const title=document.createElement('h3');
      title.textContent=quantity+' '+symbol;
      const message=document.createElement('p');
      message.setAttribute('role','status');
      const price=document.createElement('button');
      price.type='button';
      price.className='secondary';
      price.textContent='Quote '+symbol;
      const sell=document.createElement('button');
      sell.type='button';
      sell.className='primary';
      sell.textContent='Swap '+symbol;
      sell.hidden=true;
      let quote;
      const body={token,orderIndex};
      async function run(work) {
        if (busy) return;
        if (isStale()) {
          message.textContent=refreshMarketMessage;
          message.classList.add('error');
          sell.hidden=true;
          return;
        }
        busy=true;
        for (const button of dialog.querySelectorAll('button')) button.disabled=true;
        message.classList.remove('error');
        try { await work(); }
        catch(error) {message.textContent=error.message;message.classList.add('error');sell.hidden=true;}
        finally {
          for (const button of dialog.querySelectorAll('button')) button.disabled=false;
          busy=false;
        }
      }
      price.addEventListener('click',()=>run(async ()=>{
        sell.hidden=true;
        message.textContent='Checking Uniswap liquidity…';
        quote=await request(scope,{...body,action:'quote'});
        message.textContent='Expected '+quote.expected+' USDC · Minimum '+quote.minimum+' USDC';
        sell.hidden=false;
      }));
      sell.addEventListener('click',()=>run(async ()=>{
        message.textContent='Confirming the swap…';
        await execute(scope,{...body,action:'prepare',minimumRaw:quote.minimumRaw},account);
        message.textContent='Swap confirmed.';
        sell.hidden=true;
        price.hidden=true;
        await onSettled?.();
      }));
      const actions=document.createElement('div');
      actions.className='actions';
      actions.append(price,sell);
      row.append(title,message,actions);
      rows.append(row);
    }
    dialog.showModal();
  }
  return {open};
}
