# wen 200M?

> When will Ethereum mainnet first produce a block with a gas limit of at least 200,000,000?

`MomentPool` is a pool for guessing a moment. A ticket is an NFT holding one guess: an exact UTC
timestamp. All ticket money goes into one pot, and **the guess closest to the real moment takes it**.
There is no oracle, admin, upgrade path or market maker. The moment is proven with block headers
that the contract checks against Ethereum's own block hashes.

## Deployment (Ethereum mainnet)

| | |
|---|---|
| Site | [gaslimit.fun](https://gaslimit.fun) |
| `MomentPool` | [`0x7e9Abf489e299ad6a2c9810A83199eb1ED4439b1`](https://etherscan.io/address/0x7e9Abf489e299ad6a2c9810A83199eb1ED4439b1) |
| Deployed | block 26534874, tx [`0xe3e440b9…4e72ad`](https://etherscan.io/tx/0xe3e440b9b917c6f8810faa2ba9039104320392f27d20698fb1f8a9f34d4e72ad), tag `v1.0.0` |
| Source | verified on [Sourcify](https://repo.sourcify.dev/1/0x7e9Abf489e299ad6a2c9810A83199eb1ED4439b1) (exact match) and Etherscan |
| Checks | `script/VerifyDeployment.s.sol`: all 55 passed ([`verify-mainnet.txt`](verify-mainnet.txt)); deploy record in `broadcast/DeployMomentPool.s.sol/1/run-latest.json` |

## Rules (launch config, `script/DeployMomentPool.s.sol`)

| | |
|---|---|
| Ticket | one **beacon slot**, which is one exact block time (mainnet: every 12s). The ERC-721 token id *is* the slot number, and each slot can be bought only once: if yours gets hot, people have to buy it from you |
| Price | `0.0005 ETH` at launch. It doubles every 7 days, rising a little every block, until **Jan 30, 2027**, then stays flat (about `0.19 ETH`, 380x, if launched Dec 1). Send a bit more than `price()`, and the excess is refunded |
| Guess range | slots at least **7 days after you buy** and before the deadline (**Aug 31, 2027** 00:00 UTC). Sales open at deploy (`startTime`) and close at the first proof, or 7 days before the deadline (a buy at exactly `deadline − 7 days` still goes through) |
| "Not before Aug 31" ticket | the one shared option (`buyLater`, token ids `LATER_BASE + 1`, `+ 2`, … in purchase order; `LATER_BASE` = 2^64). Its guess is the deadline, so it wins if 200M isn't reached before Aug 31, 2027, or if it's simply the closest guess. Every holder wins together and splits the pot |
| The moment | timestamp of the first block with `gasLimit >= 200,000,000`, capped at the deadline |
| Winner | the ticket closest to the moment, either side, among those bought before it. Equally close tickets all win and split the pot. On mainnet a tie can only be two slots, one on each side: block times sit on the 12s slot grid and the deadline doesn't, so a slot can't be exactly as far as the "not before" tickets |
| Jackpot | anyone can `seed()` extra ETH. It is refunded (`refundSeed(to)`, to any address the seeder names) only if no ticket can win: none were sold, or every one was bought late |

## Lifecycle

1. **Open.** `buy(slot)` / `buyMany(slots)` / `buyLater()`. `buyMany` takes `price() × slots.length`
   up front and skips (and refunds) slots someone already owns, so one front-run slot can't sink a
   batch; any other bad slot reverts it, and so does a batch that ends up buying nothing.
   `isTaken(slot)` and `slotTime(slot)` help front ends.
2. **Crossing.** Anyone calls `proveCrossing(rlpHeader)` with a qualifying header from before the
   deadline, or `proveCrossingNow()` inside a block whose own gas limit qualifies (no header needed,
   so it works in the crossing block itself and whatever the header format). Sales stop, and tickets
   stop moving until finalization. Until someone finalizes (allowed 24h after the first proof), anyone
   can submit an **earlier** qualifying header (earlier by timestamp), and the earliest one is used.
   Blocks from before the pool's `startTime` don't count. Tickets bought at or after the proven
   block's timestamp were bought when the moment was already on chain (`isLate`): they can't win, and
   their money stays in the pot.
3. **Finalize.** After that 24h, anyone calls `finalize()`. If no crossing is proven, it finalizes at
   deadline + 30h (`NO_PROOF_DELAY`), and the deadline counts as the moment. That's past the ~27.3h
   history window, and from then on the pool refuses a *first* proof (an earlier block can still
   replace an existing one), so a late proof never races a finalization without one, even if empty
   slots stretch the window. Finalizing also **finds the winners on-chain**:
   every bought slot is recorded in a two-level bitmap (a bit per slot, plus a summary bit per 256
   slots), so the closest bought slot on each side of the moment is found in a few dozen storage reads
   however far away it is. Late tickets are skipped: late slots can only sit after the moment, so the
   search steps past them on that side, and "not before" ids are issued in purchase order, so a
   binary search counts the ones bought in time. The winners are that slot (or two equally close
   ones), or every "not before" ticket bought in time if they're closer (all of them, if equally
   close). Nobody has to submit or void anything, so no winner can be missed or raced. (`voidLate`
   takes late slots out of the search beforehand, skipping "not before" tickets and slots already
   cleared. It isn't cheaper overall; it keeps `finalize()` under the per-transaction gas cap if
   someone piles up thousands of late slots right after the moment and nothing bought in time is
   closer than the pile.)
4. **Claim.** Each winning ticket's current owner calls `claim(tokenId)` for `pot / winners`, any
   time after finalizing. A ticket's metadata shows whether it won and whether it was claimed.

## Trading tickets (Seaport)

Tickets are plain ERC-721s, so they trade anywhere. The site uses **Seaport 1.6**
(`0x0000000000000068F116a894984e2DB1123eB395`, OpenSea's audited exchange protocol, no fees of its
own) entirely on-chain, with no order book server and no signatures:

- **Listing:** the seller approves Seaport once and posts the order with Seaport's `validate`, so
  anyone can find it in Seaport's logs. Buyers fill it with `fulfillOrder` and pay ETH straight to
  the seller.
- **Offer:** the bidder wraps ETH to WETH, approves Seaport, and posts an offer the same way. The
  WETH stays in the bidder's wallet until the owner accepts by filling it.
- **Cancel:** the maker calls Seaport's `cancel`.

The pool never holds trading money, so trades don't touch the pot. Its one rule for trading, enforced
in the ERC-721 transfer hook so every path is covered: **tickets move freely until the first proof (or
the deadline, without one); then nothing moves until finalization; after it only an unclaimed winner
moves, and only by its owner directly.** So once the crossing is proven, a ticket that just lost can't
be sold into a stale offer, and after finalization no marketplace order fills at all: a cheap listing
of the winner, posted long before the result, can't be used to buy the pot for the listing price.
(Selling an unclaimed winner makes little sense anyway: its owner can claim right away.) The contract can't know the
crossing before someone proves it: from the 200M block until the proof (at least one block), tickets
still move. If you have open offers as 200M approaches, cancel them. `test/MomentPool.seaport.t.sol` runs listing, buying,
cancelling, a WETH offer and that rule (including a stale listing of the winner) against the real
Seaport and WETH on a mainnet fork.

## How a header is checked (`src/lib/HeaderLib.sol`)

`keccak256(rlpHeader)` must equal the canonical hash of its block number. That hash comes from
`BLOCKHASH` (last 256 blocks) or the EIP-2935 history contract (last 8191 blocks, about 27h). The
decoder reads fields by position (number 8, gasLimit 9, timestamp 11, baseFee 15). It accepts
trailing fields, so headers from Glamsterdam and later forks still decode.

The frontend builds a header's RLP from `eth_getBlockByNumber` and checks it against the block hash
(`frontend/src/chain.ts`). Careful with `cast block <number> --raw` (Foundry 1.5.1): it drops
Glamsterdam's two new fields (`blockAccessListHash`, `slotNumber`), so its output doesn't hash to
the real block hash on post-Glamsterdam chains. A real Sepolia Glamsterdam header is in
`test/fixtures/` and is covered by `test_decodesRealGlamsterdamHeader`.

The frontend lives in [`frontend/`](frontend/README.md).

## Security notes

- There are no privileged functions. Every function is open to anyone, and the rules are fixed at deploy.
- ETH-sending functions (`buy`, `buyMany`, `buyLater`, `claim`, `refundSeed`) follow
  checks-effects-interactions and are `nonReentrant`. Tickets are minted without receiver callbacks.
- Solady's ERC-721 makes `approve` / `transferFrom` / `safeTransferFrom` payable; the pool overrides
  them to refuse ETH, so money only comes in through tickets and `seed()`.
- No marketplace code of its own: trading goes through Seaport, which never touches the pot. A
  custom marketplace (fixed-price listings and escrowed offers) was built and tested, then dropped in
  favour of Seaport to keep custom code, and its bug surface, minimal.
- Gas, at today's mainnet pricing: a purchase is about 110k (170k when it's the first slot in a new
  256-slot word), `claim` about 65k, and `finalize` about 140-200k for the launch config, plus about
  3-6k for each late slot it steps past above the moment. It stops at the first late slot that's at
  least as far as the closest guess below the moment (nothing beyond can win or tie), so a pile only
  costs gas when no guess below is closer. Glamsterdam prices new state much higher:
  on Sepolia, which already runs it, each extra slot in `buyMany` costs about 118k (229k opening a
  new word). A pile of thousands of late slots (bought between the crossing block and its proof, and
  paid for at full price into the pot) could push `finalize()` past the 16.78M per-transaction gas
  cap. `voidLate` clears them first: a void only clears the slot's bit in the winner search and
  creates no new storage, so it stays a few thousand gas under either pricing, and the site sizes
  each batch from a gas estimate once 1,000 or more are waiting (at worst ~6.3M gas to walk today). `finalize()` has no deadline, so a
  pile delays settlement but can't lock the pot.
- Slither reports no reentrancy, unchecked-call, arbitrary-send or access-control findings. What
  remains is expected: timestamp comparisons (the game is about time, and post-Merge timestamps are
  fixed by the slot clock) and the batch loop in `buyMany`.
- Reviewed nine times by Claude Fable and three times by GPT-6.1 Sol (AI reviewers, Nov 2026), none
  finding critical or high issues.
  The first review's two medium findings (winners had to be submitted inside a 3-day window, so
  co-winners could be left out and a far-off ticket could race the real winner) are fixed by the
  on-chain winner search. The second's (a ticket bought in the crossing block could win a thin market)
  by `voidLate`, along with freezing transfers from the proof to finalization and tighter constructor
  checks. The third's lows: seeds are now refundable when no ticket can win, and the group bound is
  exactly 512. The fourth's medium (a winner's stale Seaport listing became fillable at
  finalization) is fixed by allowing only owner-initiated moves after finalization; its lows by
  `finalize()` skipping late tickets itself (so no void is needed, or can be raced) and by
  `proveCrossingNow()`. The fifth found no medium; its lows and notes led to `NO_PROOF_DELAY`, the
  gas notes above, the escrow note below and a stricter deploy guard. The sixth's: no first proof
  after deadline + `NO_PROOF_DELAY` (so a proof can't race a finalization without one, however many
  slots are empty). The seventh's: voids create no storage (a new slot costs ~111k gas under
  Glamsterdam), and the deploy script can rehearse on Sepolia. GPT-6.1 Sol's: `refundSeed` pays a
  recipient the seeder names, so a seeder that can't receive ETH isn't stuck. The eighth Fable
  review's: no refund to the zero address, and `finalize()` stops walking a late pile once nothing
  beyond it can win (GPT-6.1 Sol's second review found nothing). All with regression tests. **Not audited by a human.**

## Known limitations (v1)

- A crossing block must be proven while it is still in the ~27h history window (8191 blocks).
  Whoever will win wants it proven within that window, but not necessarily at once: every ticket
  bought before the proof is late and its money joins the pot they'll take (so the site stops
  selling as soon as it sees a 200M block, and anyone can close sales with `proveCrossingNow()`
  in any qualifying block). If nobody proves it in time, the
  true first block falls out of the window and the earliest *provable* moment moves to the next
  qualifying block still in it (the gas limit can dip just below the threshold between qualifying
  blocks), so whoever proves first then can pick a block that suits them. A later version could
  accept older blocks through a chain of parent hashes.
