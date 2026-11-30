# TickerCrate

TickerCrate lets sellers distribute baskets of tokenized stocks on Base. A seller escrows inventory, chooses a fixed USDC price and lists either a Group drop or a Single pool. Buyers review the visible basket contents and draw odds before they enter.

[Base Sepolia app](https://tickercrate.xyz/) · [MCP endpoint](https://tickercrate.xyz/mcp) · [Contract overview](contracts/README.md)

## How packs work

| Mode | Buyer flow |
| --- | --- |
| Group | A wallet commits the listed price once. Reaching the threshold seals the round. Chainlink VRF determines the allocation without replacement. If entry closes under the threshold, each buyer can request a full refund immediately. |
| Single | A buyer pays for one pack at the published price. The pool queues each order for its own verified draw. Sellers can close sales while paid orders settle. |

After allocation, buyers claim the basket to their wallet. The market-exit mode checks that each listed stock asset has a Uniswap v3 sale route for its pack quantity. At exit, the buyer reviews a fresh quote and minimum USDC output before signing a swap. Liquidity and quotes can change between listing and exit.

TickerCrate deducts a 2% fee from seller proceeds when a paid pack is allocated. The listing editor estimates inventory cost, break-even, target profit and the cost of unsold inventory. Buyers pay the displayed pack price. Refunds return the full payment.

If a sealed Group drop or a paid Single order has no valid VRF result within 24 hours, the buyer can request a refund. A result that arrived before the cutoff remains binding and can be published and allocated afterward. The shared adapter is a registered Chainlink VRF v2.5 consumer. The factories register new pools with it during creation, and the settlement service advances eligible draws.

The deployed preview uses Base Sepolia, test USDC and fixture stock tokens.

## Run locally

Install Node.js 24 or newer, npm and [Foundry](https://getfoundry.sh/).

```sh
npm ci
npm start
```

Open [the local app](http://127.0.0.1:4390) and choose a demo wallet. The app starts an isolated Anvil network, seeds demo inventory and provides a simulated draw. Open [Single mode](http://127.0.0.1:4390/single) to try per-order draws.

To run the local Uniswap market-exit demo, set `PACKS_DEX_ONLY=1` before `npm start`. It seeds test liquidity on Anvil.

## Run against Base Sepolia

The example environment file points to the deployed testnet factories and fixture assets. Transactions are prepared by the app and confirmed in a browser wallet.

```sh
npm ci
node --env-file=.env.example src/server.mjs --sepolia
```

Open [the local Sepolia preview](http://127.0.0.1:4392) and connect a Base Sepolia wallet. For a different deployment, copy `.env.example` to `.env`, update the factory addresses, starting block and asset list, then run the same command with `--env-file=.env`. Set `PACKS_PUBLIC_ORIGIN` to the HTTPS origin when serving the preview off loopback. Set `BASE_SEPOLIA_RPC_FALLBACK_URL` to an independent Base Sepolia endpoint when using a dedicated primary.

| Current deployment | Address |
| --- | --- |
| Group factory | [`0xa35d7aB3D122C51261dF1bfb7DDcDD2cFea8118c`](https://sepolia.basescan.org/address/0xa35d7aB3D122C51261dF1bfb7DDcDD2cFea8118c) |
| Single factory | [`0x58286740915000Cd6835dCEB996A78655FA18fd1`](https://sepolia.basescan.org/address/0x58286740915000Cd6835dCEB996A78655FA18fd1) |
| Managed VRF adapter | [`0x5987577654Fd4aB3a6544F1cA2c101A5478c48a0`](https://sepolia.basescan.org/address/0x5987577654Fd4aB3a6544F1cA2c101A5478c48a0) |

### Settlement service

Run the worker as a separate process with the same catalog configuration. Set `PACKS_SETTLEMENT_MANAGED_ADAPTER` to the shared consumer address and `PACKS_SETTLEMENT_MODE=observe` to inspect pending work. Stop the observer with Ctrl+C.

```sh
forge build --root contracts
node --env-file=.env src/run-settlement.mjs
```

Signing mode additionally requires an authorized signer and a durable SQLite journal at `PACKS_SETTLEMENT_DB`. Use `PACKS_SETTLEMENT_KEY_FILE` with a private mounted key file or configure a signer helper. Keep signing credentials in the worker environment. The [Compose service template](deploy/managed-settlement.compose.yaml) can be used with a deployment that provides the app image and web service.

## MCP

Connect a Streamable HTTP client to [`https://tickercrate.xyz/mcp`](https://tickercrate.xyz/mcp). An instance running in Base Sepolia mode serves the same tools at `/mcp`.

| Tool | Purpose |
| --- | --- |
| `find_pools` | Find Group and Single packs by symbol, price and availability. |
| `get_wallet_packs` | Read a wallet's packs, allocation status and available next actions. |
| `preview_listing` | Estimate seller economics and validate testnet sale routes. |
| `verify_draw` | Check a Chainlink callback and replay a Group draw or a Single order. |
| `prepare_open_pack` | Prepare an unsigned Group commitment or Single purchase for the reviewed price. |
| `prepare_claim_pack` | Prepare an unsigned stock claim for an allocated pack. |

The returned transactions are unsigned requests in signing order. Use `reviewUrl` if the client needs to hand the action to the browser wallet. For Single claims, read the zero-based `orderIndex` from `get_wallet_packs`.

## Verify

```sh
npm test
npm run test:contracts
node --test tests/mcp.test.mjs
```

The integration tests start local Anvil networks. To independently check a Group allocation, download the round's proof from `GET /api/round/proof?id=CAMPAIGN` and run `node scripts/verify-draw.mjs RECEIPT.json`. Add the RPC URL as a second argument to verify the pinned block and on-chain proof inputs.

## Source layout

- `contracts/` contains the Solidity contracts, fixtures and contract tests.
- `src/` contains the HTTP and MCP services, listing and transaction planners, draw verifier and settlement worker.
- `web/` contains the storefront, listing editors and wallet interface.
- `tests/` contains product tests.
