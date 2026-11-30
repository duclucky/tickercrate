import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseUnits } from 'viem';
import { verifyDraw } from '../src/draw.mjs';

test('market-exit listings use funded Uniswap v3 pools, and claimed group and single assets swap to real local USDC',
  {timeout:75_000},async t=>{
    const probe=createServer();
    await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));
    const {port}=probe.address();
    await new Promise(resolve=>probe.close(resolve));
    const server=spawn(process.execPath,['src/server.mjs'],{
      env:{...process.env,PACKS_PORT:String(port),PACKS_DEX_ONLY:'1'},stdio:['ignore','ignore','pipe'],windowsHide:true,
    });
    let startupError='';
    server.stderr.on('data',chunk=>{startupError=(startupError+chunk).slice(-4000);});
    t.after(()=>{
      if (server.exitCode!==null) return;
      if (process.platform==='win32') execFileSync('taskkill',['/pid',String(server.pid),'/T','/F'],{stdio:'ignore'});
      else server.kill();
    });
    async function request(path,body,status=200) {
      const response=await fetch('http://127.0.0.1:'+port+path,body===undefined?{}:{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
      });
      const result=await response.json();
      assert.equal(response.status,status,JSON.stringify(result));
      return result;
    }
    for (let i=0;;i++) {
      if (i>=200||server.exitCode!==null) throw new Error('The local swap rehearsal did not start. '+startupError);
      try {assert.equal((await request('/api/rounds')).dexOnly,true);break;}
      catch(error) {if (error.name==='AssertionError') throw error;await delay(200);}
    }
    const {listingAssets,sellerFeeBps}=await request('/api/rounds');
    assert.equal(listingAssets.length,8);
    assert.equal(sellerFeeBps,200);
    const singleMeta=await request('/api/singles');
    assert.deepEqual(singleMeta.assets,listingAssets);
    assert.equal(singleMeta.sellerFeeBps,200);
    const sampler=await request('/api/round?id=sampler');
    const samplerTokens=new Set(sampler.inventory.flatMap(lot=>lot.assets.map(({symbol})=>symbol)));
    assert.deepEqual(samplerTokens,new Set(listingAssets.map(({symbol})=>symbol)));
    const catalogDraft={groups:sampler.inventory.map(lot=>({count:1,
      amounts:Object.fromEntries(lot.assets.map(({symbol,quantity})=>[symbol,quantity]))})),
      terms:Object.fromEntries(listingAssets.map(({symbol,sampleCost})=>[symbol,{cost:sampleCost}])),fees:'0',bidPercent:'90'};
    const catalogRoutes=(await request('/api/dex/check',{draft:catalogDraft})).routes;
    assert.equal(new Set(catalogRoutes.map(({pool})=>pool)).size,8);
    assert.ok(catalogRoutes.every(({expected})=>Number(expected)>0));
    const draft={threshold:2,price:'50',groups:[{count:2,amounts:{METAc:'0.05',PLTRc:'0.2'}}],
      terms:{METAc:{cost:'140'},PLTRc:{cost:'45'}},fees:'0',bidPercent:'90'};
    const {routes}=await request('/api/dex/check',{draft});
    assert.deepEqual(routes.map(item=>item.symbol),['METAc','PLTRc']);
    assert.notEqual(routes[0].pool,routes[1].pool);
    const shallow={...draft,groups:[{count:2,amounts:{METAc:'0.05',PLTRc:'1000'}}]};
    const failed=await request('/api/create',shallow,400);
    assert.match(failed.error,/No Uniswap v3 route to USDC for PLTRc/);
    assert.equal((await request('/api/rounds')).rounds.length,3);
    const {id}=await request('/api/create',draft,201);
    const group=(buyer,action,status)=>request('/api/action?id='+id+'&buyer='+buyer,{action},status);
    const groupPrice=buyer=>request('/api/round?id='+id+'&buyer='+buyer);
    assert.equal((await groupPrice(1)).ledger.escrow,'0');
    await group(1,'commit');
    await group(2,'commit');
    const ready=await group(1,'settle');
    assert.equal(ready.activeBid,false);
    assert.deepEqual([ready.ledger.escrow,ready.ledger.platformFee,ready.ledger.free],['100','2','98']);
    const proof=await request('/api/round/proof?id='+id);
    assert.equal(proof.minimumBuybackRaw,'0');
    assert.equal(verifyDraw(proof).participantCount,2);
    const asset=ready.assignment.assets[0];
    const swap=(pool,buyer,asset,body)=>request('/api/dex/swap?id='+pool+'&buyer='+buyer,{token:asset.token,...body});
    await request('/api/dex/swap?id='+id+'&buyer=1',{token:asset.token,action:'quote'},400);
    await group(1,'cash',409);
    const before=await group(1,'stock');
    assert.equal(before.assignment.assets[0].walletStock,asset.quantity);
    const firstPrice=await swap(id,1,asset,{action:'quote'});
    const swapped=await swap(id,1,asset,{action:'prepare',minimumRaw:firstPrice.minimumRaw});
    assert.match(swapped.transaction,/^0x[\da-f]{64}$/i);
    const after=await groupPrice(1);
    assert.equal(after.assignment.assets[0].walletStock,'0');
    assert.equal(after.assignment.assets[1].walletStock,ready.assignment.assets[1].quantity);
    assert.ok(parseUnits(after.balance,6)-parseUnits(before.balance,6)>=BigInt(firstPrice.minimumRaw));
    await request('/api/dex/swap?id='+id+'&buyer=1',{token:asset.token,action:'quote'},400);

    const single=(pool,buyer,body,status)=>request('/api/single/action?id='+pool+'&buyer='+buyer,body,status);
    await single('',0,{action:'create',draft:shallow},400);
    const pool=(await single('',0,{action:'create',draft})).id;
    await single(pool,0,{action:'fund',draft});
    const order=()=>request('/api/single?id='+pool+'&buyer=2');
    assert.equal((await order()).reserve,'0');
    await single(pool,2,{action:'buy'});
    assert.equal((await order()).pendingPlatformFee,'1');
    await single(pool,2,{action:'simulate'});
    const completed=await order();
    assert.deepEqual([completed.cash,completed.platformFee,completed.pendingPlatformFee,completed.free],['50','1','0','49']);
    const awarded=completed.orders[0];
    assert.equal(awarded.active,false);
    await single(pool,2,{action:'stock',index:awarded.index});
    const second=awarded.lot.assets[1];
    const singleBefore=await groupPrice(2);
    const secondPrice=await swap(pool,2,second,{orderIndex:awarded.index,action:'quote'});
    await swap(pool,2,second,{orderIndex:awarded.index,action:'prepare',minimumRaw:secondPrice.minimumRaw});
    const singleAfter=await groupPrice(2);
    assert.ok(parseUnits(singleAfter.balance,6)-parseUnits(singleBefore.balance,6)>=BigInt(secondPrice.minimumRaw));
  });
