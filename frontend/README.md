# wen 200M? (frontend)

One static page (Vite + TypeScript + viem, no UI framework) for the `MomentPool` contract.

- **Status:** current gas limit and progress to 200M, the pot (with USD from Chainlink ETH/USD), the
  ticket price, and a live estimate of when 200M arrives, based on the gas limit's drift over the
  last 256 blocks.
- **Guess:** the tuner (`src/tuner.ts`). Drag or flick the dial of time under the needle (fast moves zoom out, at rest it frames your nearest rivals), tap the season strip above it to jump, then roll the thumbwheel (one notch per 12-second slot) or type a day, time or slot. Every guess has a window: the time closer to it than to any other guess (closest wins). The window yours would get is solid blue. Each slot is owned by one person; a taken slot shows its owner and the next free one. Past the deadline is "not before Aug 31, 2027". `#slot=N` in the URL opens on that slot. **Several slots:** "+ Add" puts the slot under the needle in a cart (hollow blue pins on the dial, chips under it); the left column shows how much window the cart covers together and what the current slot would add; "Buy N slots" buys them all in one `buyMany` transaction (slots someone else takes meanwhile are dropped first). `#slots=a,b,c` shares a cart.
- **Trade:** through Seaport (`src/seaport.ts`), all on-chain. Listed slots show a green price on the
  dial. On someone else's slot: "Buy for $16" (ETH) or "Make offer" (WETH, which stays in your wallet
  until accepted). On your own slot: "Sell" with a price, "Cancel listing", or "Accept" the best
  offer. The page finds orders in Seaport's `OrderValidated` logs and keeps only the ones that would
  go through right now (not filled, cancelled or expired, the seller still owns and has approved, the
  bidder still has the WETH). The "Market" section has a price board (every listing a green flag
  at its moment on the season, every offer a blue one below; tap to jump the dial there) and the
  orders as ticket stubs: green with a price sticker for sale ("Buy $33"), dashed "wanted" stubs for
  offers ("Accept" if it's your slot). Your own tickets show a "listed" sticker and an Accept button
  when someone bids. The page sends 1%
  extra in case the price ticks up before the transaction lands; the contract refunds the rest.
- **Settle:** once a block reaches 200M, anyone can prove it from the page. The page finds the earliest
  provable block and rebuilds its header, including Glamsterdam's new fields. It then handles
  finalize (the contract finds the winners itself) and claiming, right from your ticket cards.
- **All guesses:** a leaderboard sorted around the estimated (or actual) moment. Owners link to the
  explorer, with copy buttons and their names.
- **Wallet:** one button, top right, the same flow as gwei-names. `connect` opens a list of the
  wallets found (EIP-6963, then injected ones, then WalletConnect on mainnet); once connected it shows
  your name or address and opens the account with Disconnect. Actions pressed before connecting open
  it too, then carry on. The wallet is remembered and restored silently (`eth_accounts`, no popup).
  WalletConnect uses the gwei-names project by default (`VITE_WALLETCONNECT_PROJECT_ID`); add this
  site's domain to that project's allowed domains, or set your own.
- **Names:** addresses show as their `.gwei`, `.wei` or `.eth` name, through
  [`@1001-digital/ethereum-names`](https://github.com/1001-digital/ethereum-names), read from mainnet
  whatever chain the pool is on (`src/names.ts`). GNS is asked first, then WNS, then ENS; every
  reverse record is forward-verified, and only ENSIP-15-normalized names are shown, so look-alikes
  can't pass as someone else. Display only: a name never decides where money goes.

## Setup

```sh
cp .env.example .env.local   # set VITE_POOL_ADDRESS, VITE_DEPLOY_BLOCK, VITE_RPC_URL
npm install
npm run dev
```

`npm run abi` refreshes `src/abi.ts` after `forge build` if the contract changes.

## Try it locally

```sh
anvil --gas-limit 200000000          # every block already "reaches 200M", so you can test proving
forge script script/DeployMomentPool.s.sol --rpc-url http://127.0.0.1:8545 --broadcast \
  --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80   # anvil's test key
# .env.local: VITE_CHAIN_ID=31337, VITE_RPC_URL=http://127.0.0.1:8545, VITE_POOL_ADDRESS=<printed address>
```

Use `cast rpc evm_increaseTime <seconds>` and `cast rpc evm_mine` to move time forward.

**Trading locally** needs Seaport and WETH, so run anvil as a mainnet fork
(`anvil --fork-url <mainnet rpc> --chain-id 31337`). On mainnet the well-known anvil test accounts
carry EIP-7702 "sweeper" delegations, so clear them first (`cast rpc anvil_setCode <account> 0x`).
`POOL=<address> FROM_BLOCK=<deploy block> npx tsx scripts/demo-market.ts` then posts demo listings
and offers, and checks that `src/seaport.ts` reads them back exactly.

**Mainnet reads through your own node.** The live gas limit, vote strip, names and ETH/USD
price always come from mainnet. To read them from a token-protected RPC (e.g. a homelab
rpc-gateway) without exposing the token, let the dev server proxy them and add the token itself:

```sh
# .env.local: VITE_MAINNET_RPC_URL=/mainnet
MAINNET_RPC_TARGET=http://<gateway-host>:18545 \
MAINNET_RPC_TOKEN="$(security find-generic-password -s <keychain-item> -w)" \
npx vite --host 0.0.0.0
```

The token needs only `eth_blockNumber`, `eth_chainId`, `eth_getBlockByNumber`, `eth_getBalance`,
`eth_call` and `eth_getLogs`. In production, do the same in the web server (hold the token there,
check the Origin, rate-limit per visitor) rather than putting a token in the page.

## Checks

```sh
npm run build                         # typecheck + production build into dist/ (mainnet config only; ALLOW_TEST_BUILD=1 for others)
anvil --port 8546 & npm run smoke     # data-layer end to end (no browser)
```

The smoke test rebuilds real headers from mainnet and from post-Glamsterdam Sepolia and checks them
against the block hashes. Then, on anvil, it deploys a pool, buys and transfers tickets, proves a
crossing with a page-built header, finalizes and claims.

## Before launch

- Point `VITE_RPC_URL` at a dedicated RPC. The public default is rate limited.
- Add `og:image` / `twitter:image` with an absolute `https://` URL once the domain exists (see `index.html`).
- `dist/` is static and can go on any host, including IPFS.
