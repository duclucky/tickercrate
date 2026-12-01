# TickerCrate contracts

Follow the [Base Sepolia redeployment guide](DEPLOY_BASE_SEPOLIA.md) to deploy and connect the current Group factory, Single factory and shared VRF adapter.

Each Group campaign escrows its stock lots before opening. Legacy buyback campaigns also escrow the required USDC reserve. Current market-exit pools use zero buyback bids and let buyers swap claimed assets through Uniswap. One address may commit once. The final qualifying commitment seals the participant list and inventory. A separate transaction requests one random word, and any caller can publish the word and allocate lots without replacement. The Chainlink VRF v2.5 adapter authenticates the coordinator and associates each request with its registered campaign.

Use `fundLots` to append inventory in one transaction. A batch may contain at most 80 asset entries, summed across all lots. For example, twenty four-asset baskets or sixty lots with ten two-asset baskets fit. Each funding group describes one or more identical lots. The contract transfers the exact aggregate quantity of each asset in that group and records each lot's individual buyback. Pass the expected inventory count and set `openRound` on the final batch to lock the complete USDC reserve and open atomically. An already funded draft can use an empty final batch to check the count while opening.

The contract also exposes `fundLot` for one asset and `fundBasket` for two to four distinct assets. Each lot competes as one unit in allocation and has one USDC bid. Read full composition through `lotAssets`. The legacy `lots` getter keeps its ABI and exposes the first asset. `BasketFunded` provides the full composition of a multi-asset lot.

`commitTerms` returns the terms hash, lowest funded USDC bid and common raw stock quantities derived at opening. `commitWithTerms` checks the expected frozen hash before charging the immutable listed price. `commit` also charges that listed price. The order hash binds the chain, campaign, cash, adapter, offer terms and every ordered lot. After allocation, `buyerAt`, `rosterHash` and `drawHash` anchor the replay inputs.

After allocation, a buyer can claim their lot. On a legacy pool with prepaid bids, a buyer can also take the bid directly or claim the lot and transfer every asset back for the bid within 30 minutes. Basket transfers are atomic and a missing asset or allowance reverts the whole buyback. Unassigned lots and lots returned through buyback can be returned to the sponsor by any caller. A buyer assigned a lot retains their stock claim after the cash bid expires.

An underfilled round makes each commitment refundable at its listing deadline. The first refund transaction can transition it to Cancelled without an operator. A sealed round has 24 hours from its threshold commitment for a valid VRF result. If it expires without a valid result, buyers can claim their full contribution. The sponsor may withdraw only cash in excess of live liabilities.

Run the contract tests from this directory with `forge test -vv`. They use mock ERC-20 assets and a mock VRF coordinator. The deployed Base Sepolia preview uses fixture stock tokens and a funded Chainlink subscription.

Source references: [Base stock registry](https://www.base.org/assets) · [Chainlink deployment list](https://docs.chain.link/vrf/v2-5/supported-networks#base) · [VRF security guidance](https://docs.chain.link/vrf/v2-5/security)


`PackSeries` deploys `SeriesPack` editions with the authenticated organizer as sponsor. With `ManagedPackVRF`, both factories register new pools as part of creation. Legacy seller-owned adapters use the registration flow before funding opens. The v2 offer digest includes the reserve policy. The reduced reserve backs the highest `threshold` bids before allocation and retains the actual assigned bids afterward. Legacy `GroupPack` retains the full-reserve policy and v1 offer digest.

`SinglePackFactory` deploys pools with independently paid draws. Each order has a 24-hour VRF cutoff from its purchase. Closing sales preserves the inventory reserved for paid orders. Both modes accrue fees on allocation.
