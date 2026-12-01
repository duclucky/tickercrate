import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { evaluateRound } from './economics.mjs';
import { startLocalChain } from './local-chain.mjs';
import { configuredNotices } from './notices.mjs';
import { startSepoliaSingle } from './single-packs.mjs';
import { startSepolia, sepoliaUsdc, coordinator, keyHash } from './sepolia.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getAddress, isAddress } from 'viem';
import { createV3Exit, dexCapabilityAbi, sepoliaV3 } from './uniswap.mjs';
import { createTickerCrateMcp } from './mcp.mjs';

const files=new Map([
  ['/single', ['web/single.html','text/html']], ['/single.js',['web/single.js','text/javascript']],
  ['/', ['web/index.html','text/html']], ['/app.js',['web/app.js','text/javascript']],
  ['/pack-opening.js',['web/pack-opening.js','text/javascript']],
  ['/push-worker.js',['web/push-worker.js','text/javascript']],
  ['/wallet.js',['web/wallet.js','text/javascript']], ['/style.css',['web/style.css','text/css']],
  ['/market-freshness.js',['web/market-freshness.js','text/javascript']],
  ['/dex-exit.js',['web/dex-exit.js','text/javascript']],
  ['/listing-editor.js',['web/listing-editor.js','text/javascript']], ['/listing.mjs',['src/listing.mjs','text/javascript']],
  ['/economics.mjs',['src/economics.mjs','text/javascript']],
  ['/market-pack-studio.webp',['web/market-pack-studio.webp','image/webp']],
  ['/exchange-hero.webp',['web/exchange-hero.webp','image/webp']],
  ['/lot-apple.webp',['web/lot-apple.webp','image/webp']],
  ['/lot-compute.webp',['web/lot-compute.webp','image/webp']],
  ['/lot-basket.webp',['web/lot-basket.webp','image/webp']],
  ['/cabinet-aapl.svg',['web/cabinet-aapl.svg','image/svg+xml']],
  ['/cabinet-nvda.svg',['web/cabinet-nvda.svg','image/svg+xml']],
  ['/cabinet-aapl-chart.svg',['web/cabinet-aapl-chart.svg','image/svg+xml']],
  ['/cabinet-nvda-chart.svg',['web/cabinet-nvda-chart.svg','image/svg+xml']],
  ['/cabinet-coil-back.svg',['web/cabinet-coil-back.svg','image/svg+xml']],
  ['/cabinet-coil-front.svg',['web/cabinet-coil-front.svg','image/svg+xml']],
  ['/archivo-latin.woff2',['web/archivo-latin.woff2','font/woff2']],
  ['/ibm-plex-mono-regular-latin.woff2',['web/ibm-plex-mono-regular-latin.woff2','font/woff2']],
  ['/ibm-plex-mono-bold-latin.woff2',['web/ibm-plex-mono-bold-latin.woff2','font/woff2']],
]);
const testnet=process.argv.includes('--sepolia');
const host=(testnet&&process.env.PACKS_HOST)||'127.0.0.1';
const port=Number(process.env.PACKS_PORT||(testnet&&process.env.PORT)||4390);
const allowedOrigins=new Map([['127.0.0.1:'+port,'http://127.0.0.1:'+port],['localhost:'+port,'http://localhost:'+port]]);
const loopbackHost=/^127(?:\.\d{1,3}){3}$/.test(host)||host==='localhost';
const publicOrigin=testnet&&process.env.PACKS_PUBLIC_ORIGIN?new URL(process.env.PACKS_PUBLIC_ORIGIN):null;
if (publicOrigin&&(publicOrigin.protocol!=='https:'||publicOrigin.href!==publicOrigin.origin+'/'))
  throw new Error('PACKS_PUBLIC_ORIGIN must be an HTTPS origin without a path.');
if (!loopbackHost&&!publicOrigin) throw new Error('Set PACKS_PUBLIC_ORIGIN before binding a Base Sepolia preview outside loopback.');
if (loopbackHost) allowedOrigins.set(host+':'+port,'http://'+host+':'+port);
if (publicOrigin) allowedOrigins.set(publicOrigin.host,publicOrigin.origin);
const json=(res,status,data)=>{
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(data));
};
async function input(req,limit=4096) {
  if (req.headers['content-type']!=='application/json') throw new RangeError('JSON is required.');
  let body='';
  for await (const chunk of req) {
    body+=chunk;
    if (body.length>limit) throw new RangeError('Request is too large.');
  }
  try { return JSON.parse(body) || {}; }
  catch { throw new RangeError('Invalid JSON.'); }
}

