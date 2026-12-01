const chainId='0x14a34';
const hexAddress=/^0x[\da-f]{40}$/i;
const hexData=/^0x(?:[\da-f]{2})+$/i;

export function renderWalletButton(button,account,prompt='Connect wallet') {
  button.textContent=account?account.slice(0,6)+'…'+account.slice(-4):prompt;
  button.title=account?'Connected wallet '+account:'';
  button.setAttribute('aria-label',account?button.title:prompt);
}

export function createWallet(provider) {
  async function connect() {
    if (!provider?.request) throw new Error('Open this page in a browser with an Ethereum wallet.');
    const [account]=await provider.request({method:'eth_requestAccounts'});
    if (!hexAddress.test(account??'')) throw new Error('The wallet did not return an account.');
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
    await checkNetwork();
    let hash;
    for (const {to,data} of transactions) {
      const [active]=await provider.request({method:'eth_accounts'});
      if (active?.toLowerCase()!==account.toLowerCase() || await provider.request({method:'eth_chainId'})!==chainId)
        throw new Error('Your account or chain changed. Refresh the campaign before signing.');
      if (!hexAddress.test(to)||!hexData.test(data)) throw new Error('The campaign returned invalid transaction data.');
      hash=await provider.request({method:'eth_sendTransaction',params:[{from:account,to,data,value:'0x0'}]});
      await confirmed(hash);
    }
    return hash;
  }
  return {connect,send};
}
