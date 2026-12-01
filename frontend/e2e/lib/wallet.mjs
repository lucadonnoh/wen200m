// A mock EIP-6963 wallet. The page side is a thin EIP-1193 provider; every request goes through a
// Playwright binding to this Node object, which:
// - answers accounts / chain id / chain switching itself, like a real wallet;
// - forwards reads and eth_sendTransaction to anvil (the dev accounts are unlocked there);
// - logs every request, so a test can check exactly what the page asked the user to sign;
// - refuses what a real wallet would: a `from` that isn't the selected account, a transaction while on
//   another chain, any signature request (the site promises none);
// - can be told to reject the next transaction, refuse a chain switch, switch accounts, or have the
//   user "cancel" a pending transaction by replacing it (same nonce, 0 ETH to self).
import { rpc } from "./chain.mjs";

const PAGE_SIDE = () => {
  const listeners = {};
  window.__walletEmit = (ev, arg) => (listeners[ev] || []).forEach((f) => { try { f(arg); } catch (e) { console.error(e); } });
  const provider = {
    async request({ method, params }) {
      const r = await window.__walletRequest({ method, params: params ?? [] });
      if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code, data: r.error.data });
      return r.result;
    },
    on(ev, f) { (listeners[ev] ||= []).push(f); return provider; },
    removeListener(ev, f) { listeners[ev] = (listeners[ev] || []).filter((g) => g !== f); return provider; },
  };
  const icon = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="5" fill="#333"/></svg>');
  const info = Object.freeze({ uuid: "e2e-mock-wallet", name: "E2E Wallet", icon, rdns: "test.e2e.wallet" });
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
};

const hex = (n) => `0x${n.toString(16)}`;
const err = (code, message) => ({ error: { code, message } });

export class MockWallet {
  constructor(account, { chainId = 31337 } = {}) {
    this.account = account;
    this.chainId = chainId;
    this.connected = false;
    this.log = []; // { method, params, at, result?, error? }
    this.rejectNext = 0;
    this.refuseSwitch = false;
    this.onSend = null; // async (tx) => void | { replace: true } ; runs before forwarding
    this.cancelNext = false; // the user "cancels" the next tx in the wallet: replaced by a 0-ETH self-send
    this.pages = new Set();
  }

  async attach(context) {
    await context.exposeBinding("__walletRequest", (source, payload) => this.handle(payload, source.page));
    await context.addInitScript(PAGE_SIDE);
    context.on("page", (p) => this.pages.add(p));
  }

  sent() {
    return this.log.filter((e) => e.method === "eth_sendTransaction");
  }

  async emit(event, arg) {
    for (const p of this.pages) if (!p.isClosed()) await p.evaluate(([e, a]) => window.__walletEmit(e, a), [event, arg]).catch(() => {});
  }

  async switchAccount(account) {
    this.account = account;
    await this.emit("accountsChanged", [account]);
  }

  async handle({ method, params }) {
    const entry = { method, params, at: Date.now() };
    this.log.push(entry);
    const r = await this.dispatch(method, params).catch((e) => err(e.code ?? -32603, e.message));
    Object.assign(entry, r);
    return r;
  }

  async dispatch(method, params) {
    switch (method) {
      case "eth_requestAccounts":
        this.connected = true;
        return { result: [this.account] };
      case "eth_accounts":
        return { result: this.connected ? [this.account] : [] };
      case "eth_chainId":
        return { result: hex(this.chainId) };
      case "net_version":
        return { result: String(this.chainId) };
      case "wallet_switchEthereumChain": {
        if (this.refuseSwitch) return err(4001, "User rejected the request.");
        const id = Number(params[0].chainId);
        if (id !== 31337 && id !== 1) return err(4902, "Unrecognized chain ID.");
        this.chainId = id;
        await this.emit("chainChanged", hex(id));
        return { result: null };
      }
      case "personal_sign":
      case "eth_sign":
      case "eth_signTypedData":
      case "eth_signTypedData_v3":
      case "eth_signTypedData_v4":
        return err(4200, `E2E wallet refuses ${method}: the site should never ask for a signature`);
      case "eth_sendTransaction":
        return this.sendTransaction(params[0]);
      default:
        // Reads: a real wallet answers them from its own node, on its own chain.
        if (this.chainId !== 31337) return err(-32603, `E2E wallet is on chain ${this.chainId}; refusing to read ${method} from the fork`);
        return { result: await rpc(method, params) };
    }
  }

  async sendTransaction(tx) {
    if (!this.connected) return err(4100, "Not connected.");
    if (!tx.from || tx.from.toLowerCase() !== this.account.toLowerCase()) return err(4100, `from ${tx.from} is not the selected account ${this.account}`);
    if (this.chainId !== 31337) return err(-32603, `wallet is on chain ${this.chainId}, not the fork`);
    if (this.rejectNext > 0) {
      this.rejectNext--;
      return err(4001, "User rejected the request.");
    }
    if (this.onSend) await this.onSend(tx);
    if (this.cancelNext) {
      this.cancelNext = false;
      return { result: await this.sendThenCancel(tx) };
    }
    return { result: await rpc("eth_sendTransaction", [tx]) };
  }

  /** Sends the tx without mining it, hands its hash back, then (like a user pressing "Cancel" in
   *  MetaMask) replaces it with a 0-ETH transfer to self at the same nonce and a higher fee, and mines. */
  async sendThenCancel(tx) {
    await rpc("evm_setAutomine", [false]);
    const nonce = await rpc("eth_getTransactionCount", [this.account, "pending"]);
    const hash = await rpc("eth_sendTransaction", [{ ...tx, nonce, maxFeePerGas: hex(30n * 10n ** 9n), maxPriorityFeePerGas: hex(10n ** 9n) }]);
    setTimeout(async () => {
      try {
        await rpc("eth_sendTransaction", [{ from: this.account, to: this.account, value: "0x0", nonce, maxFeePerGas: hex(60n * 10n ** 9n), maxPriorityFeePerGas: hex(5n * 10n ** 9n) }]);
        await rpc("evm_mine", []);
      } finally {
        await rpc("evm_setAutomine", [true]);
      }
    }, 2500);
    this.cancelled = hash;
    return hash;
  }
}
