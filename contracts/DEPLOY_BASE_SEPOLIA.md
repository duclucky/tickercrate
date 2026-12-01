# Redeploy TickerCrate on Base Sepolia

This guide deploys `PackSeries`, `SinglePackFactory` and their shared `ManagedPackVRF`. Run the shell blocks from the repository root with Bash, Node.js 24, npm and Foundry. The target is Base Sepolia, chain ID `84532`.

## 1. Prepare the deployer and subscription

Use a deployer with Base Sepolia ETH for gas, a treasury address to receive the 2% seller fee and a funded Base Sepolia VRF v2.5 subscription. The commands below use LINK billing. The subscription owner must authorize the new adapter once after deployment. The deployer and subscription owner can use separate wallets. [Base Sepolia VRF parameters](https://docs.chain.link/vrf/v2-5/supported-networks#base-sepolia-testnet) · [Subscription setup](https://docs.chain.link/vrf/v2-5/subscription/create-manage)

```bash
npm ci
forge build --root contracts
cast wallet import tickercrate-deployer --interactive

export BASE_SEPOLIA_RPC_URL=https://sepolia.base.org
export USDC=0x036CbD53842c5426634e7929541eC2318f3dCF7e
export VRF_COORDINATOR=0x5C210eF41CD1a72de73bF76eC39637bB0d3d7BEE
export VRF_KEY_HASH=0x9e1344a1247c8a1785d0a4681a27152bffdb43666ae5bf7d14d24a5efd44bf71
export VRF_SUBSCRIPTION_ID='<subscription ID>'
export TREASURY='<treasury address>'
export VRF_REQUEST_BUDGET=20

test "$(cast chain-id --rpc-url "$BASE_SEPOLIA_RPC_URL")" = 84532 || exit 1
cast call "$VRF_COORDINATOR" \
  'getSubscription(uint256)(uint96,uint96,uint64,address,address[])' \
  "$VRF_SUBSCRIPTION_ID" --rpc-url "$BASE_SEPOLIA_RPC_URL"
```

The subscription read returns LINK balance, native balance, request count, owner and consumers. Check that the owner is the intended wallet and the LINK balance covers the planned draws. `VRF_REQUEST_BUDGET` caps the number of requests this adapter can make. Each request uses one slot, and the adapter operator can increase the cap with `increaseRequestBudget(uint32)`. The cap and the subscription balance are independent.

## 2. Deploy the factories and adapter in order

Run one command at a time, wait for its receipt and copy its `Deployed to` address into the matching variable. Use the Group deployment transaction's `blockNumber` for `PACKS_SERIES_FACTORY_BLOCK`. Read it on BaseScan or with `cast receipt "$DEPLOYMENT_TX" blockNumber --rpc-url "$BASE_SEPOLIA_RPC_URL"`, where `DEPLOYMENT_TX` is the hash printed by `forge create`. The Single factory inherits the Group factory's payment token and treasury.

```bash
forge create --root contracts --rpc-url "$BASE_SEPOLIA_RPC_URL" \
  --account tickercrate-deployer --broadcast src/PackSeries.sol:PackSeries \
  --constructor-args "$USDC" "$TREASURY"
export GROUP_FACTORY='<PackSeries address>'
export GROUP_FACTORY_BLOCK='<PackSeries deployment block in decimal>'

forge create --root contracts --rpc-url "$BASE_SEPOLIA_RPC_URL" \
  --account tickercrate-deployer --broadcast src/SinglePackFactory.sol:SinglePackFactory \
  --constructor-args "$GROUP_FACTORY"
export SINGLE_FACTORY='<SinglePackFactory address>'

forge create --root contracts --rpc-url "$BASE_SEPOLIA_RPC_URL" \
  --account tickercrate-deployer --broadcast src/BasePackVRF.sol:ManagedPackVRF \
  --constructor-args "$VRF_COORDINATOR" "$VRF_KEY_HASH" "$VRF_SUBSCRIPTION_ID" \
  3 false "$GROUP_FACTORY" "$SINGLE_FACTORY" "$VRF_REQUEST_BUDGET"
export MANAGED_ADAPTER='<ManagedPackVRF address>'
```

Use the subscription owner's wallet to add `MANAGED_ADAPTER` as a consumer in the [VRF Subscription Manager](https://vrf.chain.link/). Then use the Group factory deployer to set the adapter. This is a one-time factory setting. Both factories register the new pools they create with the shared adapter.

```bash
cast send "$GROUP_FACTORY" 'setManagedAdapter(address)' "$MANAGED_ADAPTER" \
  --rpc-url "$BASE_SEPOLIA_RPC_URL" --account tickercrate-deployer

cast call "$GROUP_FACTORY" 'managedAdapter()(address)' --rpc-url "$BASE_SEPOLIA_RPC_URL"
cast call "$SINGLE_FACTORY" 'series()(address)' --rpc-url "$BASE_SEPOLIA_RPC_URL"
cast call "$MANAGED_ADAPTER" 'groupFactory()(address)' --rpc-url "$BASE_SEPOLIA_RPC_URL"
cast call "$MANAGED_ADAPTER" 'singleFactory()(address)' --rpc-url "$BASE_SEPOLIA_RPC_URL"
cast call "$MANAGED_ADAPTER" 'remainingRequests()(uint32)' --rpc-url "$BASE_SEPOLIA_RPC_URL"
cast call "$VRF_COORDINATOR" \
  'getSubscription(uint256)(uint96,uint96,uint64,address,address[])' \
  "$VRF_SUBSCRIPTION_ID" --rpc-url "$BASE_SEPOLIA_RPC_URL"
```

Before opening sales, confirm that the reported addresses match, the subscription lists the new consumer, and the request budget and LINK balance are positive.

## 3. Configure sellable fixture inventory

To reuse existing Base Sepolia stock fixtures, keep `PACKS_LISTING_ASSETS` from `.env.example`. Acquire fixtures in your seller wallet and check the sell quote for your intended pack quantity before listing.

To create fresh inventory, deploy `SepoliaStock` for each symbol and set `PACKS_LISTING_ASSETS` to those addresses. The example mints 100 units with eight decimals to the deployer. Use unique symbols when listing multiple fixtures.

```bash
forge create --root contracts --rpc-url "$BASE_SEPOLIA_RPC_URL" \
  --account tickercrate-deployer --broadcast src/SepoliaStock.sol:SepoliaStock \
  --constructor-args testDEMO 10000000000
export STOCK_TOKEN='<fixture address>'
export LP_WALLET='<wallet holding the fixture and test USDC>'
node scripts/prepare-sepolia-pool.mjs "$LP_WALLET" "$STOCK_TOKEN" 1 2
```

The last command prepares an unsigned plan for a new 0.30% stock/USDC pool seeded with one fixture unit and two test USDC. Review the amounts, `to`, and `data`, then sign each plan entry in order from the LP wallet. With a Foundry keystore for that wallet, use `cast send "$TO" --data "$DATA" --rpc-url "$BASE_SEPOLIA_RPC_URL" --account tickercrate-lp`, where `TO` and `DATA` come from the current entry. Import that account with `cast wallet import tickercrate-lp --interactive` or use the existing deployer account if it is the LP wallet. Generate a new plan if its deadline expires. If the pool exists, inspect its price and add liquidity through its position manager. In the app, the listing review checks whether the proposed stock quantities have a sale route to test USDC.

## 4. Start the website and settlement worker

Copy `.env.example` to `.env`. Set the following values for the new release. The app discovers the managed adapter from the configured Group factory.

```dotenv
PACKS_PORT=4392
PACKS_DEX_ONLY=1
BASE_SEPOLIA_RPC_URL=https://sepolia.base.org
PACKS_SERIES_FACTORY=<Group factory address>
PACKS_SERIES_FACTORY_BLOCK=<Group factory deployment block in decimal>
PACKS_SINGLE_FACTORY=<Single factory address>
PACKS_LISTING_ASSETS=<comma-separated fixture addresses>
```

```bash
node --env-file=.env src/server.mjs --sepolia
```

Open [Create a Group round](http://127.0.0.1:4392/?view=create) with your seller wallet and create a series if this factory is empty. Use [Create a Single pool](http://127.0.0.1:4392/single?view=create) for the per-order flow. The local `/api/series` and `/api/singles` responses should both report `enabled: true` and the same `managedAdapter` address. `/api/series` also reports the Group factory under `factory`. Set `PACKS_PUBLIC_ORIGIN` to your HTTPS origin when hosting off loopback.

In a separate shell, run the worker in observe mode first. Look for `status: ready` and the expected adapter address.

```bash
PACKS_SETTLEMENT_MODE=observe PACKS_SETTLEMENT_MANAGED_ADAPTER="$MANAGED_ADAPTER" \
  node --env-file=.env src/run-settlement.mjs
```

For automatic settlement, use `PACKS_SETTLEMENT_MODE=sign` and the same adapter address. Set `PACKS_SETTLEMENT_DB` to a durable SQLite path and `PACKS_SETTLEMENT_KEY_FILE` to a private file containing the funded worker's Base Sepolia key. Keep these worker settings and credentials outside the web process. The worker needs ETH for request, publish and allocation transactions. The subscription pays for VRF fulfillment. [Worker template](../deploy/managed-settlement.compose.yaml)

Confirm a funded Group round with the required number of distinct test wallets, wait for allocation, and claim a basket. Then buy and claim one Single Pack. Open a separate underfilled Group round and check that the refund becomes available after its deadline. Use the [live walkthrough](../README.md#walk-through-the-live-demo) as a reference for the expected states.

## 5. Publish contract source verification

Generate a Standard JSON compiler input from the exact deployed checkout. Repeat the command for each factory, the adapter and any pool you want verified.

```bash
forge verify-contract --root contracts --chain 84532 --show-standard-json-input \
  "$GROUP_FACTORY" src/PackSeries.sol:PackSeries > PackSeries.standard.json
```

Use `src/SinglePackFactory.sol:SinglePackFactory` for the Single factory and `src/BasePackVRF.sol:ManagedPackVRF` for the adapter. For pools created by the factories, use `src/PackSeries.sol:SeriesPack` or `src/SinglePack.sol:SinglePack` with the constructor values from the creation transaction.

On the contract's BaseScan page, choose Solidity Standard JSON, compiler `v0.8.28+commit.7893614a` and MIT. Upload the file and enter the matching ABI-encoded constructor arguments if requested. Remove the `0x` prefix for the form.

```bash
cast abi-encode 'f(address,address)' "$USDC" "$TREASURY"
cast abi-encode 'f(address)' "$GROUP_FACTORY"
cast abi-encode 'f(address,bytes32,uint256,uint16,bool,address,address,uint32)' \
  "$VRF_COORDINATOR" "$VRF_KEY_HASH" "$VRF_SUBSCRIPTION_ID" \
  3 false "$GROUP_FACTORY" "$SINGLE_FACTORY" "$VRF_REQUEST_BUDGET"
```

The checkout uses the Prague EVM target and 200 optimizer runs. Confirm the source and ABI appear under the address's **Contract** tab. [BaseScan verification guide](https://info.basescan.org/how-to-verify-contracts/)
