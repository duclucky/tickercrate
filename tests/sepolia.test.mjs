import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, decodeFunctionData, erc20Abi, http, parseUnits, zeroAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createSettlementWorker, observeSettlement, openSettlementJournal } from '../src/settlement-worker.mjs';
import { baseSepolia } from 'viem/chains';
import { coordinator, keyHash, sepoliaUsdc, startSepolia } from '../src/sepolia.mjs';
import { createWallet } from '../web/wallet.js';
import { createSinglePacks } from '../src/single-packs.mjs';
import { verifyDraw } from '../src/draw.mjs';
import { openSepoliaClient } from '../src/sepolia-rpc.mjs';
import { createSeriesCatalog } from '../src/series.mjs';
import { createTickerCrateMcp } from '../src/mcp.mjs';

const root=new URL('../contracts/',import.meta.url);
const load=(file,name)=>JSON.parse(readFileSync(new URL('out/'+file+'.sol/'+name+'.json',root)));

test('the series catalog splits capped RPC log windows and keeps confirmed legacy events',async ()=>{
  const factory='0x0000000000000000000000000000000000000001';
  const wallet='0x0000000000000000000000000000000000000002';
  const successful=[];
  const latest=420n;
  const catalog=createSeriesCatalog({client:{
    getBlock:async({blockNumber=latest})=>({number:blockNumber,hash:'block-'+blockNumber}),
    readContract:async()=>sepoliaUsdc,
    async getContractEvents({fromBlock,toBlock}) {
      if (toBlock-fromBlock>=200n) {
        const error=new Error('Invalid block range');
        error.walk=predicate=>predicate({code:-32614})?{code:-32614}:undefined;
        throw error;
      }
      successful.push([fromBlock,toBlock]);
      return [1n,201n,401n].filter(blockNumber=>fromBlock<=blockNumber&&blockNumber<=toBlock)
        .map(blockNumber=>({eventName:'SeriesCreated',blockNumber,logIndex:0,
          args:{seriesId:blockNumber,owner:wallet,title:'Pool series'}}));
    },
  },address:factory,fromBlock:'1',confirmations:2,abi:[],transaction:()=>{},sepoliaUsdc});
  await catalog.sync();
  assert.deepEqual(catalog.list().map(series=>series.id),['1','201','401']);
  assert.equal(successful[0][0],1n);
  assert.equal(successful.at(-1)[1],418n);
  assert(successful.slice(1).every(([first],i)=>first===successful[i][1]+1n));
});

test('Base Sepolia reads recover through a chain-validated backup when the primary is unavailable',async t=>{
  async function endpoint(chain,available,block) {
    const server=httpServer(async (req,res)=>{
      if (!available()) {res.writeHead(503);res.end();return;}
      let body='';
      for await (const chunk of req) body+=chunk;
      const respond=({id,method})=>({jsonrpc:'2.0',id,result:method==='eth_chainId'?chain:block});
      const calls=JSON.parse(body);
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify(Array.isArray(calls)?calls.map(respond):respond(calls)));
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>server.close());
    return 'http://127.0.0.1:'+server.address().port;
  }
  let primaryUp=true;
  const url=await endpoint('0x14a34',()=>primaryUp,'0x20');
  const backup=await endpoint('0x14a34',()=>true,'0x21');
  const wrong=await endpoint('0x1',()=>true,'0x22');
  const trusted=await openSepoliaClient({url,backup});
  const mismatched=await openSepoliaClient({url,backup:wrong});
  assert.equal(await trusted.getBlockNumber({cacheTime:0}),32n);
  primaryUp=false;
  assert.equal(await trusted.getBlockNumber({cacheTime:0}),33n);
  await assert.rejects(mismatched.getBlockNumber({cacheTime:0}));
});

test('read-only settlement reports ready and waiting work without a signer or journal',async ()=>{
  const rows=[{id:'group'},{id:'single:pool'},{id:'finished'}];
  let started=0;
  const report=await observeSettlement({
    chain:{refreshCatalog:async()=>{},list:()=>rows,
      async settlement(id,block) {
        assert.equal(block,8n);
        started++;
        await Promise.resolve();
        assert.equal(started,rows.length);
        if (id==='group') return {state:2,requestId:'0',next:{}};
        if (id==='single:pool') return {state:3,requestId:'5',reason:'Waiting for VRF'};
        return {state:5,requestId:'9'};
      }},
    client:{getBlockNumber:async()=>10n,getBlock:async ({blockNumber})=>({number:blockNumber})},
    confirmations:2,
  });
  assert.deepEqual(report.pending,[
    {campaign:'group',state:2,requestId:'0',ready:true},
    {campaign:'single:pool',state:3,requestId:'5',ready:false,reason:'Waiting for VRF'},
  ]);
});

test('the browser wallet refuses to sign if the active network stays wrong',async ()=>{
  const account='0x0000000000000000000000000000000000000001';
  const methods=[];
  const browser=createWallet({request:async ({method})=>{
    methods.push(method);
    if(method==='eth_accounts') return [account];
    if(method==='eth_chainId') return '0x1';
    if(method==='wallet_switchEthereumChain') return null;
    throw new Error('Unexpected '+method);
  }});
  await assert.rejects(browser.send(account,[{to:account,data:'0x01020304'}],async()=>{}),/account or chain changed/);
  assert(!methods.includes('eth_sendTransaction'));
});

