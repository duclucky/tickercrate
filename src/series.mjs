import { getAddress, isAddress, parseEventLogs } from 'viem';
import { readRequestBudget } from './managed-vrf.mjs';

export function createSeriesCatalog({client,address,fromBlock,confirmations,abi,transaction,
  coordinator,keyHash,adapterAbi,sepoliaUsdc,managedAdapter}) {
  if (!/^\d+$/.test(fromBlock??'')||!Number.isSafeInteger(confirmations)||confirmations<0)
    throw new RangeError('Configure the series deployment block and confirmations.');
  const start=BigInt(fromBlock), depth=BigInt(confirmations);
  let checkpoint, indexed=new Map(), editions=new Map(), inflight;
  const index=(value)=>String(BigInt(value));
  const read=(functionName,args=[],blockNumber)=>client.readContract({address,abi,functionName,args,blockNumber});

  async function getEvents(fromBlock,toBlock) {
    try {
      return await client.getContractEvents({address,abi,fromBlock,toBlock,strict:true});
    } catch (error) {
      const range=error.walk?.(cause=>cause.code===-32614||cause.code===-32005||
        /block range|limited to a \d+ range/i.test(cause.details??''));
      if (!range||fromBlock===toBlock) throw error;
      const middle=(fromBlock+toBlock)/2n;
      return [...await getEvents(fromBlock,middle),...await getEvents(middle+1n,toBlock)];
    }
  }

  async function scan() {
    const latest=await client.getBlock({blockTag:'latest'});
    if (latest.number<depth||latest.number-depth<start) {
      checkpoint=undefined;
      indexed=new Map();
      editions=new Map();
      return editions;
    }
    const end=latest.number-depth;
    if (checkpoint?.number===end&&checkpoint.hash===(await client.getBlock({blockNumber:end})).hash) return editions;
    const preserve=checkpoint&&checkpoint.number<end&&
      (await client.getBlock({blockNumber:checkpoint.number})).hash===checkpoint.hash;
    const series=preserve?new Map(indexed):new Map();
    const rounds=preserve?new Map(editions):new Map();
    const cash=await read('cash',[],end);
    if (cash.toLowerCase()!==sepoliaUsdc.toLowerCase()) throw new Error('Factory cash token mismatch.');
    const pin=await client.getBlock({blockNumber:end});
    for (let first=preserve?checkpoint.number+1n:start;first<=end;first+=20_000n) {
      const toBlock=first+19_999n<end?first+19_999n:end;
      const logs=await getEvents(first,toBlock);
      logs.sort((a,b)=>a.blockNumber===b.blockNumber?a.logIndex-b.logIndex:a.blockNumber<b.blockNumber?-1:1);
      for (const {eventName,args} of logs) {
        if (eventName==='SeriesCreated') {
          const id=index(args.seriesId);
          series.set(id,{id,owner:args.owner,title:args.title});
        } else if (eventName==='EditionCreated') {
          const id=index(args.seriesId);
          const parent=series.get(id);
          if (!parent) throw new Error('Edition is missing its series creation event.');
          const edition=index(args.edition);
          rounds.set(args.campaign.toLowerCase(),{address:args.campaign,series:id,edition,
            title:parent.title+' · '+edition});
        }
      }
    }
    if ((await client.getBlock({blockNumber:end})).hash!==pin.hash) throw new Error('Factory catalog changed during indexing.');
    indexed=series;
    editions=rounds;
    checkpoint=pin;
    return editions;
  }

  async function sync() {
    inflight??=scan().finally(()=>{inflight=null;});
    return inflight;
  }

  function create(title) {
    if (typeof title!=='string'||!title.trim()||new TextEncoder().encode(title.trim()).length>64)
      throw new RangeError('Enter a series title between 1 and 64 bytes.');
    return transaction(address,abi,'createSeries',[title.trim()]);
  }

  async function edition(id,owner,{adapter,priceRaw,threshold,deadline,reduced,expectedEdition}) {
    adapter=managedAdapter??adapter;
    if (!isAddress(adapter??'')||!/^\d+$/.test(expectedEdition??'')||!Number.isSafeInteger(deadline)||
        typeof reduced!=='boolean') throw new RangeError('Provide the adapter, next edition and closing time.');
    const [sponsor,count]=await read('series',[BigInt(id)]);
    if (sponsor.toLowerCase()!==owner.toLowerCase()) throw new RangeError('Connect the series owner wallet.');
    const next=count+1n;
    if (next!==BigInt(expectedEdition)) throw new RangeError('The edition number changed. Refresh the series.');
    const block=await client.getBlock({blockTag:'latest'});
    if (BigInt(deadline)<=block.timestamp) throw new RangeError('Choose a future closing time.');
    const [[operator,service,lane],approved]=await Promise.all([
      Promise.all(['operator','coordinator','keyHash'].map(functionName=>
        client.readContract({address:getAddress(adapter),abi:adapterAbi,functionName,blockNumber:block.number}))),
      read('adapters',[getAddress(adapter)],block.number),
    ]);
    if (!approved||(!managedAdapter&&operator.toLowerCase()!==owner.toLowerCase())||
        service.toLowerCase()!==coordinator.toLowerCase()||lane!==keyHash)
      throw new RangeError('Use the series owner’s approved Base Sepolia VRF adapter.');
    if (managedAdapter&&await readRequestBudget(client,managedAdapter,block.number)===0)
      throw new RangeError('The shared VRF request budget is exhausted.');
    return transaction(address,abi,'createEdition',[BigInt(id),next,getAddress(adapter),priceRaw,threshold,BigInt(deadline),reduced]);
  }

  async function result(hash) {
    if (!/^0x[\da-f]{64}$/i.test(hash??'')) throw new RangeError('Invalid transaction hash.');
    const receipt=await client.getTransactionReceipt({hash});
    const logs=parseEventLogs({abi,logs:receipt.logs.filter(log=>log.address.toLowerCase()===address.toLowerCase())});
    if (receipt.status!=='success'||logs.length!==1) throw new RangeError('Expected one series creation event.');
    await sync();
    const [{args,eventName}]=logs;
    if (!['SeriesCreated','EditionCreated'].includes(eventName)) throw new RangeError('No series creation event was found.');
    const id=index(args.seriesId);
    if (eventName==='SeriesCreated') return indexed.has(id)?{id}:null;
    if (eventName==='EditionCreated') return editions.has(args.campaign.toLowerCase())?
      {id,campaign:args.campaign.toLowerCase()}:null;
    throw new RangeError('No series creation event was found.');
  }

  return {address,sync,create,edition,result,confirmations,
    list:()=>[...indexed.values()],
    get(id) {
      const item=indexed.get(id);
      if (!item) throw new RangeError('Select an existing series.');
      return {...item,editions:[...editions.values()].filter(edition=>edition.series===id)};
    },
  };
}
