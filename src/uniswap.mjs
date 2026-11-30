import { encodeFunctionData, erc20Abi, formatUnits, getAddress, parseAbi, zeroAddress } from 'viem';
import { evaluateListing } from './listing.mjs';

export const sepoliaV3={
  factory:'0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24',
  positionManager:'0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2',
  quoter:'0xC5290058841028F1614F3A6F0F5816cAd0df5E27',
  router:'0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4',
};
export const factoryAbi=parseAbi(['function getPool(address,address,uint24) view returns (address)']);
export const positionManagerAbi=parseAbi([
  'struct Position { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }',
  'function createAndInitializePoolIfNecessary(address token0,address token1,uint24 fee,uint160 sqrtPriceX96) payable returns (address pool)',
  'function mint(Position params) payable returns (uint256 tokenId,uint128 liquidity,uint256 amount0,uint256 amount1)',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
]);
const poolAbi=parseAbi([
  'function liquidity() view returns (uint128)',
  'function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16 observationIndex,uint16 observationCardinality,uint16 observationCardinalityNext,uint8 feeProtocol,bool unlocked)',
]);
const quoterAbi=parseAbi(['struct Quote { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }',
  'function quoteExactInputSingle(Quote params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)']);
const routerAbi=parseAbi(['struct Swap { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(Swap params) payable returns (uint256 amountOut)',
  'function multicall(uint256 deadline,bytes[] data) payable returns (bytes[] results)']);
export const dexCapabilityAbi=parseAbi(['function SUPPORTS_DEX_ONLY() view returns (bool)']);
const maxSqrtPrice=1461446703485210103287273052203988822378723970341n;
const minSqrtPrice=4295128740n;
const tx=(to,abi,functionName,args)=>({to,data:encodeFunctionData({abi,functionName,args})});

export function initialPosition({stock,cash,amountStock,amountCash,recipient,deadline,halfRangeTicks=0}) {
  const shares=getAddress(stock), usdc=getAddress(cash);
  if (amountStock<=0n||amountCash<=0n||shares===usdc) throw new RangeError('Choose positive amounts for two distinct tokens.');
  const token0IsStock=shares.toLowerCase()<usdc.toLowerCase();
  const [token0,token1]=token0IsStock?[shares,usdc]:[usdc,shares];
  const [amount0Desired,amount1Desired]=token0IsStock?[amountStock,amountCash]:[amountCash,amountStock];
  let tickLower=-887220, tickUpper=887220;
  let sqrtPriceX96;
  if (halfRangeTicks) {
    if (!Number.isSafeInteger(halfRangeTicks)||halfRangeTicks<60||halfRangeTicks%60)
      throw new RangeError('Choose a position half-range in multiples of 60 ticks.');
    const initialTick=Math.log(Number(amount1Desired)/Number(amount0Desired))/Math.log(1.0001);
    const center=Math.round(initialTick/60)*60;
    tickLower=center-halfRangeTicks;
    tickUpper=center+halfRangeTicks;
    if (tickLower<-887220||tickUpper>887220) throw new RangeError('The liquidity range is out of bounds.');
    sqrtPriceX96=BigInt(Math.round(1.0001**(center/2)*2**96));
  } else {
    const ratio=(amount1Desired<<192n)/amount0Desired;
    sqrtPriceX96=ratio;
    let next=(ratio+1n)/2n;
    while (next<sqrtPriceX96) {
      sqrtPriceX96=next;
      next=(sqrtPriceX96+ratio/sqrtPriceX96)/2n;
    }
  }
  if (sqrtPriceX96<=minSqrtPrice||sqrtPriceX96>=maxSqrtPrice) throw new RangeError('The initial pool price is out of range.');
  const position={token0,token1,fee:3000,tickLower,tickUpper,amount0Desired,amount1Desired,
    amount0Min:amount0Desired*99n/100n,amount1Min:amount1Desired*99n/100n,recipient,deadline};
  return {position,sqrtPriceX96};
}

