import { readFileSync } from 'node:fs';
import { parseUnits, zeroAddress } from 'viem';
import { initialPosition } from './uniswap.mjs';

function artifact(pkg,path) {
  return JSON.parse(readFileSync(new URL('../node_modules/@uniswap/'+pkg+'/artifacts/contracts/'+path+'.json',import.meta.url)));
}

export async function seedLocalV3({deploy,write,cash,stock,listingAssets,sponsor,timestamp}) {
  const factory=await deploy(artifact('v3-core','UniswapV3Factory.sol/UniswapV3Factory'));
  const manager=await deploy(artifact('v3-periphery','NonfungiblePositionManager.sol/NonfungiblePositionManager'),
    [factory.address,zeroAddress,zeroAddress]);
  const quoter=await deploy(artifact('swap-router-contracts','lens/QuoterV2.sol/QuoterV2'),[factory.address,zeroAddress]);
  const router=await deploy(artifact('swap-router-contracts','SwapRouter02.sol/SwapRouter02'),
    [zeroAddress,factory.address,manager.address,zeroAddress]);
  const amountCash=20_000n*10n**6n;
  for (const {symbol,decimals,sampleCost} of listingAssets) {
    const asset=stock[symbol];
    const amountStock=amountCash*10n**BigInt(decimals)/parseUnits(sampleCost,6);
    const {position,sqrtPriceX96}=initialPosition({stock:asset.address,cash:cash.address,amountStock,amountCash,
      recipient:sponsor,deadline:timestamp+3600n});
    for (const [token,amount] of [[asset,amountStock],[cash,amountCash]]) {
      await write(token,'mint',[sponsor,amount]);
      await write(token,'approve',[manager.address,amount]);
    }
    await write(manager,'createAndInitializePoolIfNecessary',[position.token0,position.token1,position.fee,sqrtPriceX96]);
    await write(manager,'mint',[position]);
  }
  return {factory:factory.address,positionManager:manager.address,quoter:quoter.address,router:router.address};
}
