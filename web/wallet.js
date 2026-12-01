const chainId='0x14a34';
const hexAddress=/^0x[\da-f]{40}$/i;
const hexData=/^0x(?:[\da-f]{2})+$/i;
const logoutKey='tickercrate:wallet-logged-out';

export function renderWalletButton(button,account,prompt='Connect wallet') {
  button.textContent=account?account.slice(0,6)+'…'+account.slice(-4):prompt;
  button.title=account?'Connected wallet '+account:'';
  button.setAttribute('aria-label',account?button.title:prompt);
}

export function mountWalletMenu(button,{connect,logout,prompt}) {
  const control=document.createElement('div');
  control.className='wallet-control';
  button.before(control);
  const menu=document.createElement('div');
  menu.className='wallet-menu';
  menu.id=button.id+'-menu';
  menu.hidden=true;
  const action=document.createElement('button');
  action.type='button';
  action.textContent='Logout';
  menu.append(action);
  control.append(button,menu);
  let account=null;
  function setOpen(open) {
    menu.hidden=!open;
    if (account) button.setAttribute('aria-expanded',String(open));
  }
  button.addEventListener('click',()=>{
    if (!account) {connect();return;}
    setOpen(menu.hidden);
    if (!menu.hidden) action.focus();
  });
  action.addEventListener('click',()=>{
    setOpen(false);
    button.focus();
    logout();
  });
  control.addEventListener('keydown',event=>{
    if (event.key!=='Escape'||menu.hidden) return;
    event.preventDefault();
    setOpen(false);
    button.focus();
  });
  control.addEventListener('focusout',event=>{
    if (!control.contains(event.relatedTarget)) setOpen(false);
  });
  document.addEventListener('click',event=>{
    if (!control.contains(event.target)) setOpen(false);
  });
  return next=>{
    if (account!==next) setOpen(false);
    account=next;
    renderWalletButton(button,account,prompt);
    if (account) {
      button.setAttribute('aria-controls',menu.id);
      button.setAttribute('aria-expanded',String(!menu.hidden));
    } else {
      button.removeAttribute('aria-controls');
      button.removeAttribute('aria-expanded');
    }
  };
}

export function createWallet(provider) {
  let loggedOut=false;
  function isLoggedOut() {
    try {return loggedOut||globalThis.localStorage?.getItem(logoutKey)==='1';}
    catch {return loggedOut;}
  }
  function logout() {
    loggedOut=true;
    try {globalThis.localStorage?.setItem(logoutKey,'1');} catch { /* Use in-memory state. */ }
  }
  function visibleAccount(accounts) {return isLoggedOut()?null:accounts?.[0]??null;}
  async function restore() {
    if (isLoggedOut()) return null;
    return visibleAccount(await provider?.request?.({method:'eth_accounts'}).catch(()=>[]));
  }
  function onAccountChange(callback) {
    provider?.on?.('accountsChanged',accounts=>callback(visibleAccount(accounts)));
    globalThis.addEventListener?.('storage',event=>{
      if ((event.key===logoutKey||event.key===null)&&isLoggedOut()) callback(null);
    });
  }
  async function connect() {
    if (!provider?.request) throw new Error('Open this page in a browser with an Ethereum wallet.');
    const [account]=await provider.request({method:'eth_requestAccounts'});
    if (!hexAddress.test(account??'')) throw new Error('The wallet did not return an account.');
    loggedOut=false;
    try {globalThis.localStorage?.removeItem(logoutKey);} catch { /* Use in-memory state. */ }
    return account;
  }
  async function checkNetwork() {
    const current=await provider.request({method:'eth_chainId'});
    if (current===chainId) return;
    try { await provider.request({method:'wallet_switchEthereumChain',params:[{chainId}]}); }
    catch(error) {
      if (Number(error.code)!==4902) throw error;
      await provider.request({method:'wallet_addEthereumChain',params:[{
        chainId,chainName:'Base Sepolia',nativeCurrency:{name:'Sepolia ETH',symbol:'ETH',decimals:18},
        rpcUrls:['https://sepolia.base.org'],blockExplorerUrls:['https://sepolia.basescan.org'],
      }]});
      await provider.request({method:'wallet_switchEthereumChain',params:[{chainId}]});
    }
  }
  async function send(account,transactions,confirmed) {
    if (isLoggedOut()) throw new Error('Connect your wallet before signing.');
    await checkNetwork();
    let hash;
    for (const {to,data} of transactions) {
      const [active]=await provider.request({method:'eth_accounts'});
      if (active?.toLowerCase()!==account.toLowerCase()||await provider.request({method:'eth_chainId'})!==chainId||isLoggedOut())
        throw new Error('Your account or chain changed. Refresh the campaign before signing.');
      if (!hexAddress.test(to)||!hexData.test(data)) throw new Error('The campaign returned invalid transaction data.');
      hash=await provider.request({method:'eth_sendTransaction',params:[{from:account,to,data,value:'0x0'}]});
      await confirmed(hash);
    }
    return hash;
  }
  return {connect,restore,logout,onAccountChange,send};
}
