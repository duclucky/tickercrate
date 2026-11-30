import { encodeAbiParameters, getAddress, keccak256, parseAbi, parseAbiParameters } from 'viem';
import { verifyDraw } from './draw.mjs';

const abi=parseAbi([
  'struct Order { address buyer; uint64 buybackUntil; uint8 outcome; bool ready; uint256 requestId; uint256 seed; uint256 lot; }',
  'function orderAt(uint256) view returns (Order)',
  'function orderCount() view returns (uint256)',
  'function lotCount() view returns (uint256)',
  'function randomness() view returns (address)',
  'function fulfilledAt(uint256) view returns (uint64)',
  'function draws(uint256) view returns (address campaign, bool ready, bool published, uint256 word)',
]);
const digestTypes=parseAbiParameters('uint256 seed,address pool,uint256 requestId,uint256 orderIndex,uint256 attempt');
const same=(a,b)=>a.toLowerCase()===b.toLowerCase();

export function replaySingleDraw(pool,lotCount,orders) {
  if (lotCount<1||lotCount>100) throw new Error('Invalid Single inventory size.');
  const inventory=Array.from({length:lotCount},(_,index)=>index);
  for (const [index,order] of orders.entries()) {
    if (order.outcome===4||order.outcome===5) continue;
    if (![1,2,3].includes(order.outcome)||!inventory.length) throw new Error('Inconsistent Single allocation history.');
    const length=BigInt(inventory.length);
    const floor=(1n<<256n)%length;
    let word;
    for (let attempt=0n;attempt<32n;attempt++) {
      word=BigInt(keccak256(encodeAbiParameters(digestTypes,[order.seed,pool,order.requestId,BigInt(index),attempt])));
      if (word>=floor) break;
    }
    if (word<floor) throw new Error('The Single allocation could not be replayed.');
    const offset=Number(word%length);
    if (BigInt(inventory[offset])!==order.lot) throw new Error('Single allocation does not match the recorded lot.');
    inventory[offset]=inventory.at(-1);
    inventory.pop();
  }
}

async function checkCallback(client,adapter,pool,requestId,seed,blockNumber) {
  const read=functionName=>client.readContract({address:adapter,abi,functionName,args:[requestId],blockNumber});
  const [[campaign,ready,published,word],fulfilled]=await Promise.all([read('draws'),read('fulfilledAt')]);
  if (!same(campaign,pool)||!ready||!published||word!==seed||fulfilled===0n)
    throw new Error('The allocation could not be verified against the recorded VRF callback.');
  return {requestId:String(requestId),fulfilledAt:new Date(Number(fulfilled)*1000).toISOString()};
}

export async function verifyGroupMarket(chain,pool,wallet) {
  const proof=await chain.proof(pool);
  const reproduced=verifyDraw(proof);
  const callback=await checkCallback(chain.client,proof.randomness,pool,BigInt(proof.requestId),
    BigInt(proof.seed),BigInt(proof.block.number));
  const assignment=wallet?proof.participants.find(row=>same(row.wallet,wallet))?.lot??null:null;
  return {verified:true,block:proof.block.number,blockHash:proof.block.hash,adapter:proof.randomness,
    drawHash:proof.drawHash,...reproduced,assignment,...callback};
}

export async function verifySingleMarket(client,pool,orderIndex) {
  const block=await client.getBlock();
  const id=getAddress(pool);
  const read=(functionName,args=[])=>client.readContract({address:id,abi,functionName,args,blockNumber:block.number});
  const [count,lotCount,adapter]=await Promise.all([read('orderCount'),read('lotCount'),read('randomness')]);
  if (BigInt(orderIndex)>=count) throw new RangeError('This order does not exist in the selected Single pool.');
  const selected=await read('orderAt',[BigInt(orderIndex)]);
  if (![1,2,3].includes(selected.outcome)) throw new RangeError('This Single order has no allocated pack to verify.');
  const orders=[];
  for (let i=0;i<orderIndex;i+=20) {
    const size=Math.min(20,orderIndex-i);
    orders.push(...await Promise.all(Array.from({length:size},(_,j)=>read('orderAt',[BigInt(i+j)]))));
  }
  orders.push(selected);
  replaySingleDraw(id,Number(lotCount),orders);
  const callback=await checkCallback(client,adapter,id,selected.requestId,selected.seed,block.number);
  if ((await client.getBlock({blockNumber:block.number})).hash!==block.hash)
    throw new Error('The Base Sepolia block changed during verification. Retry.');
  return {verified:true,block:String(block.number),blockHash:block.hash,orderIndex,lotIndex:Number(selected.lot),
    buyer:selected.buyer,adapter,...callback};
}
