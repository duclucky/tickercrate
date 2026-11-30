import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTickerCrateMcp } from '../src/mcp.mjs';
import { replaySingleDraw } from '../src/mcp-draw.mjs';
import { encodeFunctionData, erc20Abi, parseAbi } from 'viem';
import { sepoliaUsdc } from '../src/sepolia.mjs';

const toolNames=['find_pools','get_wallet_packs','prepare_claim_pack','prepare_open_pack','preview_listing','verify_draw'];
const pool='0x0000000000000000000000000000000000000001';
const wallet='0x0000000000000000000000000000000000000010';

test('standard MCP discovery and calls return actionable Group and Single states and previews',async t=>{
  const asset={symbol:'testAAPL',decimals:8};
  const inventory=[{assets:[{symbol:'testAAPL',quantity:'0.001'}]}];
  let refunded=false;
  const chain={sellerFeeBps:200,listingAssets:[asset],refreshCatalog:async()=>{},list:()=>[{id:pool,title:'Group Test'}],
    snapshot:async()=>({state:refunded?6:1,status:refunded?'Cancelled':'Open',committed:true,claimed:refunded,count:2,threshold:3,price:'0.014',
      deadline:1800000000,block:100,purchaseEligible:true,inventory,vrf:{added:true,funded:true,requestId:null}}),
    walletPacks:async()=>({packs:[{id:pool,title:'Group Test',paid:'0.014',assets:[]}],nextOffset:null})};
  const single={sellerFeeBps:200,list:async()=>[{id:pool}],snapshot:async()=>({state:1,block:101,price:'0.02',
    available:1,safe:true,pending:2,head:1,lots:inventory,orders:[{index:1,outcome:0,requestId:'7',canRefund:true}]})};
  const dex={verifyListing:async()=>[{symbol:'testAAPL',expected:'0.025'}]};
  const handle=createTickerCrateMcp({chain,single,dex,dexOnly:true,origin:'https://tickercrate.xyz'});
  const server=createServer(handle);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const endpoint=new URL('http://127.0.0.1:'+server.address().port+'/mcp');
  const mcp=new Client({name:'tickercrate-test',version:'1.0.0'});
  t.after(()=>mcp.close());
  await mcp.connect(new StreamableHTTPClientTransport(endpoint));
  const tools=(await mcp.listTools()).tools;
  assert.deepEqual(tools.map(tool=>tool.name).sort(),toolNames);
  assert(tools.every(tool=>tool.annotations.readOnlyHint));

  const call=async(name,args)=>{
    const result=await mcp.callTool({name,arguments:args});
    assert(!result.isError,JSON.stringify(result.content));
    return result.structuredContent;
  };
  const matches=await call('find_pools',{symbol:'testAAPL',maxPriceUsdc:'0.025'});
  assert.equal(matches.pools.length,2);
  assert.equal(matches.pools[0].available,1);

  const positions=await call('get_wallet_packs',{wallet});
  assert.equal(positions.positions[0].stage,'awaiting_threshold');
  assert.equal(positions.positions[0].commitsNeeded,1);
  assert.equal(positions.positions[1].stage,'refund_available');
  assert.equal(positions.positions[1].nextAction,'claim_refund');
  assert.match(positions.positions[1].url,/\/single\?pool=/);
  refunded=true;
  const exact=await call('get_wallet_packs',{wallet,kind:'group',pool});
  assert.equal(exact.positions[0].stage,'refunded');
  assert.equal(exact.positions[0].cashReceivedUsdc,'0.014');
  const forecast=await call('preview_listing',{kind:'single',baskets:[{count:1,assets:{testAAPL:'0.001'}}],
    unitCosts:{testAAPL:'20'},priceUsdc:'0.03'});
  assert.equal(forecast.feeBps,200);
  assert.equal(forecast.routes[0].expected,'0.025');
  const error=await mcp.callTool({name:'get_wallet_packs',arguments:{wallet:'not-an-address'}});
  assert.equal(error.isError,true);
});