test('Sepolia adapter exposes wallet-signed funding and permissionless VRF steps with verified receipts', {timeout:process.env.PACKS_TEST_BROWSER==='1'?110_000:40_000}, async t=>{
  execFileSync('forge',['build','--root',fileURLToPath(root)],{stdio:'pipe'});
  const socket=createServer();
  await new Promise(resolve=>socket.listen(0,'127.0.0.1',resolve));
  const {port}=socket.address();
  await new Promise(resolve=>socket.close(resolve));
  const node=spawn('anvil',['--silent','--host','127.0.0.1','--port',String(port),'--chain-id','84532'],
    {stdio:'ignore',windowsHide:true});
  try {
    const url='http://127.0.0.1:'+port;
    const transport=http(url,{retryCount:0,timeout:2500});
    const client=createPublicClient({chain:baseSepolia,transport});
    const signer=createWalletClient({chain:baseSepolia,transport});
    for (let attempt=0;;attempt++) {
      try { await client.getChainId(); break; }
      catch(error) {if (attempt===30) throw error; await new Promise(r=>setTimeout(r,100));}
    }
    const [sponsor,buyer,second]=await signer.getAddresses();
    const check=async hash=>{
      const receipt=await client.waitForTransactionReceipt({hash,pollingInterval:100});
      assert.equal(receipt.status,'success');
      return receipt;
    };
    const deploy=async (artifact,args=[])=>{
      const receipt=await check(await signer.deployContract({abi:artifact.abi,bytecode:artifact.bytecode.object,account:sponsor,args}));
      return {address:receipt.contractAddress,abi:artifact.abi};
    };
    const write=async (contract,functionName,args=[])=>check(await signer.writeContract({...contract,account:sponsor,functionName,args}));
    async function fixed(artifact,address) {
      await client.request({method:'anvil_setCode',params:[address,artifact.deployedBytecode.object]});
      return {address,abi:artifact.abi};
    }
    const cash=await fixed(load('SepoliaFixture.t','FixtureUsdc'),sepoliaUsdc);
    const service=await fixed(load('SepoliaFixture.t','FixtureCoordinator'),coordinator);
    const adapter=await deploy(load('BasePackVRF','BasePackVRF'),[coordinator,keyHash,7n,3,false]);
    const stock=await deploy(load('SepoliaStock','SepoliaStock'),['testAAPL',50_000_000n]);
    const secondStock=await deploy(load('SepoliaStock','SepoliaStock'),['testNVDA',50_000_000n]);
    const abi=load('GroupPack','GroupPack');
    const start=(await client.getBlock()).timestamp;
    async function seed(deadline) {
      const round=await deploy(abi,[cash.address,adapter.address,1_000_000n,2,deadline]);
      await write(adapter,'registerCampaign',[round.address]);
      await write(stock,'approve',[round.address,3_000_000n]);
      await write(secondStock,'approve',[round.address,7_000_000n]);
      const aapl={token:stock.address,amount:1_000_000n}, nvda={token:secondStock.address,amount:2_000_000n};
      await write(round,'fundBasket',[[aapl,nvda],650_000n]);
      await write(round,'fundBasket',[[nvda,aapl],650_000n]);
      await write(round,'fundBasket',[[aapl,{...nvda,amount:3_000_000n}],650_000n]);
      await write(cash,'approve',[round.address,1_950_000n]);
      await write(round,'open');
      return round.address;
    }
    await write(cash,'mint',[sponsor,10_000_000n]);
    await write(cash,'mint',[buyer,8_000_000n]);
    await write(cash,'mint',[second,8_000_000n]);
    const round=await seed(start+3_600n), refund=await seed(start+180n);
    const draft=await deploy(abi,[cash.address,adapter.address,1_000_000n,2,start+3_600n]);
    await write(adapter,'registerCampaign',[draft.address]);
    const large=await deploy(abi,[cash.address,adapter.address,20_000_000n,50,start+3_600n]);
    await write(adapter,'registerCampaign',[large.address]);
    const heavy=await deploy(abi,[cash.address,adapter.address,20_000_000n,50,start+3_600n]);
    await write(adapter,'registerCampaign',[heavy.address]);
    const application=await startSepolia({
      url,addresses:[round,refund,draft.address,large.address,heavy.address].join(','),assets:[stock.address,secondStock.address].join(','),
    });
    const before=await application.snapshot(round,buyer);
    assert.equal(before.purchaseEligible,true);
    const narrowed=await startSepolia({url,addresses:round,assets:stock.address,dexOnly:true});
    const restricted=await narrowed.snapshot(round,buyer);
    assert.equal(restricted.purchaseEligible,false);
    assert.equal(restricted.inventory[0].assets[1].unlisted,true);
    await assert.rejects(narrowed.plan(round,buyer,'commit'),/outside the supported listing catalog/);
    assert.equal(before.ledger.escrow,'1.95');
    assert.deepEqual(before.inventory.map(lot=>lot.count),[2,1]);
    assert.deepEqual(before.inventory[0].assets.map(asset=>asset.symbol),['testAAPL','testNVDA']);
    assert.equal(before.cashOutcomes.minimumDelta,'-0.35');
    assert.equal(before.commitTerms.minimumBuyback,'0.65');
    assert.deepEqual(before.commitTerms.minimumHoldings.map(asset=>asset.amountRaw),['1000000','2000000']);
    const termsHash=before.commitTerms.termsHash;
    await assert.rejects(application.proof(round),/allocated campaign/);
    await assert.rejects(application.plan(round,buyer,'commit',refund),/terms hash/);
    const otherTerms=(await application.snapshot(refund,buyer)).commitTerms.termsHash;
    await assert.rejects(application.plan(round,buyer,'commit',otherTerms),/terms changed/);
    assert.equal((await application.snapshot(round,buyer)).balance,before.balance);
    let active=buyer;
    const browser=createWallet({request:({method,params})=>{
      if(method==='eth_chainId') return '0x14a34';
      if(method==='eth_accounts'||method==='eth_requestAccounts') return [active];
      if(method==='eth_sendTransaction') {
        const [{from,to,data}]=params;
        return signer.sendTransaction({account:from,to,data});
      }
      throw new Error(method);
    }});
    const act=async (id,who,action,expectedTerms)=>{
      active=who;
      const plan=await application.plan(id,who,action,expectedTerms);
      return browser.send(who,plan,async hash=>{
        await check(hash);
        assert.equal(await application.receive(hash),'success');
      });
    };
    const guarded=await application.plan(round,buyer,'commit');
    const approval=decodeFunctionData({abi:erc20Abi,data:guarded[0].data});
    assert.equal(approval.functionName,'approve');
    assert.equal(approval.args[0].toLowerCase(),round.toLowerCase());
    assert.equal(approval.args[1],1_000_000n);
    assert.deepEqual(decodeFunctionData({abi:abi.abi,data:guarded.at(-1).data}),
      {functionName:'commitWithTerms',args:[termsHash]});
    assert.deepEqual(await application.plan(round,buyer,'commit',termsHash),guarded);
    await act(round,buyer,'commit');
    assert.equal(await client.readContract({...cash,functionName:'balanceOf',args:[buyer]}),7_000_000n);
    await act(round,second,'commit');
    await assert.rejects(application.plan(round,buyer,'request'),/fund its Chainlink subscription/);
    await write(service,'configure',[adapter.address,10n]);
    await act(round,buyer,'request');
    const waiting=await application.snapshot(round,buyer);
    assert.equal(waiting.status,'Waiting for VRF');
    assert.equal(waiting.drawReady,false);
    await write(service,'fulfill',[adapter.address,BigInt(waiting.vrf.requestId),0n]);
    assert.equal((await application.snapshot(round,buyer)).drawReady,true);
    await act(round,buyer,'publish');
    await act(round,second,'allocate');
    const proof=await application.proof(round);
    assert.deepEqual(verifyDraw(proof),{termsHash,lotCount:3,participantCount:2});
    assert.equal(proof.seed,'0');
    const forged=structuredClone(proof);
    forged.lots[0].bidRaw='651000';
    assert.throws(()=>verifyDraw(forged),/frozen hash/);
    forged.lots[0].bidRaw=proof.lots[0].bidRaw;
    forged.seed='1';
    assert.throws(()=>verifyDraw(forged),/draw hash/);
    forged.seed=proof.seed;
    forged.minimumBuybackRaw='660000';
    assert.throws(()=>verifyDraw(forged),/guarantees/);
    forged.minimumBuybackRaw=proof.minimumBuybackRaw;
    forged.participants[0].wallet=sponsor;
    assert.throws(()=>verifyDraw(forged),/roster/);
    forged.participants[0].wallet=proof.participants[0].wallet;
    forged.participants[0].lot=0;
    assert.throws(()=>verifyDraw(forged),/Assignment/);
    const replay=execFileSync(process.execPath,[fileURLToPath(new URL('../scripts/verify-draw.mjs',import.meta.url)),'-',url],
      {input:JSON.stringify(proof),encoding:'utf8',timeout:10_000});
    assert.equal(JSON.parse(replay).verification,'onchain');
    await act(round,buyer,'stock');
    const delivered=(await application.snapshot(round,buyer)).assignment;
    assert.equal(delivered.assets.length,2);
    assert(delivered.assets.every(asset=>asset.quantity===asset.walletStock));
    const [firstLeg]=delivered.assets;
    const quantity=parseUnits(firstLeg.quantity,8);
    await check(await signer.writeContract({address:firstLeg.token,account:buyer,abi:erc20Abi,functionName:'transfer',args:[second,quantity]}));
    await assert.rejects(application.plan(round,buyer,'sell'),/unavailable/);
    await check(await signer.writeContract({address:firstLeg.token,account:second,abi:erc20Abi,functionName:'transfer',args:[buyer,quantity]}));
    const sell=await application.plan(round,buyer,'sell');
    assert.equal(sell.length,3);
    for (const [index,approval] of sell.slice(0,2).entries()) {
      const asset=delivered.assets[index];
      assert.equal(approval.to,asset.token);
      const [spender,amount]=decodeFunctionData({abi:erc20Abi,data:approval.data}).args;
      assert.equal(spender.toLowerCase(),round.toLowerCase());
      assert.equal(amount,parseUnits(asset.quantity,8));
    }
    await act(round,buyer,'sell');
    await act(round,second,'cash');
    const after=await application.snapshot(round,buyer);
    assert.equal(after.assignment.returned,true);
    assert(after.assignment.assets.every(asset=>asset.walletStock==='0'));
    assert.equal(after.ledger.buyback,'0');
    await act(round,buyer,'recover');
    await act(round,sponsor,'withdraw');
    assert.equal((await application.snapshot(round,buyer)).ledger.escrow,'0');
    const expiring=await application.snapshot(refund,buyer);
    await act(refund,buyer,'commit',expiring.commitTerms.termsHash);
    const refundBefore=await application.snapshot(refund,buyer);
    await client.request({method:'evm_setNextBlockTimestamp',params:[Number(start+180n)]});
    await client.request({method:'evm_mine',params:[]});
    await act(refund,buyer,'refund');
    assert.equal(Number((await application.snapshot(refund,buyer)).balance)-Number(refundBefore.balance),1);
    assert.equal(decodeFunctionData({abi:abi.abi,data:(await application.plan(refund,sponsor,'withdraw'))[0].data}).functionName,'withdrawFreeCash');

    active=sponsor;
    await write(cash,'mint',[sponsor,1_050_000_000n]);
    const largeListing={
      groups:[{count:30,amounts:{testAAPL:'0.001'},bid:'16'},
        {count:20,amounts:{testNVDA:'0.002'},bid:'18'},
        {count:10,amounts:{testAAPL:'0.001',testNVDA:'0.002'},bid:'21'}],
      terms:{testAAPL:{cost:'40'},testNVDA:{cost:'15'}},fees:'0',target:'0',bidPercent:'90',price:'20',threshold:50,
    };
    const largePlan=await application.planListing(large.address,sponsor,largeListing);
    assert.equal(largePlan.length,4,'three exact approvals and one batch should fund and open 60 lots');
    const batchArgs=largePlan.slice(3).map(tx=>{
      const data=decodeFunctionData({abi:abi.abi,data:tx.data});
      assert.equal(data.functionName,'fundLots');
      return data.args;
    });
    assert.deepEqual(batchArgs.map(([groups,start,open])=>[groups.map(group=>group.count),start,open]),[
      [[30,20,10],0n,true],
    ]);
    const batchGas=[];
    const recordBatchGas=async hash=>{batchGas.push((await check(hash)).gasUsed);};
    await browser.send(sponsor,largePlan.slice(0,3),recordBatchGas);
    const preapproved=await application.planListing(large.address,sponsor,largeListing);
    assert.deepEqual(preapproved,largePlan.slice(3));
    await browser.send(sponsor,preapproved,recordBatchGas);
    const stocked=await application.snapshot(large.address,buyer);
    assert.deepEqual([stocked.status,stocked.lotCount,stocked.ledger.escrow],['Open',60,'1050']);
    assert.deepEqual(stocked.inventory.map(lot=>[lot.count,lot.bid]),[[30,'16'],[20,'18'],[10,'21']]);

    const conventional=await deploy(abi,[cash.address,adapter.address,20_000_000n,50,start+3_600n]);
    await write(cash,'mint',[sponsor,1_050_000_000n]);
    const perLotGas=[];
    async function recordPerLot(...transaction) {
      perLotGas.push((await write(...transaction)).gasUsed);
    }
    await recordPerLot(stock,'approve',[conventional.address,4_000_000n]);
    await recordPerLot(secondStock,'approve',[conventional.address,6_000_000n]);
    await recordPerLot(cash,'approve',[conventional.address,1_050_000_000n]);
    const apple={token:stock.address,amount:100_000n};
    const nvidia={token:secondStock.address,amount:200_000n};
    for (let i=0;i<30;i++) await recordPerLot(conventional,'fundLot',[apple.token,apple.amount,16_000_000n]);
    for (let i=0;i<20;i++) await recordPerLot(conventional,'fundLot',[nvidia.token,nvidia.amount,18_000_000n]);
    for (let i=0;i<10;i++) await recordPerLot(conventional,'fundBasket',[[apple,nvidia],21_000_000n]);
    await recordPerLot(conventional,'open');
    const sumGas=receipts=>receipts.reduce((sum,gas)=>sum+gas,0n);
    assert.equal(perLotGas.length,64);
    assert.equal(batchGas.length,4);
    assert(sumGas(batchGas)<sumGas(perLotGas));
    t.diagnostic('60 lots on local Anvil including approvals and opening: '+sumGas(perLotGas)+' gas per-lot path, '+
      sumGas(batchGas)+' gas batched. Largest batch: '+batchGas.slice(3).reduce((max,gas)=>gas>max?gas:max,0n)+' gas.');

    await write(cash,'mint',[sponsor,60_000_000n]);
    const heavyListing={...largeListing,groups:[{count:60,amounts:{testAAPL:'0.001',testNVDA:'0.002'},bid:'1'}]};
    const heavyPlan=await application.planListing(heavy.address,sponsor,heavyListing);
    assert.equal(heavyPlan.length,5);
    assert.deepEqual(heavyPlan.slice(3).map(tx=>{
      const [groups,start,open]=decodeFunctionData({abi:abi.abi,data:tx.data}).args;
      return [groups[0].count,start,open];
    }),[[40,0n,false],[20,40n,true]]);
    await browser.send(sponsor,heavyPlan.slice(0,4),check);
    assert.equal((await application.snapshot(heavy.address,buyer)).lotCount,40);
    const resumedHeavy=await application.planListing(heavy.address,sponsor,heavyListing);
    assert.deepEqual(resumedHeavy,heavyPlan.slice(4));
    await browser.send(sponsor,resumedHeavy,check);
    const heavyRound=await application.snapshot(heavy.address,buyer);
    assert.deepEqual([heavyRound.status,heavyRound.lotCount,heavyRound.ledger.escrow],['Open',60,'60']);

    const listing={
      groups:[{count:1,amounts:{testAAPL:'0.01'},bid:'0.9'},
        {count:1,amounts:{testAAPL:'0.01',testNVDA:'0.02'},bid:'0.95'}],
      terms:{testAAPL:{cost:'40'},testNVDA:{cost:'15'}},fees:'0',target:'0',bidPercent:'90',price:'1',
    };
    await assert.rejects(application.planListing(draft.address,buyer,listing),/sponsor wallet/);
    await assert.rejects(application.planListing(draft.address,sponsor,{...listing,price:'1.01'}),/fixed threshold and commit price/);
    await assert.rejects(application.planListing(draft.address,sponsor,{...listing,
      policy:{minimumHoldings:{testNVDA:'0.01'},minimumBuyback:'0.9'},
    }),/Lot group 1 does not meet/);
    listing.policy={minimumHoldings:{testAAPL:'0.01'},minimumBuyback:'0.9'};
    active=sponsor;
    const funding=await application.planListing(draft.address,sponsor,listing);
    assert.equal(funding.length,4);
    assert.equal(decodeFunctionData({abi:abi.abi,data:funding[3].data}).functionName,'fundLots');
    await browser.send(sponsor,funding.slice(0,3),check);
    await write(draft,'fundLot',[stock.address,1_000_000n,900_000n]);
    const original=decodeFunctionData({abi:abi.abi,data:funding[3].data});
    await assert.rejects(client.simulateContract({...draft,account:sponsor,...original}),/UnexpectedLotCount/);
    await assert.rejects(application.planListing(draft.address,sponsor,{
      ...listing,groups:[{...listing.groups[0],bid:'0.91'},listing.groups[1]],
    }),/funded inventory differs/);
    const resumed=await application.planListing(draft.address,sponsor,listing);
    assert.deepEqual(resumed.map(tx=>decodeFunctionData({abi:abi.abi,data:tx.data}).functionName),['fundLots']);
    await browser.send(sponsor,resumed,check);
    const listed=await application.snapshot(draft.address,buyer);
    assert.deepEqual([listed.status,listed.threshold,listed.price,listed.ledger.escrow],['Open',2,'1','1.85']);
    assert.deepEqual(listed.inventory.map(group=>group.assets.map(asset=>asset.quantity)),[['0.01'],['0.01','0.02']]);
    assert.deepEqual(listed.inventory.map(group=>group.bid),['0.9','0.95']);
    const factoryArtifact=load('PackSeries','PackSeries');
    const factory=await deploy(factoryArtifact,[cash.address,zeroAddress]);
    const factoryBlock=String(await client.getBlockNumber({cacheTime:0}));
    const factoryOptions={url,factory:factory.address,factoryBlock,confirmations:0,assets:[stock.address,secondStock.address].join(',')};
    const platform=await startSepolia(factoryOptions);
    const seriesTx=await browser.send(sponsor,[platform.catalog.create('Friday Stocks')],check);
    assert.deepEqual(await platform.catalog.result(seriesTx),{id:'1'});
    const adapterOptions={adapter:adapter.address,reduced:true,deadline:Number(start+7_200n),expectedEdition:'1'};
    const offer={...listing,groups:[...listing.groups,{count:1,amounts:{testAAPL:'0.01'},bid:'0.90'}],threshold:2};
    await assert.rejects(platform.planEdition('1',buyer,{...offer,...adapterOptions}),/owner wallet/);
    await assert.rejects(platform.planEdition('1',sponsor,{...offer,...adapterOptions}),/approved Base Sepolia/);
    await write(factory,'approveAdapter',[adapter.address]);
    const make=await platform.planEdition('1',sponsor,{...offer,...adapterOptions});
    const launched=await browser.send(sponsor,[make],check);
    const first=(await platform.catalog.result(launched)).campaign;
    const seriesPack=load('PackSeries','SeriesPack');
    assert.equal((await platform.snapshot(first,sponsor)).isSponsor,true);
    assert.equal((await platform.snapshot(first,buyer)).isSponsor,false);
    await assert.rejects(platform.planEdition('1',sponsor,{...offer,...adapterOptions}),/edition number changed/);
    const firstPlan=await platform.planListing(first,sponsor,offer);
    assert.equal(decodeFunctionData({abi:adapter.abi,data:firstPlan[0].data}).functionName,'registerCampaign');
    await browser.send(sponsor,firstPlan,check);
    assert.equal((await platform.snapshot(first,buyer)).ledger.escrow,'1.85');

    const beforeSecond=await client.request({method:'evm_snapshot'});
    const secondOffer={...offer,price:'1.25'};
    let next=await platform.planEdition('1',sponsor,{...secondOffer,...adapterOptions,expectedEdition:'2'});
    let nextHash=await browser.send(sponsor,[next],check);
    await platform.catalog.result(nextHash);
    assert.equal(platform.catalog.get('1').editions.length,2);
    await client.request({method:'evm_revert',params:[beforeSecond]});
    await platform.refreshCatalog();
    assert.equal(platform.catalog.get('1').editions.length,1);
    next=await platform.planEdition('1',sponsor,{...secondOffer,...adapterOptions,expectedEdition:'2',deadline:Number(start+3_000n)});
    nextHash=await browser.send(sponsor,[next],check);
    const secondEdition=(await platform.catalog.result(nextHash)).campaign;
    const restored=await startSepolia(factoryOptions);
    await restored.refreshCatalog();
    assert.deepEqual(restored.list().map(({edition})=>edition),['1','2']);
    await browser.send(sponsor,await restored.planListing(secondEdition,sponsor,secondOffer),check);
    assert.equal((await restored.snapshot(secondEdition,buyer)).price,'1.25');
    async function participate(id,who,action) {
      active=who;
      return browser.send(who,await restored.plan(id,who,action),check);
    }
    await participate(first,buyer,'commit');
    await participate(first,second,'commit');
    await participate(secondEdition,buyer,'commit');
    assert.equal((await restored.snapshot(secondEdition,buyer)).count,1);
    const account=privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
    assert.equal(account.address,sponsor);
    const directory=mkdtempSync(fileURLToPath(new URL('../.worker-test-',import.meta.url)));
    const path=directory+'/journal.sqlite';
    let journal=openSettlementJournal(path);
    const other=openSettlementJournal(path);
    const makeWorker=(journal,rpc=client)=>createSettlementWorker({
      chain:restored,client:rpc,wallet:signer,account,journal,confirmations:0,
    });
    try {
      const brokenTransport={...client,sendRawTransaction:async()=>{throw new Error('RPC disconnected');}};
      const initial=await Promise.all([makeWorker(journal,brokenTransport).tick(),makeWorker(other).tick()]);
      assert.deepEqual(initial.map(result=>result.status).sort(),['awaiting-reconciliation','busy']);
      journal.close();
      journal=openSettlementJournal(path);
      const worker=makeWorker(journal);
      const resumed=await worker.tick();
      assert.equal(resumed.status,'broadcast');
      assert.equal(resumed.hash,initial[0].hash);
      assert.equal((await worker.tick()).status,'success');
      const waiting=(await restored.snapshot(first,buyer)).vrf.requestId;
      assert(waiting);
      assert.equal((await worker.tick()).status,'observing');
      assert.equal((await restored.snapshot(first,buyer)).vrf.requestId,waiting);
      await write(service,'fulfill',[adapter.address,BigInt(waiting),0n]);
      for (const expected of ['broadcast','success','broadcast','success']) assert.equal((await worker.tick()).status,expected);
      const receipt=await restored.proof(first);
      assert.equal(receipt.version,2);
      assert.equal(receipt.reservePolicy,1);
      assert.equal(verifyDraw(receipt).participantCount,2);
      const replay=execFileSync(process.execPath,[fileURLToPath(new URL('../scripts/verify-draw.mjs',import.meta.url)),'-',url],
        {input:JSON.stringify(receipt),encoding:'utf8',timeout:10_000});
      assert.equal(JSON.parse(replay).verification,'onchain');
      assert.throws(()=>verifyDraw({...receipt,reservePolicy:0}),/frozen hash/);
      assert.notEqual(receipt.participants[0].lot,receipt.participants[1].lot);
      await participate(first,buyer,'cash');
      await participate(first,second,'stock');
      assert.equal((await restored.snapshot(first,second)).claimed,true);
      assert.equal((await restored.snapshot(secondEdition,buyer)).status,'Open');
      active=sponsor;
      await assert.rejects(client.simulateContract({address:secondEdition,abi:seriesPack.abi,
        account:buyer,functionName:'withdrawFreeCash'}),/Unauthorized/);
      await client.request({method:'evm_setNextBlockTimestamp',params:[Number(start+3_000n)]});
      await client.request({method:'evm_mine',params:[]});
      const balance=Number((await restored.snapshot(secondEdition,buyer)).balance);
      await participate(secondEdition,buyer,'refund');
      assert.equal(Number((await restored.snapshot(secondEdition,buyer)).balance)-balance,1.25);
      await participate(secondEdition,buyer,'recover');
      assert.equal((await restored.snapshot(secondEdition,buyer)).ledger.recoverable,0);
      const walletHistory=await restored.walletPacks(buyer);
      assert.deepEqual(walletHistory.packs.map(({id,status,paid})=>[id,status,paid]),[
        [secondEdition,'Refunded','1.25'],[first,'Sold back','1'],
      ]);
      assert.equal(walletHistory.packs[0].cashReceived,'1.25');
      assert.equal(walletHistory.packs[1].proof,true);
    } finally {
      journal.close();
      other.close();
      unlinkSync(path);
      rmdirSync(directory);
    }
    const singleArtifact=load('SinglePackFactory','SinglePackFactory');
    const singleFactory=await deploy(singleArtifact,[factory.address]);
    const single=createSinglePacks({client,factory:singleFactory.address,cash:cash.address,
      listingAssets:restored.listingAssets,allowedCoordinator:coordinator,allowedKey:keyHash,
      expectedSeries:factory.address,confirmations:0});
    await single.verifyFactory();
    const singleDraft={...listing,groups:[{count:2,amounts:{testAAPL:'0.01',testNVDA:'0.01'},bid:'0.75'}],
      openingFees:'0.1',price:'1',policy:undefined};
    active=sponsor;
    const launchSingle=await browser.send(sponsor,await single.plan('',sponsor,{
      action:'create',adapter:adapter.address,draft:singleDraft,
    }),check);
    const singleId=(await single.created(launchSingle)).id;
    await browser.send(sponsor,await single.plan(singleId,sponsor,{action:'fund',draft:singleDraft}),check);
    assert.equal((await single.snapshot(singleId,sponsor)).reserve,'1.5');
    active=buyer;
    await browser.send(buyer,await single.plan(singleId,buyer,{action:'buy'}),check);
    const pendingSingle=await single.snapshot(singleId,buyer);
    assert.equal(pendingSingle.available,1);
    assert.equal(pendingSingle.pending,1);
    active=sponsor;
    await browser.send(sponsor,await single.plan(singleId,sponsor,{action:'close'}),check);
    await assert.rejects(single.plan(singleId,buyer,{action:'buy'}),/unavailable/);
    await assert.rejects(single.plan(singleId,sponsor,{action:'recover',index:0}),/unavailable/);
    const singleJournal=openSettlementJournal(':memory:');
    try {
      const worker=createSettlementWorker({chain:{refreshCatalog:async()=>{},list:single.list,settlement:single.settlement},
        client,wallet:signer,account,journal:singleJournal,confirmations:0});
      assert.equal((await worker.tick()).status,'observing');
      await write(service,'fulfill',[adapter.address,BigInt(pendingSingle.orders[0].requestId),0n]);
      for (let step=0;step<2;step++) {
        const sent=await worker.tick();
        assert.equal(sent.status,'broadcast');
        await check(sent.hash);
        assert.equal((await worker.tick()).status,'success');
      }
    } finally {singleJournal.close();}
    const drawnSingle=await single.snapshot(singleId,buyer);
    assert.equal(drawnSingle.pending,0);
    assert.equal(drawnSingle.reserve,'0.75');
    assert.deepEqual(drawnSingle.orders[0].lot.assets.map(leg=>leg.symbol),['testAAPL','testNVDA']);
    active=buyer;
    await browser.send(buyer,await single.plan(singleId,buyer,{action:'cash',index:0}),check);
    active=sponsor;
    const readySingle=await single.snapshot(singleId,sponsor);
    assert.equal(readySingle.reserve,'0');
    for (const lot of readySingle.lots) {
      if (lot.recoverable) await browser.send(sponsor,await single.plan(singleId,sponsor,{action:'recover',index:lot.index}),check);
    }
    await browser.send(sponsor,await single.plan(singleId,sponsor,{action:'withdraw'}),check);
    assert.equal((await single.snapshot(singleId,sponsor)).cash,'0');
    t.diagnostic('The Sepolia transaction adapter and worker settled a paid single-pack order after closing sales.');

    const refundLaunch=await browser.send(sponsor,await single.plan('',sponsor,{
      action:'create',adapter:adapter.address,draft:singleDraft,
    }),check);
    const refundPool=(await single.created(refundLaunch)).id;
    await browser.send(sponsor,await single.plan(refundPool,sponsor,{action:'fund',draft:singleDraft}),check);
    active=buyer;
    await browser.send(buyer,await single.plan(refundPool,buyer,{action:'buy'}),check);
    const held=await single.snapshot(refundPool,buyer);
    assert.equal(held.refundReserve,'1');
    assert.equal(held.orders[0].canRefund,false);
    await client.request({method:'evm_setNextBlockTimestamp',params:[held.randomnessDeadline]});
    await client.request({method:'evm_mine',params:[]});
    const timedOut=await single.snapshot(refundPool,buyer);
    assert.equal(timedOut.orders[0].canRefund,true);
    const nextRefund=(await single.settlement(refundPool,BigInt(timedOut.block))).next;
    assert.equal(decodeFunctionData({abi:load('SinglePack','SinglePack').abi,data:nextRefund.data}).functionName,'expireNext');
    await browser.send(buyer,await single.plan(refundPool,buyer,{action:'refund',index:0}),check);
    const refundedSingle=await single.snapshot(refundPool,buyer);
    assert.deepEqual([refundedSingle.orders[0].outcome,refundedSingle.available,refundedSingle.refundReserve],[5,2,'0']);
    active=sponsor;

    const groupCutoff=Number((await client.getBlock()).timestamp)+1800;
    const timeoutOffer={...offer,dexOnly:true,policy:undefined};
    const timeoutLaunch=await restored.planEdition('1',sponsor,{...timeoutOffer,...adapterOptions,expectedEdition:'3',deadline:groupCutoff});
    const timeoutHash=await browser.send(sponsor,[timeoutLaunch],check);
    const timeoutGroup=(await restored.catalog.result(timeoutHash)).campaign;
    await browser.send(sponsor,await restored.planListing(timeoutGroup,sponsor,timeoutOffer),check);
    await participate(timeoutGroup,buyer,'commit');
    await participate(timeoutGroup,second,'commit');
    await participate(timeoutGroup,sponsor,'request');
    const awaiting=await restored.snapshot(timeoutGroup,buyer);
    assert.equal(awaiting.randomnessExpired,false);
    await client.request({method:'evm_setNextBlockTimestamp',params:[awaiting.randomnessDeadline]});
    await client.request({method:'evm_mine',params:[]});
    const expired=await restored.snapshot(timeoutGroup,buyer);
    assert.equal(expired.status,'Expired');
    assert.equal(expired.randomnessExpired,true);
    assert.equal((await restored.walletPacks(buyer)).packs.find(pack=>pack.id===timeoutGroup).canRefund,true);
    const cancellation=(await restored.settlement(timeoutGroup,BigInt(expired.block))).next;
    assert.equal(decodeFunctionData({abi:seriesPack.abi,data:cancellation.data}).functionName,'cancelExpired');
    await participate(timeoutGroup,buyer,'refund');
    await participate(timeoutGroup,second,'refund');
    assert.equal((await restored.snapshot(timeoutGroup,buyer)).ledger.escrow,'0');
    active=sponsor;

    const managedFactory=await deploy(load('PackSeries','PackSeries'),[cash.address,sponsor]);
    const managedSingleFactory=await deploy(singleArtifact,[managedFactory.address]);
    const managed=await deploy(load('BasePackVRF','ManagedPackVRF'),
      [coordinator,keyHash,7,3,false,managedFactory.address,managedSingleFactory.address,2]);
    await write(service,'configure',[managed.address,10_000_000n]);
    await write(managedFactory,'setManagedAdapter',[managed.address]);
    const managedOptions={...factoryOptions,addresses:'',factory:managedFactory.address,
      factoryBlock:String((await client.getBlock()).number-7n),legacyFactory:factory.address,legacyBlock:factoryBlock};
    const selfServe=await startSepolia(managedOptions);
    assert.equal(selfServe.managedAdapter.toLowerCase(),managed.address);
    const managedSingles=createSinglePacks({client,factory:managedSingleFactory.address,
      cash:cash.address,listingAssets:selfServe.listingAssets,allowedCoordinator:coordinator,allowedKey:keyHash,confirmations:0});
    await managedSingles.verifyFactory();
    assert.equal(managedSingles.managedAdapter.toLowerCase(),managed.address);
    for (const token of [stock,secondStock]) await write(token,'transfer',[second,10_000_000n]);
    const managedDraft={...timeoutOffer,price:'1',dexOnly:true};
    active=second;
    const seriesHash=await browser.send(second,[selfServe.catalog.create('First wallet listing')],check);
    const ownSeries=(await selfServe.catalog.result(seriesHash)).id;
    const deadline=Number((await client.getBlock()).timestamp)+1800;
    const editionTx=await selfServe.planEdition(ownSeries,second,{...managedDraft,deadline,reduced:true,expectedEdition:'1'});
    const editionHash=await browser.send(second,[editionTx],check);
    const edition=(await selfServe.catalog.result(editionHash)).campaign;
    const groupPlan=await selfServe.planListing(edition,second,managedDraft);
    assert(!groupPlan.some(tx=>tx.to.toLowerCase()===managed.address));
    await browser.send(second,groupPlan,check);
    assert.equal((await selfServe.snapshot(edition,buyer)).status,'Open');
    assert.equal((await selfServe.snapshot(timeoutGroup,buyer)).status,'Cancelled');
    const newSingleHash=await browser.send(second,await managedSingles.plan('',second,{
      action:'create',draft:{...singleDraft,dexOnly:true},
    }),check);
    const managedPool=(await managedSingles.created(newSingleHash)).id;
    const fundPlan=await managedSingles.plan(managedPool,second,{action:'fund',draft:{...singleDraft,dexOnly:true}});
    assert(!fundPlan.some(tx=>tx.to.toLowerCase()===managed.address));
    await browser.send(second,fundPlan,check);
    const mcpServer=httpServer(createTickerCrateMcp({chain:selfServe,single:managedSingles,origin:'https://tickercrate.xyz'}));
    await new Promise(resolve=>mcpServer.listen(0,'127.0.0.1',resolve));
    t.after(()=>{mcpServer.closeAllConnections();mcpServer.close();});
    const mcp=new Client({name:'wallet-fixture',version:'1.0.0'});
    t.after(()=>mcp.close());
    await mcp.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:'+mcpServer.address().port+'/mcp')));
    async function preparePack(name,args) {
      const result=await mcp.callTool({name,arguments:args});
      assert(!result.isError,JSON.stringify(result.content));
      assert.equal(result.structuredContent.requiresWalletConfirmation,true);
      return result.structuredContent.transactions;
    }
    const unconfirmedSingle=await preparePack('prepare_open_pack',{kind:'single',pool:managedPool,wallet:buyer,expectedPriceUsdc:'1'});
    assert.equal((await managedSingles.snapshot(managedPool,buyer)).orders.length,0);
    for (const participant of [buyer,second]) {
      active=participant;
      const commit=await preparePack('prepare_open_pack',{kind:'group',pool:edition,wallet:participant,expectedPriceUsdc:'1'});
      assert.equal((await selfServe.snapshot(edition,participant)).committed,false);
      await browser.send(participant,commit,check);
    }
    active=buyer;
    await browser.send(buyer,unconfirmedSingle,check);
    const pendingManaged=await managedSingles.snapshot(managedPool,buyer);
    active=sponsor;
    await write(service,'fulfill',[managed.address,BigInt(pendingManaged.orders[0].requestId),11n]);
    const managedJournal=openSettlementJournal(':memory:');
    try {
      const worker=createSettlementWorker({chain:{refreshCatalog:selfServe.refreshCatalog,
        async list() {
          return [...selfServe.list().filter(row=>row.adapter.toLowerCase()===managed.address),
            ...(await managedSingles.list()).filter(row=>row.adapter.toLowerCase()===managed.address)
              .map(row=>({id:'single:'+row.id}))];
        },
        settlement:(id,block)=>id.startsWith('single:')?managedSingles.settlement(id.slice(7),block):
          selfServe.settlement(id,block)},client,wallet:signer,account,journal:managedJournal,confirmations:0});
      async function settleStep() {
        const sent=await worker.tick();
        assert.equal(sent.status,'broadcast');
        await check(sent.hash);
        assert.equal((await worker.tick()).status,'success');
      }
      await settleStep();
      const awaitingManaged=await selfServe.snapshot(edition,buyer);
      assert(awaitingManaged.vrf.requestId);
      await write(service,'fulfill',[managed.address,BigInt(awaitingManaged.vrf.requestId),22n]);
      for (let i=0;i<4;i++) await settleStep();
    } finally { managedJournal.close(); }
    active=buyer;
    const singleClaim=await preparePack('prepare_claim_pack',{kind:'single',pool:managedPool,wallet:buyer,orderIndex:0});
    assert.equal((await managedSingles.snapshot(managedPool,buyer)).orders[0].outcome,1);
    await browser.send(buyer,singleClaim,check);
    assert.equal((await managedSingles.snapshot(managedPool,buyer)).orders[0].outcome,2);
    const groupClaim=await preparePack('prepare_claim_pack',{kind:'group',pool:edition,wallet:buyer});
    assert.equal((await selfServe.snapshot(edition,buyer)).claimed,false);
    await browser.send(buyer,groupClaim,check);
    assert.equal((await selfServe.snapshot(edition,buyer)).claimed,true);
    active=sponsor;
    t.diagnostic('An unrelated seller created Group and Single pools without an adapter input. The worker settled both paths.');
    t.diagnostic('The wallet separately signed unsigned MCP purchase and claim plans for both market types.');

    if (process.env.PACKS_TEST_BROWSER==='1') {
      await write(managed,'increaseRequestBudget',[4]);
      const probe=createServer();
      await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));
      const sitePort=String(probe.address().port);
      await new Promise(resolve=>probe.close(resolve));
      const origin='http://127.0.0.1:'+sitePort;
      let delayedCatalog;
      const rpcProxy=httpServer(async (req,res)=>{
        let body='';
        for await (const chunk of req) body+=chunk;
        const calls=JSON.parse(body);
        if ([calls].flat().some(call=>call.method==='eth_getLogs')) await delayedCatalog;
        const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body})
          .catch(()=>null);
        if (!response) {res.writeHead(502);res.end();return;}
        res.writeHead(response.status,{'Content-Type':'application/json'});
        res.end(await response.text());
      });
      await new Promise(resolve=>rpcProxy.listen(0,'127.0.0.1',resolve));
      const browserRpc='http://127.0.0.1:'+rpcProxy.address().port;
      const app=spawn(process.execPath,['src/server.mjs','--sepolia'],{stdio:'inherit',windowsHide:true,
        env:{...process.env,PACKS_PORT:sitePort,BASE_SEPOLIA_RPC_URL:browserRpc,PACKS_CAMPAIGNS:'',
          PACKS_SERIES_FACTORY:managedFactory.address,PACKS_SERIES_FACTORY_BLOCK:managedOptions.factoryBlock,
          PACKS_SINGLE_FACTORY:managedSingleFactory.address,PACKS_LEGACY_SERIES_FACTORY:factory.address,
          PACKS_LEGACY_SERIES_FACTORY_BLOCK:factoryBlock,PACKS_LEGACY_SINGLE_FACTORY:singleFactory.address,
          PACKS_LISTING_ASSETS:factoryOptions.assets,PACKS_CONFIRMATIONS:'0'}});
      try {
        for (let tries=0;;tries++) {
          try { if ((await fetch(origin+'/api/rounds')).ok) break; } catch { /* Server is starting. */ }
          if (tries>=70||app.exitCode!==null) throw new Error('Fixture HTTP server failed to start.');
          await new Promise(resolve=>setTimeout(resolve,100));
        }
        await write(cash,'mint',[sponsor,10_000_000n]);
        let releaseCatalog;
        delayedCatalog=new Promise(resolve=>{releaseCatalog=resolve;});
        try {
          const recent=await Promise.all(['/api/rounds','/api/round?id='+edition].map(async path=>{
            const response=await fetch(origin+path,{signal:AbortSignal.timeout(2500)});
            assert.equal(response.status,200);
            return response.json();
          }));
          assert(recent[0].rounds.some(round=>round.id===edition));
          assert.equal(recent[1].id,edition);
          assert.equal(recent[1].status,'Allocated');
        } finally {releaseCatalog();delayedCatalog=undefined;}
        const history=await fetch(origin+'/api/wallet/packs?wallet='+buyer);
        assert.equal(history.status,200);
        assert((await history.json()).packs.some(pack=>pack.id===edition&&pack.status==='Stock claimed'));
        const market=await fetch(origin+'/api/singles?view=market');
        assert.equal(market.status,200);
        const listing=await market.json();
        assert(listing.salePoolIds.includes(managedPool));
        assert(!listing.salePoolIds.includes(singleId)&&listing.pools.some(pool=>pool.id===singleId));
        const cutoff=(await client.getBlock()).timestamp+7_200n;
        const output=await new Promise((resolve,reject)=>{
          const edge=spawn('python',['tests/platform-browser.py',origin,url,sponsor,buyer,String(cutoff),'',managedPool,singleId],
            {stdio:['ignore','pipe','pipe'],windowsHide:true});
          let output='';
          edge.stdout.on('data',chunk=>{output+=chunk;});
          edge.stderr.on('data',chunk=>{output+=chunk;});
          edge.once('error',reject);
          edge.once('exit',code=>code===0?resolve(output.trim()):reject(new Error(output)));
        });
        t.diagnostic(output);
      } finally { app.kill();rpcProxy.close(); }
    }
  } finally {
    node.kill();
  }
});
