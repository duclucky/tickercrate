import { spawn, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, formatUnits, http, zeroAddress } from 'viem';
import { foundry } from 'viem/chains';
import { cashOutcomes, evaluateRound, lots, micro, money } from './economics.mjs';
import { demoListing, demoListingAssets, evaluateListing, localMarketAssets } from './listing.mjs';
import { fundingBatches } from './funding.mjs';
import { confirmedTermsHash, serializeCommitTerms } from './commit-terms.mjs';
import { createSinglePacks } from './single-packs.mjs';
import { readDrawReceipt } from './draw.mjs';
import { createV3Exit } from './uniswap.mjs';
import { seedLocalV3 } from './local-v3.mjs';

const contracts = new URL('../contracts/',import.meta.url);
const deployArtifact = (file, name) => JSON.parse(readFileSync(new URL('out/'+file+'/'+name+'.json',contracts)));
const states=['Draft','Open','Sealed','Waiting for randomness','Ready to allocate','Allocated','Cancelled'];

async function localPort() {
  const probe=createServer();
  await new Promise((resolve,reject)=>probe.listen(0,'127.0.0.1',resolve).once('error',reject));
  const {port}=probe.address();
  await new Promise(resolve=>probe.close(resolve));
  return port;
}

export async function startLocalChain({dexOnly=false}={}) {
  execFileSync('forge',['build','--root',fileURLToPath(contracts)],{stdio:'pipe'});
  const port=await localPort();
  const process=spawn('anvil',['--silent','--host','127.0.0.1','--port',String(port),'--accounts','102','--chain-id','31337'],
    {stdio:'ignore',windowsHide:true});
  let launchError;
  process.once('error',error=>{launchError=error;});
  const transport=http('http://127.0.0.1:'+port,{retryCount:0,timeout:2500});
  const publicClient=createPublicClient({chain:foundry,transport});
  const wallet=createWalletClient({chain:foundry,transport});
  try {
    for (let i=0;;i++) {
      if (launchError) throw launchError;
      if (process.exitCode!==null || i>=70) throw new Error('The local EVM did not start.');
      try { if (await publicClient.getChainId()===31337) break; }
      catch { await new Promise(resolve=>setTimeout(resolve,100)); }
    }
    const wallets=await wallet.getAddresses();
    const sponsor=wallets[0],buyers=wallets.slice(1,-1);
    const treasury=dexOnly?wallets.at(-1):zeroAddress;
    const packArtifact=deployArtifact('GroupPack.sol',dexOnly?'FeeGroupPack':'GroupPack');
    const tokenArtifact=deployArtifact('GroupPack.t.sol','MockPackToken');
    const randomArtifact=deployArtifact('GroupPack.t.sol','MockPackRandomness');
    const rounds=new Map();
    const receipt=async hash=>{
      const result=await publicClient.waitForTransactionReceipt({hash,pollingInterval:75});
      if (result.status!=='success') throw new Error('The contract rejected this transaction.');
      return result;
    };
    async function deploy(artifact,args=[]) {
      const hash=await wallet.deployContract({account:sponsor,abi:artifact.abi,bytecode:artifact.bytecode.object??artifact.bytecode,args});
      const result=await receipt(hash);
      return {address:result.contractAddress,abi:artifact.abi};
    }
    const write=async (contract,functionName,args=[],account=sponsor)=>
      (await receipt(await wallet.writeContract({...contract,account,functionName,args}))).transactionHash;
    const read=(contract,functionName,args=[],blockNumber)=>publicClient.readContract({...contract,functionName,args,blockNumber});
    const usdc=await deploy(tokenArtifact);
    const listingAssets=dexOnly?localMarketAssets:demoListingAssets;
    const stock={};
    for (const {symbol} of listingAssets) stock[symbol]=await deploy(tokenArtifact);
    const random=await deploy(randomArtifact);
    const singleSeries=await deploy(deployArtifact('PackSeries.sol','PackSeries'),[usdc.address,treasury]);
    const sellerFeeBps=await read(singleSeries,'sellerFeeBps');
    const readClock=()=>publicClient.getBlock();
    await write(usdc,'mint',[sponsor,25_000_000_000n]);
    for (const address of buyers) await write(usdc,'mint',[address,1_000_000_000n]);
    for (const token of Object.values(stock)) await write(token,'mint',[sponsor,10_000_000_000n]);
    const dexContracts=dexOnly?await seedLocalV3({deploy,write,cash:usdc,stock,listingAssets,sponsor,timestamp:(await readClock()).timestamp}):null;
    const dex=dexContracts?createV3Exit({client:publicClient,cash:usdc.address,contracts:dexContracts}):null;

    async function createRound(id,title,settings,deadline) {
      const custom=settings?.groups!==undefined;
      const plan=custom?evaluateListing(settings,listingAssets,'full','group',sellerFeeBps):evaluateRound(settings);
      const inventory=custom?plan.groups.map(group=>{
        const symbols=Object.keys(group.assets);
        return {...group,bid:group.rawBid,label:symbols.join(' + ')+(symbols.length>1?' basket':' lot')};
      }):lots;
      const priceRaw=custom?plan.priceRaw:micro(plan.price);
      const reserve=custom?plan.reserveRaw:micro(plan.reserve);
      if (!plan.canOpen) throw new RangeError('The sponsor budget is short by '+plan.shortfall+' USDC.');
      if (await read(usdc,'balanceOf',[sponsor])<reserve)
        throw new RangeError('The sponsor wallet has insufficient USDC.');
      const quantities=Object.entries(stock).map(([symbol,token])=>({
        symbol,token,total:inventory.reduce((sum,lot)=>sum+(lot.assets[symbol]??0n)*BigInt(lot.count),0n),
      })).filter(asset=>asset.total>0n);
      for (const {symbol,token,total} of quantities) {
        if (await read(token,'balanceOf',[sponsor])<total) throw new RangeError('The sponsor has insufficient '+symbol+' inventory.');
      }
      const pack=await deploy(packArtifact,[usdc.address,random.address,priceRaw,plan.threshold,deadline,...(dexOnly?[treasury]:[])]);
      for (const {token,total} of quantities) {
        await write(token,'approve',[pack.address,total]);
      }
      if (reserve) await write(usdc,'approve',[pack.address,reserve]);
      const groups=inventory.map(lot=>({count:lot.count,buyback:lot.bid,
        assets:Object.entries(lot.assets).map(([symbol,amount])=>({token:stock[symbol].address,amount})),
      }));
      const [fundingLimit,assetLimit]=await Promise.all([
        read(pack,'MAX_FUNDING_LOTS'),read(pack,'MAX_FUNDING_ASSETS'),
      ]);
      let openTx;
      for (const batch of fundingBatches(groups,0,Number(fundingLimit),Number(assetLimit)))
        openTx=await write(pack,'fundLots',batch);
      const round={id,title,pack,plan,inventory,priceRaw,deadline,openTx};
      rounds.set(id,round);
      return round;
    }
    async function commit(round,address,expectedHash) {
      const {pack,priceRaw}=round;
      if (await read(pack,'state')!==1 || await read(pack,'committed',[address]) ||
          (await readClock()).timestamp>=round.deadline) throw new RangeError('This wallet cannot commit to this round.');
      const terms=serializeCommitTerms(await read(pack,'commitTerms'));
      const hash=confirmedTermsHash(terms,expectedHash);
      await write(usdc,'approve',[pack.address,priceRaw],address);
      return write(pack,'commitWithTerms',[hash],address);
    }
    const now=(await readClock()).timestamp;
    const standard=dexOnly?{...demoListing,threshold:50,dexOnly:true}:{threshold:50,price:'20',budget:'1050'};
    const live=await createRound('opening','Opening Bell',standard,now+86400n);
    const expired=await createRound('refund','Closing Bell',standard,now+1800n);
    if (dexOnly) {
      const pairs=listingAssets.map(({symbol})=>[symbol,'0.01']);
      const groups=Array.from({length:pairs.length/2},(_,index)=>({count:3,
        amounts:Object.fromEntries(pairs.slice(index*2,index*2+2))}));
      const terms=Object.fromEntries(listingAssets.map(({symbol,sampleCost})=>[symbol,{cost:sampleCost,reference:sampleCost}]));
      await createRound('sampler','Multi-stock Sampler',{...demoListing,groups,terms,fees:'0',target:'',dexOnly:true},now+86400n);
    }
    for (const buyer of buyers.slice(0,49)) {
      await commit(live,buyer);
      await commit(expired,buyer);
    }
    await publicClient.request({method:'evm_setNextBlockTimestamp',params:[Number(expired.deadline)]});
    await publicClient.request({method:'evm_mine',params:[]});

    function findRound(id) {
      if (!rounds.has(id)) throw new RangeError('Select an existing campaign.');
      return rounds.get(id);
    }
    function findBuyer(number) {
      if (!Number.isInteger(number) || !buyers[number-1]) throw new RangeError('Select a demo wallet.');
      return buyers[number-1];
    }
    function tokenFor(address) {
      return Object.entries(stock).find(([,token])=>token.address.toLowerCase()===address.toLowerCase());
    }

    async function snapshot(id,number) {
      const {pack,plan,title,deadline,openTx,priceRaw,inventory:listingInventory}=findRound(id);
      const address=findBuyer(number);
      const block=await readClock();
      const get=(method,args)=>read(pack,method,args,block.number);
      const [state,count,until,assigned,committed,claimed,refund,buyback,poolCash,buyerCash,terms,platformFee]=await Promise.all([
        get('state'),get('committedCount'),get('buybackUntil'),get('assignment',[address]),
        get('committed',[address]),get('claimed',[address]),get('refundLiability'),get('buybackLiability'),
        read(usdc,'balanceOf',[pack.address],block.number),read(usdc,'balanceOf',[address],block.number),get('commitTerms'),get('platformFeesAccrued'),
      ]);
      const inventory=await Promise.all(Array.from({length:plan.lotCount},(_,i)=>get('lots',[BigInt(i)])));
      let assignment=null;
      if (assigned) {
        const index=Number(assigned)-1;
        const lot=inventory[index];
        const assets=await get('lotAssets',[assigned-1n]);
        const holdings=await Promise.all(assets.map(async ({token,amount})=>{
          const [symbol,contract]=tokenFor(token);
          const holding=await read(contract,'balanceOf',[address],block.number);
          return {token,symbol,amountRaw:String(amount),quantity:formatUnits(amount,8),walletStock:formatUnits(holding,8),canDeliver:holding>=amount};
        }));
        assignment={...holdings[0],index:index+1,assets:holdings,bid:money(lot[2]),returned:lot[4],released:lot[5],
          canDeliver:holdings.every(asset=>asset.canDeliver)};
      }
      const [randomnessExpired,randomnessDeadline]=[2,3].includes(state)
        ?await Promise.all([get('randomnessExpired'),get('randomnessDeadline')]):[false,0n];
      const underfilled=state===1 && block.timestamp>=deadline;
      const withinBidWindow=state===5&&block.timestamp<until;
      const activeBid=withinBidWindow&&!!assignment&&assignment.bid!=='0';
      return {id,title,buyer:number,address,openTx,threshold:plan.threshold,price:plan.price,chainId:31337,sellerFeeBps,
        contract:pack.address,block:Number(block.number),timestamp:Number(block.timestamp),deadline:Number(deadline),
        status:underfilled||randomnessExpired?'Expired':states[state],state,count:Number(count),committed,claimed,assignment,activeBid,
        randomnessExpired,randomnessDeadline:Number(randomnessDeadline),
        buybackUntil:Number(until),balance:money(buyerCash),
        ledger:{escrow:money(poolCash),refund:money(refund),buyback:money(state===5&&!withinBidWindow?0n:buyback),
          platformFee:money(platformFee),
          free:state===5||state===6?money(poolCash-refund-(state===5&&!withinBidWindow?0n:buyback)-platformFee):'0',
          recoverable:state===5||state===6?inventory.filter(lot=>!lot[5]&&(!lot[3]||lot[4])).length:0,
          recovered:inventory.filter(lot=>lot[5]&&(!lot[3]||lot[4])).length},
        inventory:listingInventory.map(lot=>({label:lot.label,assets:Object.entries(lot.assets).map(([symbol,amount])=>({
          token:stock[symbol].address,symbol,quantity:formatUnits(amount,8),
        })),count:lot.count,odds:lot.count/plan.lotCount,bid:money(lot.bid),cashDelta:money(lot.bid-priceRaw)})),
        cashOutcomes:inventory.some(lot=>lot[2])?cashOutcomes(inventory.map(lot=>lot[2]),priceRaw):null,commitTerms:serializeCommitTerms(terms),
      };
    }
    async function proof(id) {
      const {pack}=findRound(id);
      const block=await readClock();
      return readDrawReceipt({chainId:31337,campaign:pack.address,block,
        read:(method,args)=>read(pack,method,args,block.number),
      });
    }
    let queue=Promise.resolve();
    const serialized=work=>{
      const operation=queue.then(work);
      queue=operation.catch(()=>{});
      return operation;
    };
    function action(id,number,intent,termsHash) {
      return serialized(async ()=>{
        const round=findRound(id), buyer=findBuyer(number), {pack,plan}=round;
        let transaction;
        if (termsHash!==undefined&&intent!=='commit') throw new RangeError('A terms hash is only used to commit.');
        if (intent==='commit') transaction=await commit(round,buyer,termsHash);
        else if (intent==='refund') transaction=await write(pack,'refund',[],buyer);
        else if (intent==='stock' || intent==='cash') transaction=await write(pack,'claim',[intent==='cash'],buyer);
        else if (intent==='sell') {
          const assigned=await read(pack,'assignment',[buyer]);
          if (!assigned) throw new RangeError('This wallet has no assigned lot.');
          const assets=await read(pack,'lotAssets',[assigned-1n]);
          for (const {token,amount} of assets) await write(tokenFor(token)[1],'approve',[pack.address,amount],buyer);
          transaction=await write(pack,'sellClaimed',[],buyer);
        } else if (intent==='settle') {
          let state=await read(pack,'state');
          if (state===2) { await write(pack,'requestDraw'); state=3; }
          if (state===3) {
            const request=await read(pack,'requestId');
            await write(random,'fulfill',[pack.address,request,BigInt('0x'+randomBytes(32).toString('hex'))]);
            state=4;
          }
          if (state!==4) throw new RangeError('This round is not ready to allocate.');
          transaction=await write(pack,'allocate');
        } else if (intent==='withdraw') transaction=await write(pack,'withdrawFreeCash');
        else if (intent==='recover') {
          for (let i=0;i<plan.lotCount;i+=20)
            transaction=await write(pack,'recoverInventory',[BigInt(i),BigInt(Math.min(i+20,plan.lotCount))]);
        } else throw new RangeError('Unknown campaign action.');
        return {transaction,...await snapshot(id,number)};
      });
    }
    const singleCoordinator=await deploy(deployArtifact('GroupPack.t.sol','MockPackCoordinator'));
    const singleAdapter=await deploy(deployArtifact('BasePackVRF.sol','BasePackVRF'),[
      singleCoordinator.address,'0x'+'01'.repeat(32),7n,3,false,
    ]);
    await write(singleSeries,'approveAdapter',[singleAdapter.address]);
    const singleFactory=await deploy(deployArtifact('SinglePackFactory.sol','SinglePackFactory'),[singleSeries.address]);
    const singleAssets=listingAssets.map(asset=>({...asset,address:stock[asset.symbol].address}));
    const single=createSinglePacks({client:publicClient,factory:singleFactory.address,cash:usdc.address,
      listingAssets:singleAssets,localAdapter:singleAdapter.address,confirmations:0,sellerFeeBps,supportsTimeoutRefunds:true});
    const singleActor=number=>number===0?sponsor:findBuyer(number);
    async function singleAction(id,number,body) {
      return serialized(async ()=>{
        const account=singleActor(number);
        const found=body.action==='simulate'?await single.snapshot(id,account):null;
        if (found) {
          const step=await single.settlement(id);
          if (!found.pending||!step.requestId||step.requestId==='0') throw new RangeError('Buy a pack first.');
          if (!step.next) {
            await write(singleCoordinator,'fulfill',[singleAdapter.address,BigInt(step.requestId),BigInt('0x'+randomBytes(32).toString('hex'))]);
          }
          for (let i=0;i<2;i++) {
            const pending=await single.settlement(id);
            if (pending.next) await receipt(await wallet.sendTransaction({account,...pending.next}));
          }
          return {id};
        }
        const transactions=await single.plan(id,account,body);
        let mined;
        for (const transaction of transactions) mined=await receipt(await wallet.sendTransaction({account,...transaction}));
        return body.action==='create'?await single.created(mined.transactionHash):{id,transaction:mined.transactionHash};
      });
    }
    return {
      list:()=>[...rounds.values()].map(({id,title})=>({id,title})), walletCount:buyers.length,listingAssets:singleAssets,
      dex,single,singleAssets,singleActor,singleAction,snapshot,proof,action,sellerFeeBps,
      async swap(account,transactions) {
        return serialized(async ()=>{
          let mined;
          for (const transaction of transactions) mined=await receipt(await wallet.sendTransaction({account,...transaction}));
          return {transaction:mined.transactionHash};
        });
      },
      create:settings=>serialized(async ()=>{
        if (rounds.size>=8) throw new RangeError('This local session supports up to eight rounds.');
        const deadline=(await readClock()).timestamp+86400n;
        const checkpoint=await publicClient.request({method:'evm_snapshot'});
        try {
          const round=await createRound('round-'+rounds.size,'Sponsor round '+(rounds.size-1),settings,deadline);
          return {id:round.id,title:round.title,transaction:round.openTx};
        } catch(error) {
          await publicClient.request({method:'evm_revert',params:[checkpoint]});
          throw error;
        }
      }),
      close:()=>process.kill(),
    };
  } catch (error) {
    process.kill();
    throw error;
  }
}
