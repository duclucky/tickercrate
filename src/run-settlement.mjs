import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createWalletClient, getAddress, http, parseTransaction, recoverTransactionAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { configuredNotices } from './notices.mjs';
import { startSepoliaSingle } from './single-packs.mjs';
import { startSepolia, sepoliaUsdc, coordinator, keyHash } from './sepolia.mjs';
import { createSettlementWorker, observeSettlement, openSettlementJournal } from './settlement-worker.mjs';

const {BASE_SEPOLIA_RPC_URL:url,PACKS_SETTLEMENT_KEY:envKey,PACKS_SETTLEMENT_DB:path,
  PACKS_SETTLEMENT_KEY_FILE:keyFile,PACKS_SETTLEMENT_MODE:mode='sign',
  PACKS_SETTLEMENT_SIGNER_HELPER:helper,PACKS_SETTLEMENT_ADDRESS:sender,
  PACKS_SETTLEMENT_SERIES:series,PACKS_SETTLEMENT_SPONSOR:configuredSponsor,
  PACKS_SETTLEMENT_MANAGED_ADAPTER:shared}=process.env;
if (!['sign','observe'].includes(mode)) throw new RangeError('Invalid settlement mode.');
const observeOnly=mode==='observe';
const key=observeOnly?null:keyFile?readFileSync(keyFile,'utf8').trim():envKey;
if (!observeOnly&&(!url||!path||(!key&&!(helper&&sender)))) throw new RangeError('Configure the settlement RPC, signer and journal path.');
if (series!==undefined&&!/^[1-9][0-9]*$/.test(series)) throw new RangeError('Invalid settlement series.');
if (shared&&(series||configuredSponsor)) throw new RangeError('Select managed adapter scope or traditional seller scope.');
if (observeOnly&&!shared&&(!series||!configuredSponsor)) throw new RangeError('Configure the observed series and Single sponsor.');
const invoke=promisify(execFile);
const stop=new AbortController();

function keystoreAccount(address) {
  return {
    address,
    async signTransaction({to,data,nonce,gas,maxFeePerGas,maxPriorityFeePerGas}) {
      if (!to||!data||gas>8_000_000n||maxFeePerGas>1_000_000_000n) {
        throw new RangeError('Settlement exceeded the configured signer limits.');
      }
      const {stdout}=await invoke('pwsh',['-NoProfile','-NonInteractive','-File',helper,'-Mode','Sign',
        '-Name','packs-sponsor','-From',address,'-To',to,'-Data',data,'-Nonce',String(nonce),
        '-Gas',String(gas),'-Fee',String(maxFeePerGas),'-Tip',String(maxPriorityFeePerGas)],
        {timeout:40_000,windowsHide:true,signal:stop.signal});
      const raw=stdout.trim();
      const decoded=parseTransaction(raw);
      if (decoded.chainId!==84532||decoded.nonce!==nonce||decoded.to?.toLowerCase()!==to.toLowerCase()||
          decoded.data!==data||(decoded.value??0n)!==0n||decoded.gas!==gas||decoded.maxFeePerGas!==maxFeePerGas||
          decoded.maxPriorityFeePerGas!==maxPriorityFeePerGas||
          (await recoverTransactionAddress({serializedTransaction:raw})).toLowerCase()!==address.toLowerCase()) {
        throw new Error('Keystore returned an unexpected settlement transaction.');
      }
      return raw;
    },
  };
}
const account=observeOnly?null:key?privateKeyToAccount(key):keystoreAccount(getAddress(sender));
const singleSponsor=shared?null:getAddress(configuredSponsor??account.address).toLowerCase();
const chain=await startSepolia({url});
const managedAdapter=shared?getAddress(shared):null;
if (managedAdapter&&managedAdapter!==chain.managedAdapter) throw new Error('The worker must match the active factory-managed adapter.');
const client=chain.client;
const journal=observeOnly?null:openSettlementJournal(path);
const notices=observeOnly?null:configuredNotices();
const depth=Number(process.env.PACKS_CONFIRMATIONS??2);
const single=await startSepoliaSingle({client,listingAssets:chain.listingAssets,cash:sepoliaUsdc,coordinator,keyHash});
const inScope=row=>row.adapter?.toLowerCase()===managedAdapter?.toLowerCase();
const groupRounds=()=>chain.list().filter(row=>managedAdapter?inScope(row):!series||row.series===series);
const settlementChain={...chain,
  async list() {
    const singles=single?(await single.list()).filter(row=>managedAdapter?inScope(row):row.sponsor.toLowerCase()===singleSponsor):[];
    return [...groupRounds(),...singles.map(row=>({id:'single:'+row.id}))];
  },
  settlement(id,block) {
    return id.startsWith('single:')?single.settlement(id.slice(7),block):chain.settlement(id,block);
  },
};
function signingWorker() {
  const signer=createWalletClient({chain:baseSepolia,transport:http(url,{timeout:10_000,retryCount:0})});
  const wallet={async prepareTransactionRequest(request) {
    const prepared=await signer.prepareTransactionRequest({...request,account:key?request.account:request.account.address,value:0n});
    if (prepared.chainId!==84532||prepared.gas>8_000_000n||prepared.maxFeePerGas>150_000_000n)
      throw new RangeError('Settlement exceeded the configured signer limits.');
    return prepared;
  }};
  return createSettlementWorker({chain:settlementChain,client,wallet,account,journal,confirmations:depth});
}
const worker=observeOnly?null:signingWorker();
let lastWaiting='';
let lastObservation='';
let started=false;
for (const signal of ['SIGTERM','SIGINT']) process.once(signal,()=>stop.abort());
try {
  while (!stop.signal.aborted) {
    try {
      const result=observeOnly?await observeSettlement({chain:settlementChain,client,confirmations:depth}):await worker.tick();
      if (!started) {
        console.log(JSON.stringify({status:'ready',mode,chainId:84532,series:series??null,managedAdapter,
          campaigns:(await settlementChain.list()).length,notifications:!!notices,...(account?{signer:account.address}:{})}));
        started=true;
      }
      if (result.status!=='observing') console.log(JSON.stringify(result));
      if (observeOnly) {
        const observation=JSON.stringify(result);
        if (observation!==lastObservation) console.log(observation);
        lastObservation=observation;
      }
      if (result.waiting) {
        const waiting=JSON.stringify(result.waiting.map(({seconds,...entry})=>({...entry,minutes:Math.floor(seconds/60)})));
        if (waiting!==lastWaiting) {
          if (result.waiting.length) console.log(JSON.stringify({status:'waiting',rounds:result.waiting}));
          lastWaiting=waiting;
        }
      }
      if (notices) {
        await chain.refreshCatalog();
        const latest=await client.getBlockNumber({cacheTime:0});
        if (latest>=BigInt(depth)) {
          const pin=await client.getBlock({blockNumber:latest-BigInt(depth)});
          await notices.dispatch({
            read:(id,wallet)=>chain.noticeState(id,wallet,pin.number),
            validate:async()=>(await client.getBlock({blockNumber:pin.number})).hash===pin.hash,
          });
        }
      }
    } catch (error) {
      console.error('Settlement tick failed:',error.name);
    }
    await delay(observeOnly?30_000:3000,undefined,{signal:stop.signal}).catch(error=>{
      if (error.name!=='AbortError') throw error;
    });
  }
} finally {
  journal?.close();
  notices?.close();
}
