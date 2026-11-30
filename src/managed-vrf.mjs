import { getAddress, parseAbi, zeroAddress } from 'viem';

const abi=parseAbi([
  'function managedAdapter() view returns (address)',
  'function remainingRequests() view returns (uint32)',
]);

export async function readManagedAdapter(client,factory,blockNumber) {
  try {
    const address=await client.readContract({address:factory,abi,functionName:'managedAdapter',blockNumber});
    return address===zeroAddress?null:getAddress(address);
  } catch (error) {
    const missing=error.walk?.(cause=>cause.name==='ContractFunctionZeroDataError'||
      cause.name==='ContractFunctionRevertedError'&&!cause.data&&(!cause.reason||cause.reason==='execution reverted'));
    if (missing) return null;
    throw error;
  }
}

export function readRequestBudget(client,address,blockNumber) {
  return client.readContract({address,abi,functionName:'remainingRequests',blockNumber});
}