test('Single reconstruction skips refunded orders and rejects a changed lot assignment',()=>{
  const orders=[{outcome:5},{outcome:2,seed:0n,requestId:42n,lot:0n}];
  assert.doesNotThrow(()=>replaySingleDraw(pool,1,orders));
  assert.throws(()=>replaySingleDraw(pool,1,[orders[0],{...orders[1],lot:1n}]),/does not match/);
});

test('MCP prepares only exact purchase and claim calls for the reviewed wallet and pool',async t=>{
  const termsHash='0x'+'ab'.repeat(32);
  const abi=parseAbi(['function commitWithTerms(bytes32)','function buy()','function claim(uint256,bool)']);
  const tx=(functionName,args=[])=>({to:pool,data:encodeFunctionData({abi,functionName,args})});
  const approve={to:sepoliaUsdc,data:encodeFunctionData({abi:erc20Abi,functionName:'approve',args:[pool,14_000n]})};
  let wrongApproval=false;
  const chain={snapshot:async()=>({status:'Open',balance:'0.03',block:123,price:'0.014',count:1,threshold:2,
    deadline:1800000000,commitTerms:{termsHash}}),plan:async()=>[
    wrongApproval?{...approve,data:encodeFunctionData({abi:erc20Abi,functionName:'approve',args:[pool,99_000n]})}:approve,
    tx('commitWithTerms',[termsHash])]};
  const single={snapshot:async(_,account)=>({state:1,price:'0.02',block:124,available:1,orders:account===wallet?[
    {index:4,outcome:1,lot:{index:0,assets:[{token:pool,symbol:'testAAPL',quantity:'0.001'}]}}]:[]}),
    plan:async(_,account,{action})=>[action==='buy'?tx('buy'):tx('claim',[4n,false])]};
  const server=createServer(createTickerCrateMcp({chain,single,origin:'https://tickercrate.xyz'}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const client=new Client({name:'tickercrate-pack-test',version:'1.0.0'});
  t.after(()=>client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:'+server.address().port+'/mcp')));
  const call=(name,args)=>client.callTool({name,arguments:args});
  const group={kind:'group',wallet,pool,expectedPriceUsdc:'0.014'};
  const opened=await call('prepare_open_pack',group);
  assert(!opened.isError,JSON.stringify(opened.content));
  const open=opened.structuredContent;
  assert.equal(open.chainId,84532);
  assert.equal(open.wallet,wallet);
  assert.equal(open.priceUsdc,'0.014');
  assert.equal(open.group.termsHash,termsHash);
  assert.deepEqual(open.transactions.map(t=>t.method),['approve','commitWithTerms']);
  assert(open.transactions.every(t=>t.from===wallet&&t.value==='0x0'));
  assert.equal(open.requiresWalletConfirmation,true);
  assert.match(open.reviewUrl,/\?round=0x/);
  const changed=await call('prepare_open_pack',{...group,expectedPriceUsdc:'0.013'});
  assert.equal(changed.isError,true);
  assert.match(changed.structuredContent.message,/price/i);
  const changedTerms=await call('prepare_open_pack',{...group,expectedTermsHash:'0x'+'ff'.repeat(32)});
  assert.equal(changedTerms.isError,true);
  const singleOpen=await call('prepare_open_pack',{kind:'single',wallet,pool,expectedPriceUsdc:'0.02'});
  assert.deepEqual(singleOpen.structuredContent.transactions.map(t=>t.method),['buy']);
  const claimed=await call('prepare_claim_pack',{kind:'single',wallet,pool,orderIndex:4});
  assert(!claimed.isError,JSON.stringify(claimed.content));
  assert.equal(claimed.structuredContent.paymentUsdc,'0');
  assert.equal(claimed.structuredContent.orderIndex,4);
  assert.equal(claimed.structuredContent.assets[0].symbol,'testAAPL');
  assert.equal(claimed.structuredContent.transactions[0].method,'claim');
  const wrongWallet=await call('prepare_claim_pack',{kind:'single',pool,orderIndex:4,wallet:pool});
  assert.equal(wrongWallet.isError,true);
  wrongApproval=true;
  assert.equal((await call('prepare_open_pack',group)).isError,true);
});