export function createV3Exit({client,cash,contracts,fee=3000}) {
  async function quote(token,amount,symbol,blockNumber) {
    const args=blockNumber===undefined?{}:{blockNumber};
    const read=(address,abi,functionName,params=[])=>client.readContract({address,abi,functionName,args:params,...args});
    const tokenIn=getAddress(token), tokenOut=getAddress(cash);
    const pool=await read(contracts.factory,factoryAbi,'getPool',[tokenIn,tokenOut,fee]);
    const unavailable=()=>new RangeError('No Uniswap v3 route to USDC for '+symbol+' at this pack size.');
    if (pool===zeroAddress||amount<=0n||tokenIn===tokenOut) throw unavailable();
    const [[sqrt],liquidity]=await Promise.all([
      read(pool,poolAbi,'slot0'),read(pool,poolAbi,'liquidity'),
    ]);
    if (!liquidity||sqrt<=minSqrtPrice||sqrt>=maxSqrtPrice) throw unavailable();
    const sellingToken0=tokenIn.toLowerCase()<tokenOut.toLowerCase();
    const candidate=sqrt*(sellingToken0?9950n:10050n)/10000n;
    const limit=candidate<minSqrtPrice?minSqrtPrice:candidate>maxSqrtPrice?maxSqrtPrice:candidate;
    if (limit===sqrt) throw unavailable();
    let result;
    try {
      ({result}=await client.simulateContract({address:contracts.quoter,abi:quoterAbi,functionName:'quoteExactInputSingle',
        args:[{tokenIn,tokenOut,amountIn:amount,fee,sqrtPriceLimitX96:limit}],...args}));
    } catch(error) {
      if (error.walk?.(cause=>cause.name==='ContractFunctionRevertedError')) throw unavailable();
      throw error;
    }
    const [output,finalPrice,,gasEstimate]=result;
    const minimum=output*9900n/10000n;
    if (!minimum||finalPrice===limit) throw unavailable();
    return {tokenIn,tokenOut,pool,output,minimum,gasEstimate};
  }

  async function verifyListing(draft,catalog,kind) {
    const listing=evaluateListing(draft,catalog,'full',kind);
    const requests=new Map();
    const tokens=new Map(catalog.map(asset=>[asset.symbol,asset.address]));
    for (const group of listing.groups) for (const [symbol,amount] of Object.entries(group.assets))
      requests.set(symbol+':'+amount,{symbol,amount});
    const blockNumber=(await client.getBlock()).number;
    const results=[];
    const work=[...requests.values()];
    for (let i=0;i<work.length;i+=8) {
      const batch=await Promise.all(work.slice(i,i+8).map(async ({symbol,amount})=>{
        const {pool,output}=await quote(tokens.get(symbol),amount,symbol,blockNumber);
        return {symbol,pool,expected:formatUnits(output,6)};
      }));
      results.push(...batch);
    }
    return results;
  }

  async function forWallet(account,{token,symbol,amount},acceptedMinimum) {
    const block=await client.getBlock();
    const read=(functionName,args)=>client.readContract({address:token,abi:erc20Abi,functionName,args,blockNumber:block.number});
    const [balance,current]=await Promise.all([read('balanceOf',[account]),quote(token,amount,symbol,block.number)]);
    if (balance<amount) throw new RangeError('This wallet no longer holds the full '+symbol+' amount from this pack.');
    const {tokenIn,tokenOut,pool,output,minimum,gasEstimate}=current;
    if (acceptedMinimum===undefined) return {symbol,pool,expected:formatUnits(output,6),minimum:formatUnits(minimum,6),
      minimumRaw:String(minimum),gasUnits:String(gasEstimate)};
    if (typeof acceptedMinimum!=='string'||!/^\d{1,45}$/.test(acceptedMinimum)||!BigInt(acceptedMinimum))
      throw new RangeError('Refresh the swap quote before confirming.');
    const agreed=BigInt(acceptedMinimum);
    if (output<agreed) throw new RangeError('The quote moved below your minimum. Review a fresh quote.');
    const amountOutMinimum=agreed>minimum?agreed:minimum;
    const needsApproval=await read('allowance',[account,contracts.router])<amount;
    const swap=encodeFunctionData({abi:routerAbi,functionName:'exactInputSingle',
      args:[{tokenIn,tokenOut,fee,recipient:account,amountIn:amount,amountOutMinimum,sqrtPriceLimitX96:0n}]});
    return {transactions:[...(needsApproval?[tx(token,erc20Abi,'approve',[contracts.router,amount])]:[]),
      tx(contracts.router,routerAbi,'multicall',[block.timestamp+180n,[swap]])]};
  }
  return {verifyListing,forWallet};
}
