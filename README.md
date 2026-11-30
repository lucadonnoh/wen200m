# wen 200M?

> When will Ethereum mainnet first produce a block with a gas limit of at least 200,000,000?

`MomentPool` is a pool for guessing a moment. A ticket is an NFT holding one guess: an exact UTC
timestamp. All ticket money goes into one pot, and **the guess closest to the real moment takes it**.
There is no oracle, admin, upgrade path or market maker. The moment is proven with block headers
that the contract checks against Ethereum's own block hashes.

## Rules (launch config, `script/DeployMomentPool.s.sol`)

| | |
|---|---|
| Ticket | one **beacon slot**, which is one exact block time (mainnet: every 12s). The ERC-721 token id *is* the slot number, and each slot can be bought only once: if yours gets hot, people have to buy it from you |
| Price | `0.0005 ETH` at launch. It doubles every 7 days, rising a little every block, until **Jan 30, 2027**, then stays flat (about `0.19 ETH`, 380x, if launched Dec 1). Send a bit more than `price()`, and the excess is refunded |
| Guess range | slots at least **7 days after you buy** and before the deadline (**Aug 31, 2027** 00:00 UTC) |
| "Not before Aug 31" ticket | the one shared option (`buyLater`, token ids from `LATER_BASE` = 2^64). Its guess is the deadline, so it wins if 200M isn't reached before Aug 31, 2027, or if it's simply the closest guess. Every holder wins together and splits the pot |
| The moment | timestamp of the first block with `gasLimit >= 200,000,000`, capped at the deadline |
| Winner | the slot closest to the moment, either side. A tie only happens with two slots equally far away, one on each side; they split the pot |
| Jackpot | anyone can `seed()` extra ETH. It is refunded only if no tickets are ever sold |

## Lifecycle

1. **Open.** `buy(slot)` / `buyMany(slots)` / `buyLater()`. `buyMany` skips (and refunds) slots
   someone already owns, so one front-run slot can't sink a batch; any other bad slot reverts it.
   `isTaken(slot)` and `slotTime(slot)` help front ends.
2. **Crossing.** Anyone calls `proveCrossing(rlpHeader)` with a qualifying header from before the
   deadline. Sales stop, and tickets stop moving until finalization. Until someone finalizes (allowed
   24h after the first proof), anyone can submit an **earlier** qualifying header, and the earliest one
   is used. Tickets bought at or after the proven block were bought when the moment was already on
   chain: anyone can `voidLate` them before finalization (the site does it), so they can't win, and
   their money stays in the pot.
3. **Finalize.** After that 24h, anyone calls `finalize()`. If no crossing is proven, it finalizes at
   deadline + 24h, and the deadline counts as the moment. Finalizing also **finds the winners on-chain**:
   every bought slot is recorded in a two-level bitmap (a bit per slot, plus a summary bit per 256
   slots), so the closest bought slot on each side of the moment is found in a few dozen storage reads
   however far away it is. The winners are that slot (or two equally close ones), or every "not
   before" ticket if they're closer. Nobody has to submit anything, so no winner can be missed or raced.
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
the deadline, without one); then nothing moves until finalization; after it only unclaimed winners do.**
So a ticket that just lost can't be sold into a stale offer, and a spent or losing one can't be sold on
any marketplace (the transfer reverts). `test/MomentPool.seaport.t.sol` runs listing, buying,
cancelling, a WETH offer and that rule against the real Seaport and WETH on a mainnet fork.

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
- Gas: a purchase is about 110k (170k when it's the first slot in a new 256-slot word),
  `finalize` at most about 200k, `claim` about 65k.
- Slither reports no reentrancy, unchecked-call, arbitrary-send or access-control findings. What
  remains is expected: timestamp comparisons (the game is about time, and post-Merge timestamps are
  fixed by the slot clock) and the batch loop in `buyMany`.
- Reviewed twice by AI reviewers (Claude Fable, Nov 2026), neither finding critical or high issues.
  The first review's two medium findings (winners had to be submitted inside a 3-day window, so
  co-winners could be left out and a far-off ticket could race the real winner) are fixed by the
  on-chain winner search. The second's (a ticket bought in the crossing block could win a thin market)
  by `voidLate`, along with freezing transfers from the proof to finalization and tighter constructor
  checks. All with regression tests. **Not audited by a human.**

## Known limitations (v1)

- A crossing block must be proven while it is still in the ~27h history window (8191 blocks).
  Ticket holders near the moment have every reason to prove it immediately. If nobody does, the
  true first block falls out of the window and the earliest *provable* moment drifts later by 12s
  per block, so whoever proves first then can pick a block that suits them. A later version could
  accept older blocks through a chain of parent hashes.
- Tickets can still be bought after the crossing block but before anyone proves it (the block's
  builder always can). Those guesses are at least 7 days later than the moment, which in a thin market
  could still be the closest; so they're voidable (`voidLate`) until finalization. If nobody voids one
  in time, it counts.
- The contract hard-codes today's header format and slot clock: the block hash is `keccak256` of
  the RLP header, `gasLimit` is field 9, and slots are 12s. If a fork before settlement changes the
  hashing or the field layout, crossings become unprovable and "not before" wins by default. If it
  changes the slot time, token id = slot no longer lines up with real block times.
- `buyMany` costs about 28k gas per extra slot, so a few hundred slots fit in one transaction; the
  frontend caps a cart at 100.
- Once the mainnet date and gas schedule are announced (typically 4–5 weeks ahead), late buyers can
  guess the moment closely. That is part of the game; the rising price makes those late tickets cost more.
- ETH forced into the contract (e.g. `SELFDESTRUCT`) before the first claim goes to the winners;
  after the first claim it stays in the contract. Also stuck for good, with no admin to recover it:
  ETH forced in when no tickets were ever sold, a winner's share that is never claimed, and rounding
  dust (less than one wei per winner).
- A contract holding a losing ticket (an escrow, a vault) can't hand it back after finalization: the
  transfer rule blocks it.
- The constructor keeps configs sane: a minimum horizon of at least 24h, a deadline off the slot grid
  (so a slot and the "not before" tickets can never tie), and at most 512 × 65,536 slots in the
  season, which keeps `finalize()` far below the block gas limit.

## Develop

```sh
forge test                                          # unit, fuzz (1000 runs) and invariant tests
MAINNET_RPC_URL=https://eth.drpc.org forge test     # plus fork tests on real mainnet headers
forge snapshot                                      # gas snapshot (.gas-snapshot)
slither . --filter-paths "lib/|test/|script/"       # static analysis
```

- **Invariant tests** (`test/MomentPool.invariant.t.sol`) drive random sequences of buys, seeds,
  time jumps, proofs, finalization, claims and transfers. They check that the pool always holds exactly what
  came in minus what was paid out, that claims never exceed winners, that sales stop at the
  crossing, that the crossing only moves earlier, that the price never decreases and stays within
  its bounds, that the winners are exactly the closest tickets that weren't voided (by brute force
  over every ticket), that transfers follow the freeze rule, and that only tickets bought at or after
  the crossing can be voided (and all of them can).
- **The winner search** is also fuzzed against brute force with slots scattered over the whole
  season (`testFuzz_winnerSearchMatchesBruteForce`), and tested across 256-slot word and
  65,536-slot group boundaries.
- **Fork tests** settle a "gasLimit >= 60M" pool with real block 26,520,819, through the live
  EIP-2935 contract. They fork at a recent block, so the RPC must serve recent historical state.