async function actionInput(req) {
  const body=await input(req);
  if (body.action==='commit'&&Object.keys(body).some(key=>key!=='action'&&key!=='termsHash')) {
    throw new RangeError('The pack uses the listed terms. Send the commit action and, optionally, its terms hash.');
  }
  return body;
}

const dexOnly=process.env.PACKS_DEX_ONLY==='1';
if (testnet) execFileSync('forge',['build','--root',fileURLToPath(new URL('../contracts/',import.meta.url))],{stdio:'pipe'});
console.log(testnet?'Checking Base Sepolia…':'Seeding two local campaigns with test assets…');
const chain=testnet?await startSepolia():await startLocalChain({dexOnly});
const single=testnet?await startSepoliaSingle({client:chain.client,listingAssets:chain.listingAssets,cash:sepoliaUsdc,coordinator,keyHash}):chain.single;
const defaultAdapter=testnet?(chain.managedAdapter??(process.env.PACKS_DEFAULT_ADAPTER?
  getAddress(process.env.PACKS_DEFAULT_ADAPTER):null)):null;
const notices=testnet?configuredNotices({origin:publicOrigin?.origin??'http://127.0.0.1:'+port}):null;
const dex=testnet?createV3Exit({client:chain.client,cash:sepoliaUsdc,contracts:sepoliaV3}):chain.dex;
const dexAssets=testnet?chain.listingAssets:chain.singleAssets;
const mcp=testnet?createTickerCrateMcp({chain,single,dex,dexOnly,
  origin:publicOrigin?.origin??'http://127.0.0.1:'+port}):null;
const roundRoutes=new Set(['/api/round','/api/round/proof','/api/dex/swap','/api/listing/prepare','/api/prepare']);

let browseIndexReady=false, browseIndexRefresh, nextBrowseScan=0;
function browseCatalog() {
  if (!chain.refreshCatalog) return;
  if (!browseIndexRefresh&&(!browseIndexReady||Date.now()>=nextBrowseScan)) {
    nextBrowseScan=Date.now()+8_000;
    browseIndexRefresh=chain.refreshCatalog().then(()=>{browseIndexReady=true;})
      .finally(()=>{browseIndexRefresh=undefined;});
    if (browseIndexReady) browseIndexRefresh.catch(error=>console.warn('Browse catalog refresh:',error.name));
  }
  if (!browseIndexReady) return browseIndexRefresh;
}

async function checkedDraft(body,kind='group',contract) {
  const draft={...body,dexOnly};
  if (!dexOnly) return draft;
  if (testnet) {
    if (!isAddress(contract??'')) throw new RangeError('Select a market-exit deployment first.');
    try {
      const supported=await chain.client.readContract({address:getAddress(contract),abi:dexCapabilityAbi,functionName:'SUPPORTS_DEX_ONLY'});
      if (!supported) throw new RangeError('Unsupported listing contract.');
    } catch(error) {
      const unsupported=error instanceof RangeError||error.walk?.(cause=>['ContractFunctionZeroDataError','ContractFunctionRevertedError'].includes(cause.name));
      if (!unsupported) throw error;
      throw new RangeError('This deployment requires sponsor buybacks. Select a market-exit deployment.');
    }
  }
  await dex.verifyListing(draft,dexAssets,kind);
  return draft;
}

