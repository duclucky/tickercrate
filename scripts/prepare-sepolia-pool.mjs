import { createPublicClient, encodeFunctionData, erc20Abi, getAddress, http, parseUnits, zeroAddress } from 'viem';
import { baseSepolia } from 'viem/chains';
import { sepoliaUsdc } from '../src/sepolia.mjs';
import { factoryAbi, initialPosition, positionManagerAbi, sepoliaV3 } from '../src/uniswap.mjs';

const [ownerInput,stockInput,stockUnits,cashUnits,range='0']=process.argv.slice(2);
if (!ownerInput||!stockInput||!stockUnits||!cashUnits)
  throw new Error('Usage: node scripts/prepare-sepolia-pool.mjs LP_WALLET STOCK_TOKEN STOCK_UNITS TEST_USDC_UNITS [HALF_RANGE_TICKS]');
if (!/^\d+$/.test(range)) throw new Error('Use a numeric tick range.');
const owner=getAddress(ownerInput), stock=getAddress(stockInput);
const client=createPublicClient({chain:baseSepolia,transport:http(process.env.BASE_SEPOLIA_RPC_URL||'https://sepolia.base.org')});
if (await client.getChainId()!==baseSepolia.id) throw new Error('The RPC is not Base Sepolia.');
const {number:blockNumber,timestamp}=await client.getBlock();
const read=(address,abi,functionName,args=[])=>client.readContract({address,abi,functionName,args,blockNumber});
const decimals=await read(stock,erc20Abi,'decimals');
const amountStock=parseUnits(stockUnits,decimals), amountCash=parseUnits(cashUnits,6);
const {position,sqrtPriceX96}=initialPosition({stock,cash:sepoliaUsdc,amountStock,amountCash,recipient:owner,
  deadline:timestamp+1800n,halfRangeTicks:Number(range)});
const pool=await read(sepoliaV3.factory,factoryAbi,'getPool',[position.token0,position.token1,position.fee]);
if (pool!==zeroAddress) throw new Error('The 0.30% pool already exists. Inspect its price before adding liquidity.');
const plan=(to,abi,functionName,args)=>({to,data:encodeFunctionData({abi,functionName,args}),value:'0x0'});
const transactions=[];
for (const [token,amount] of [[stock,amountStock],[sepoliaUsdc,amountCash]]) {
  const [balance,allowance]=await Promise.all([read(token,erc20Abi,'balanceOf',[owner]),
    read(token,erc20Abi,'allowance',[owner,sepoliaV3.positionManager])]);
  if (balance<amount) throw new Error('The LP wallet has insufficient balance for '+token+'.');
  if (allowance<amount) transactions.push(plan(token,erc20Abi,'approve',[sepoliaV3.positionManager,amount]));
}
const initialize=plan(sepoliaV3.positionManager,positionManagerAbi,'createAndInitializePoolIfNecessary',
  [position.token0,position.token1,position.fee,sqrtPriceX96]);
const mint=plan(sepoliaV3.positionManager,positionManagerAbi,'mint',[position]);
transactions.push(plan(sepoliaV3.positionManager,positionManagerAbi,'multicall',[[initialize.data,mint.data]]));
console.log(JSON.stringify({chainId:baseSepolia.id,block:String(blockNumber),owner,stock,usdc:sepoliaUsdc,
  deadline:String(position.deadline),tickLower:position.tickLower,tickUpper:position.tickUpper,transactions},null,2));
