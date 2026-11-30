import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { createPublicClient, http } from 'viem';
import { readDrawReceipt, verifyDraw } from '../src/draw.mjs';

const [file,rpc]=process.argv.slice(2);
try {
  if (!file||process.argv.length>4) throw new RangeError('Usage: node scripts/verify-draw.mjs RECEIPT.json [RPC_URL]');
  const receipt=JSON.parse(file==='-'?readFileSync(0,'utf8'):await readFile(file,'utf8'));
  const summary=verifyDraw(receipt);
  if (rpc) {
    const client=createPublicClient({transport:http(rpc)});
    if (await client.getChainId()!==receipt.chainId) throw new RangeError('The RPC chain differs from the receipt.');
    const number=BigInt(receipt.block.number);
    const block=await client.getBlock({blockNumber:number});
    if (block.hash!==receipt.block.hash) throw new RangeError('The RPC does not confirm the receipt block hash.');
    const {abi}=JSON.parse(await readFile(new URL('../contracts/out/GroupPack.sol/GroupPack.json',import.meta.url),'utf8'));
    const confirmed=await readDrawReceipt({chainId:receipt.chainId,campaign:receipt.campaign,block,
      read:(functionName,args)=>client.readContract({address:receipt.campaign,abi,functionName,args,blockNumber:number}),
    });
    if (!isDeepStrictEqual(confirmed,receipt)||(await client.getBlock({blockNumber:number})).hash!==block.hash)
      throw new RangeError('The receipt differs from the confirmed onchain campaign.');
  }
  console.log(JSON.stringify({...summary,verification:rpc?'onchain':'offline-replay'}));
} catch (error) {
  console.error(error instanceof RangeError?error.message:'Could not read or verify the receipt. Check the JSON, built ABI and RPC.');
  process.exitCode=1;
}