async function packExit(id,buyer,body) {
  if (!dex||!isAddress(body.token??'')||!['quote','prepare'].includes(body.action))
    throw new RangeError('Select a claimed token to quote.');
  if (body.action==='prepare'&&typeof body.minimumRaw!=='string') throw new RangeError('Review the swap quote before confirming.');
  const token=getAddress(body.token);
  if (!dexAssets.some(asset=>getAddress(asset.address)===token)) throw new RangeError('This token is outside the swap catalog.');
  const minimum=body.action==='prepare'?body.minimumRaw:undefined;
  let account, assets;
  if (body.orderIndex===undefined) {
    const round=await chain.snapshot(id,buyer);
    if ((!testnet||round.hasWallet)&&round.claimed&&round.assignment?.released&&!round.assignment.returned) assets=round.assignment.assets;
    account=round.address;
  } else if (single&&Number.isSafeInteger(body.orderIndex)&&body.orderIndex>=0&&(!testnet||isAddress(buyer??''))) {
    account=testnet?getAddress(buyer):chain.singleActor(buyer);
    const pool=await single.snapshot(id,account);
    const order=pool.orders.find(order=>order.index===body.orderIndex);
    if (order?.outcome===2) assets=order.lot.assets;
  }
  const asset=assets?.find(asset=>getAddress(asset.token)===token);
  if (!asset) throw new RangeError('Claim this stock in the selected wallet before swapping.');
  const result=await dex.forWallet(account,{token,symbol:asset.symbol,amount:BigInt(asset.amountRaw)},minimum);
  if (minimum!==undefined&&!testnet) return chain.swap(account,result.transactions);
  return result;
}

