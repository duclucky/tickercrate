import { createPublicClient, fallback, http } from 'viem';
import { baseSepolia } from 'viem/chains';

const official='https://sepolia.base.org';
const publicNode='https://base-sepolia-rpc.publicnode.com';

function checkedTransport(url) {
  const connect=http(url,{batch:{batchSize:20},retryCount:0,timeout:10_000});
  let verified=false, checking;
  return config=>{
    const transport=connect(config);
    const request=async(args,options)=>{
      if (!verified) {
        checking??=transport.request({method:'eth_chainId'}).then(value=>{
          if (Number(value)!==baseSepolia.id) throw new Error('The RPC reported a chain other than Base Sepolia.');
          verified=true;
          return value;
        }).finally(()=>{ checking=undefined; });
        const chainId=await checking;
        if (args.method==='eth_chainId') return chainId;
      }
      return transport.request(args,options);
    };
    return {...transport,request};
  };
}

export async function openSepoliaClient({url=process.env.BASE_SEPOLIA_RPC_URL,
  backup=process.env.BASE_SEPOLIA_RPC_FALLBACK_URL}={}) {
  const endpoints=[...new Set([url||official,backup||(!url?publicNode:null)].filter(Boolean))];
  const transports=endpoints.map(checkedTransport);
  const client=createPublicClient({chain:baseSepolia,
    transport:transports.length===1?transports[0]:fallback(transports,{retryCount:0})});
  if (await client.getChainId()!==baseSepolia.id) throw new Error('Base Sepolia required.');
  return client;
}