- Tickets can still be bought after the crossing block but before anyone proves it (the block's
  builder always can, in the crossing block itself). They can't win, but the pool can't refuse them
  without a proof. A purchase has no expiry, so an honest buy that lands at or after the crossing
  block is late too, and its money stays in the pot (the site stops selling once it sees a 200M
  block, and anyone can close sales inside the crossing block with `proveCrossingNow()`). The pool
  doesn't check `block.gaslimit` on every buy and transfer: the gas limit can dip just below the
  threshold between qualifying blocks, so that check alone wouldn't hold, and a proof does.
- Only tickets bought at or after the crossing block count as late. One bought a few blocks earlier,
  when the gas limit was all but there, still plays. The 7-day minimum horizon and the depth of the
  market are the real defence: such a ticket only wins if nobody guessed within a week of the moment.
- Between the crossing block and its proof (at least one block), tickets still move, so a ticket that
  just lost can be sold into an open offer. If you have open offers as 200M approaches, cancel them.
- The contract hard-codes today's header format and slot clock: the block hash is `keccak256` of
  the RLP header, `gasLimit` is field 9, and slots are 12s. If a fork before settlement changes the
  hashing or the field layout, header proofs stop working; `proveCrossingNow()` still works (it reads
  the block's own gas limit), but only from a qualifying block in which someone calls it, so the
  proven moment may be later than the true one. If a fork changes the slot time, token id = slot no
  longer lines up with real block times.
- `buyMany` costs about 28k gas per extra slot today (about 118k under Glamsterdam's pricing), so a
  few hundred slots fit in one transaction (about a hundred under Glamsterdam); the frontend caps a
  cart at 100.
- Once the mainnet date and gas schedule are announced (typically 4–5 weeks ahead), late buyers can
  guess the moment closely. That is part of the game; the rising price makes those late tickets cost more.
- ETH forced into the contract (e.g. `SELFDESTRUCT`) before the first claim goes to the winners;
  after the first claim it stays in the contract. Also stuck for good, with no admin to recover it:
  ETH forced in when no ticket can win (none sold, or all bought late), a winner's share that is never claimed, rounding
  dust (less than one wei per winner), and the money of late tickets when nobody can win.
- A contract holding a losing ticket (an escrow, a vault) can't hand it back after finalization: the
  transfer rule blocks it. A contract holding an unclaimed winner can move it itself, but nobody it
  approved can.
- The owner-only rule stops stale orders on venues that trade through approvals (Seaport, and most
  others). A venue that *holds* listed tickets in escrow is the ticket's owner, so its own hand-over
  to a buyer still passes after finalization, and the freeze stops its seller from pulling the
  listing between the proof and finalization. Don't list tickets in escrow-type venues; the site
  never does. The same goes for pre-signed intents executed by a smart account (or an EIP-7702
  delegated account) that holds a ticket.
- The constructor keeps configs sane: no zero threshold, price, doubling period or slot length; a
  cap date between the start and the deadline; a genesis no later than the start; a price curve that
  stays in `expWad`'s range; a minimum horizon of at least 24h; a deadline off the slot grid (so, with
  block times on the grid, a slot and the "not before" tickets can't tie); and a season touching at
  most 512 groups of 65,536 slots in the
  season, which keeps the winner search itself (without late slots) around 1.3M gas at most. The
  deploy script also refuses to run once the chain's gas limit is within 1% of the threshold.

## Develop

```sh
forge test                                          # unit, fuzz (1000 runs) and invariant tests
MAINNET_RPC_URL=https://eth.drpc.org forge test     # plus fork tests on real mainnet headers
forge snapshot                                      # gas snapshot (.gas-snapshot)
slither . --filter-paths "lib/|test/|script/"       # static analysis
```

`script/DeployMomentPool.s.sol` deploys the launch config to mainnet (or a local anvil). To rehearse
under Glamsterdam's rules on Sepolia, which is already at 200M, run it with `ALLOW_ANY_CHAIN=true`
a `THRESHOLD` above Sepolia's gas limit, and `GENESIS=1655733600` (Sepolia's beacon genesis) so slot
times line up with its block times.

- **Other fuzzers, same handler:** `test/fuzz/CryticTester.sol` runs the invariant handler under
  Echidna and Medusa, with the same nine properties (`echidna . --contract CryticTester --config
  test/fuzz/echidna.yaml`, `medusa fuzz --config test/fuzz/medusa.json`). Before launch the
  handler ran 27.6M calls under Foundry 1.10 at depth 500, 3.6M under Echidna 2.4 and 3.4M under
  Medusa, each until coverage stopped growing, with nothing broken.
- **Bounded proofs** (`test/proofs/MomentPool.proofs.t.sol`, run with `forge test --symbolic
  --match-test prove_` on Foundry 1.10+): the "not before" count is exact for every set of up to
  four tickets and any moment, and each header field the pool reads decodes back exactly for
  every 64-bit value. The bitmap-search proofs in the same file don't finish yet: Foundry's engine
  runs out of paths or solver queries before covering them, with no counterexample. That search is
  covered instead by a brute-force fuzz test packed around word edges, mutation testing and the
  invariants' brute-force winner check.
- **Differential tests:** `test/HeaderLib.diff.t.sol` decodes real headers from every mainnet fork
  since London and from post-Glamsterdam Sepolia (`test/fixtures/headers.json`, regenerated by
  `frontend/scripts/header-fixtures.ts`) and must match the client's own fields;
  `DIFF=true forge test --ffi --match-path test/MomentPool.diff.t.sol` checks the price curve
  against exact arithmetic (Python `decimal`, 100 digits) within 1e-12.
- **Mutation testing:** `forge test --mutate` (Foundry 1.10) made 1,982 mutants of the contracts.
  `test/MomentPool.gaps.t.sol` kills every one that behaves differently; the 179 left are
  equivalent (e.g. `x == 0` vs `x <= 0` on unsigned values, `|` vs `+` on disjoint bits, or
  decoder changes that only matter for malformed RLP, which can't hash to a real block).
- **Invariant tests** (`test/MomentPool.invariant.t.sol`) drive random sequences of buys, seeds,
  time jumps, proofs, finalization, claims and transfers. They check that the pool always holds exactly what
  came in minus what was paid out, that claims never exceed winners, that sales stop at the
  crossing, that the crossing only moves earlier, that the price never decreases and stays within
  its bounds, that the winners are exactly the closest tickets bought before the moment (by brute
  force over every ticket, with nobody required to void anything), that transfers follow the freeze
  rule (by owners and by approved operators), and that only tickets bought at or after the crossing
  can be voided (and all of them can). Proofs come from headers and from `proveCrossingNow()`.
- **The winner search** is also fuzzed against brute force with slots scattered over the whole
  season (`testFuzz_winnerSearchMatchesBruteForce`), and tested across 256-slot word and
  65,536-slot group boundaries.
- **Fork tests** settle a "gasLimit >= 60M" pool with real block 26,520,819, through the live
  EIP-2935 contract, and run `proveCrossingNow()` against a real block's gas limit. They fork at a
  recent block, so the RPC must serve recent historical state. The fork is 400 blocks after that
  header, so the tests buy their tickets at a time before it (bought after it, they'd be late).