const server=createServer(async (req,res)=>{
  res.setHeader('Content-Security-Policy',"default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  res.setHeader('X-Content-Type-Options','nosniff');
  try {
    const origin=allowedOrigins.get(req.headers.host);
    if (!origin || (req.headers.origin && req.headers.origin!==origin)) {
      json(res,403,{error:'Open TickerCrate at its configured address.'});
      return;
    }
    const url=new URL(req.url,'http://localhost');
    const route=url.pathname;
    if (route==='/mcp'&&mcp) {
      res.setHeader('Cache-Control','no-store');
      return await mcp(req,res);
    }
    const requestedId=url.searchParams.get('id');
    if (route==='/api/rounds'||route==='/api/series') await browseCatalog();
    if (testnet&&!requestedId&&roundRoutes.has(route)&&!chain.list().length) await browseCatalog();
    const id=requestedId||(testnet?chain.list()[0]?.id:'opening')||'';
    const buyer=testnet?url.searchParams.get('wallet'):Number(url.searchParams.get('buyer')||50);
    if (req.method==='GET') {
      if (route==='/api/singles') {
        const catalog=single&&url.searchParams.get('view')==='market'
          ?await single.market():{pools:single?await single.list():[]};
        return json(res,200,{enabled:!!single,...catalog,assets:testnet?chain.listingAssets:chain.singleAssets,
          mode:testnet?'sepolia':'local',dex:!!dex,dexOnly,sellerFeeBps:single?.sellerFeeBps??0,
          defaultAdapter,managedAdapter:single?.managedAdapter??null});
      }
      if (single&&route==='/api/single') return json(res,200,await single.snapshot(id,testnet?buyer:chain.singleActor(buyer)));
      if (single&&route==='/api/single/purchase') return json(res,200,
        await single.purchase(id,testnet?buyer:chain.singleActor(buyer),url.searchParams.get('hash')));
      if (single&&route==='/api/single/transaction') return json(res,200,await single.created(url.searchParams.get('hash')));
      if (route==='/api/wallet/packs'&&testnet) {
        await chain.refreshCatalog();
        return json(res,200,await chain.walletPacks(buyer,{offset:Number(url.searchParams.get('offset')??0)}));
      }
      if (route==='/api/notices') return json(res,200,{publicKey:notices?.publicKey??null});
      if (route==='/api/series/transaction'&&chain.catalog) {
        const result=await chain.catalog.result(url.searchParams.get('hash'));
        if (result?.campaign&&!chain.list().some(round=>round.id===result.campaign)) await chain.refreshCatalog();
        return json(res,200,{result});
      }
      if (route==='/api/series') return json(res,200,{enabled:Boolean(chain.catalog),factory:chain.catalog?.address,
        series:chain.catalog?.list()??[],defaultAdapter,managedAdapter:chain.managedAdapter??null});
      const seriesMatch=route.match(/^\/api\/series\/(\d+)(?:\/editions)?$/);
      if (seriesMatch&&chain.catalog) {
        await chain.refreshCatalog();
        return json(res,200,await chain.describeSeries(seriesMatch[1]));
      }
      if (route==='/api/rounds') return json(res,200,{rounds:chain.list(),walletCount:chain.walletCount,
        listingAssets:chain.listingAssets,mode:testnet?'sepolia':'local',dex:!!dex,dexOnly,sellerFeeBps:chain.sellerFeeBps,
        seriesEnabled:!!chain.catalog,singleEnabled:!!single});
      if (route==='/api/round') return json(res,200,await chain.snapshot(id,buyer,{preferIndexed:true}));
      if (route==='/api/round/proof') return json(res,200,await chain.proof(id));
      if (route==='/api/receipt'&&testnet) return json(res,200,{status:await chain.receive(url.searchParams.get('hash'))});
      if (files.has(route)) {
        const [file,type]=files.get(route);
        const body=await readFile(new URL('../'+file,import.meta.url));
        res.writeHead(200,{'Content-Type':type.startsWith('text/')?type+'; charset=utf-8':type,'Cache-Control':'no-cache'});
        return res.end(body);
      }
    }
    if (req.method==='POST') {
      if (route==='/api/dex/check'&&dex&&dexOnly) {
        const {draft,kind}=await input(req,32768);
        return json(res,200,{routes:await dex.verifyListing({...draft,dexOnly},dexAssets,kind==='single'?'single':'group')});
      }
      if (route==='/api/dex/swap') return json(res,200,await packExit(id,buyer,await input(req)));
      if (single&&route==='/api/single/action') {
        const body=await input(req,32768);
        if (['create','fund'].includes(body.action)) body.draft=await checkedDraft(body.draft,'single',
          body.action==='create'?process.env.PACKS_SINGLE_FACTORY:id);
        return json(res,200,testnet?{transactions:await single.plan(id,buyer,body)}:await chain.singleAction(id,buyer,body));
      }
      if (testnet) {
        if (notices&&route==='/api/notices/challenge') {
          const body=await input(req);
          await chain.refreshCatalog();
          if (!chain.list().some(round=>round.id===String(body.campaign).toLowerCase()))
            throw new RangeError('Select a confirmed campaign.');
          return json(res,200,notices.challenge(body));
        }
        if (notices&&route==='/api/notices/apply') return json(res,200,await notices.apply(await input(req)));
        if (chain.catalog&&route==='/api/series/prepare') {
          if (!/^0x[\da-f]{40}$/i.test(buyer??'')) throw new RangeError('Connect the organizer wallet.');
          return json(res,200,{transactions:[chain.catalog.create((await input(req)).title)]});
        }
        const launch=route.match(/^\/api\/series\/(\d+)\/prepare$/);
        if (chain.catalog&&launch) return json(res,200,{transactions:[await chain.planEdition(launch[1],buyer,
          await checkedDraft(await input(req,32768),'group',chain.catalog.address))]});
        if (route==='/api/listing/prepare') return json(res,200,{transactions:await chain.planListing(id,buyer,
          await checkedDraft(await input(req,32768),'group',id))});
        if (route==='/api/prepare') {
          const {action,termsHash}=await actionInput(req);
          return json(res,200,{transactions:await chain.plan(id,buyer,action,termsHash)});
        }
        return json(res,404,{error:'This endpoint is only available for the local rehearsal.'});
      }
      if (route==='/api/estimate') return json(res,200,evaluateRound(await input(req)));
      if (route==='/api/create') return json(res,201,await chain.create(await checkedDraft(await input(req,32768))));
      if (route==='/api/action') {
        const {action,termsHash}=await actionInput(req);
        return json(res,200,await chain.action(id,buyer,action,termsHash));
      }
    }
    return json(res,404,{error:'This page or endpoint was not found.'});
  } catch(error) {
    if (error instanceof RangeError) return json(res,400,{error:error.message});
    console.error('Campaign request error:',error.name);
    return json(res,409,{error:error.shortMessage||'The transaction could not finish. Refresh the confirmed state and retry.'});
  }
});
server.on('error',error=>{chain.close();notices?.close();console.error(error.message);process.exitCode=1;});
Promise.resolve(browseCatalog()).catch(error=>console.warn('Initial browse catalog:',error.name));
server.listen(port,host,()=>console.log('TickerCrate listening on '+host+':'+port));
for (const signal of ['SIGINT','SIGTERM']) {
  process.once(signal,()=>{chain.close();notices?.close();server.close();});
}
