// Injected-wallet support: EIP-6963 discovery (lists every installed wallet) with a window.ethereum fallback.
import type { Address, EIP1193Provider } from "viem";

export type WalletInfo = { uuid: string; name: string; icon: string; rdns: string };
export type Wallet = { info: WalletInfo; provider: EIP1193Provider };

const found: Wallet[] = [];
let onFound: () => void = () => {};

export function discover(onChange: () => void) {
  onFound = onChange;
  window.addEventListener("eip6963:announceProvider", (e: Event) => {
    const detail = (e as CustomEvent<Wallet>).detail;
    if (detail?.info?.uuid && !found.some((w) => w.info.uuid === detail.info.uuid)) {
      found.push(detail);
      onFound();
    }
  });
  window.dispatchEvent(new Event("eip6963:requestProvider"));
}

export function wallets(): Wallet[] {
  if (found.length) return found;
  const legacy = (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
  return legacy ? [{ info: { uuid: "injected", name: "Browser wallet", icon: "", rdns: "" }, provider: legacy }] : [];
}

export async function connect(provider: EIP1193Provider): Promise<{ account: Address; chainId: number }> {
  const [account] = (await provider.request({ method: "eth_requestAccounts" })) as Address[];
  const chainId = Number(await provider.request({ method: "eth_chainId" }));
  return { account, chainId };
}

export async function switchChain(provider: EIP1193Provider, chainId: number) {
  await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: `0x${chainId.toString(16)}` }] });
}

export function listen(
  provider: EIP1193Provider,
  handlers: { accounts: (a: Address[]) => void; chain: (id: number) => void },
) {
  provider.on("accountsChanged", (a: unknown) => handlers.accounts(a as Address[]));
  provider.on("chainChanged", (id: unknown) => handlers.chain(Number(id)));
}
