import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { z } from 'zod';
import { isAddress, zeroAddress } from 'viem';
import { createMarketTools } from './mcp-market.mjs';
import { createPackActions } from './mcp-pack-actions.mjs';

const market=z.enum(['group','single']);
const markets=z.enum(['all','group','single']);
const address=z.string().refine(value=>isAddress(value)&&value.toLowerCase()!==zeroAddress,'Provide a valid EVM address.');
const quantity=z.string().regex(/^\d{1,12}(?:\.\d{1,18})?$/);
const usdc=z.string().regex(/^\d{1,7}(?:\.\d{1,6})?$/);
const termsHash=z.string().regex(/^0x[\da-f]{64}$/i);
const symbol=z.string().regex(/^[A-Za-z0-9._-]{1,24}$/);
const page={offset:z.number().int().min(0).max(100_000).optional(),limit:z.number().int().min(1).max(6).optional()};
const schemaRecord=value=>z.record(symbol,value).refine(record=>Object.keys(record).length<=16,'At most 16 symbols.');
const maxBody=24*1024;

function result(data) {
  return {structuredContent:data,content:[{type:'text',text:JSON.stringify(data)}]};
}
function failure(code,message) {
  return {isError:true,...result({code,message})};
}

export function createTickerCrateMcp(config) {
  const tools=createMarketTools(config);
  const actions=createPackActions(config);
  let activeCalls=0;
  function register(server,name,description,inputSchema,run) {
    server.registerTool(name,{description,inputSchema,annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true}},
      async args=>{
        if (activeCalls>=3) return failure('BUSY','TickerCrate is handling other requests. Retry shortly.');
        const started=Date.now();
        let status='ok';
        activeCalls++;
        try { return result(await run(args)); }
        catch (error) {
          status='error';
          if (error instanceof RangeError) return failure('INVALID_MARKET_REQUEST',error.message);
          console.error('TickerCrate MCP tool failed',name,error.name);
          return failure('MARKET_DATA_UNAVAILABLE','TickerCrate could not verify the requested Base Sepolia data. Retry shortly.');
        } finally {
          activeCalls--;
          console.info(JSON.stringify({component:'tickercrate-mcp',tool:name,status,elapsedMs:Date.now()-started}));
        }
      });
  }
  const handler=createMcpHandler(()=>{
    const server=new McpServer({name:'tickercrate',version:'1.1.0'},
      {instructions:'TickerCrate reads Base Sepolia test markets. Follow nextOffset to read more results. '
        +'Pack preparation returns unsigned calls. Show the plan to the user and require wallet confirmation for each transaction. '
        +'Use the reviewUrl when the client has no wallet integration.'});
    register(server,'find_pools','Find Group and Single markets. Filter each scanned catalog page by symbol, price and availability. An empty page can have a nextOffset.',
      z.strictObject({kind:markets.optional(),symbol:symbol.optional(),maxPriceUsdc:usdc.optional(),openOnly:z.boolean().optional(),...page}),
      tools.findPools);
    register(server,'get_wallet_packs','Explain where a wallet’s Group commitments and Single orders are in the lifecycle, with verified next actions. Pass a pool address for an exact lookup.',
      z.strictObject({wallet:address,kind:markets.optional(),pool:address.optional(),...page}),tools.getWalletPacks);
    register(server,'verify_draw','Replay Group allocation or a Single order using contract data and verify the recorded Chainlink VRF callback. For Single, supply the zero-based orderIndex (0–255).',
      z.strictObject({kind:market.optional(),pool:address,wallet:address.optional(),
        orderIndex:z.number().int().min(0).max(255).optional()}),tools.verifyAllocation);
    register(server,'preview_listing','Calculate break-even, fee, capital and exposure for a hypothetical listing and check exact-size Uniswap routes on Base Sepolia.',
      z.strictObject({kind:market,baskets:z.array(z.strictObject({count:z.number().int().min(1).max(100),
        assets:schemaRecord(quantity)})).min(1).max(12),unitCosts:schemaRecord(usdc),referencePrices:schemaRecord(usdc).optional(),
        priceUsdc:usdc.optional(),threshold:z.number().int().min(2).max(100).optional(),feesUsdc:usdc.optional(),
        targetProfitUsdc:usdc.optional(),plannedSales:z.number().int().min(1).max(100).optional(),openingFeesUsdc:usdc.optional()}),
      tools.previewListing);
    register(server,'prepare_open_pack','Prepare unsigned Base Sepolia calls for one Single purchase or Group commitment. '
      +'Use the USDC price the user reviewed. Show the price, pool, wallet and any exact USDC approval before the user signs.',
      z.strictObject({kind:market,pool:address,wallet:address,expectedPriceUsdc:usdc,expectedTermsHash:termsHash.optional()}),
      actions.prepareOpen);
    register(server,'prepare_claim_pack','Prepare the unsigned transaction to claim an allocated stock basket. '
      +'For Single, provide the zero-based orderIndex from get_wallet_packs. The user must sign.',
      z.strictObject({kind:market,pool:address,wallet:address,orderIndex:z.number().int().nonnegative().optional()}),
      actions.prepareClaim);
    return server;
  },{legacy:'stateless',maxSubscriptions:0,maxRequestBodySize:maxBody});
  return toNodeHandler(handler,{maxRequestBodySize:maxBody,onerror:error=>console.error('TickerCrate MCP transport',error.name)});
}
