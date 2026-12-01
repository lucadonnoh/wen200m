import { BaseError, ContractFunctionRevertedError, InsufficientFundsError, UserRejectedRequestError } from "viem";

/** Human-readable messages for every custom error the pool can revert with. */
const MESSAGES: Record<string, string> = {
  SalesClosed: "Ticket sales are closed: the 200M block has already been proven.",
  EmptyBatch: "Pick at least one guess.",
  GuessTooSoon: "Your guess must be at least 7 days from now.",
  GuessAfterDeadline: "That's past the last allowed date. Pick the “not before” option instead.",
  Underpaid: "The price rose while you were confirming. Try again.",
  AlreadyFinalized: "The pool is already finalized.",
  BelowThreshold: "That block's gas limit is below 200M.",
  BeforeStart: "That block is from before the pool started.",
  AfterDeadline: "That block is after the deadline, so it can't change the result.",
  NoEther: "Don't send ETH with this. It only moves the ticket.",
  NotEarlier: "That block, or an earlier one, has already been proven.",
  NotFinalizable: "Too early to finalize. The 24-hour proof window hasn't ended.",
  NotFinalized: "The pool isn't finalized yet.",
  NoSuchTicket: "That ticket doesn't exist.",
  NotWinner: "This ticket isn't a winner.",
  NotOwner: "Only the ticket's current owner can claim it.",
  AlreadyClaimed: "This ticket has already been claimed.",
  NothingToRefund: "There's nothing to refund.",
  NotCanonical: "That header doesn't match the chain. Refresh and try again.",
  OutOfWindow: "That block can't be proven right now: it's either the newest block (try again in a few seconds) or more than ~27 hours old.",
  ProofWindowClosed: "Too late to prove: 30 hours after the deadline, the pool settles without a proof.",
  BadRlp: "That block header couldn't be decoded.",
  Reentrancy: "Blocked: the pool is busy with another call.",
  SlotTaken: "Someone just bought this slot. Pick another one, or buy it from them.",
  NotTransferable: "Tickets can't change hands between the 200M proof and finalization. After that, only an unclaimed winner can, sent by its owner directly (not through a marketplace).",
  NoCrossing: "Nothing to void: no 200M block has been proven yet.",
  NotLate: "That ticket was bought before the 200M block, so it stays in the game.",
  InvalidTime: "That order has expired.",
  OrderIsCancelled: "That order was cancelled.",
  OrderAlreadyFilled: "Someone already took that order.",
  InsufficientNativeTokensSupplied: "Send the full price.",
  TokenTransferGenericFailure: "The order is no longer backed: the ticket or the WETH has moved.",
};

export function explain(e: unknown): string {
  if (e instanceof BaseError) {
    if (e.walk((x) => x instanceof UserRejectedRequestError)) return "You rejected the request in your wallet.";
    if (e.walk((x) => x instanceof InsufficientFundsError)) return "Not enough ETH for the ticket plus gas.";
    const revert = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    const name = revert?.data?.errorName;
    if (name) return MESSAGES[name] ?? `The contract rejected this (${name}).`;
    return e.shortMessage;
  }
  if (e instanceof Error) return e.message;
  return "Something went wrong. Try again.";
}
