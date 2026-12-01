// Wallets, found the way gwei-names finds them: EIP-6963 announcements first (every installed wallet,
// with its own name and icon), then legacy injected providers, then WalletConnect for phones and
// other devices (loaded only when picked).
import { type Address, type EIP1193Provider, isAddress } from "viem";

export type WalletInfo = { uuid: string; name: string; icon: string; rdns: string };
/** `key` is stable across sessions (EIP-6963 uuids are not), so a wallet can be remembered.
 *  `provider` is null for WalletConnect, which is created on demand. */
export type Wallet = { key: string; info: WalletInfo; emoji: string; provider: EIP1193Provider | null };

const announced: { info: WalletInfo; provider: EIP1193Provider }[] = [];

export function discover(onChange: () => void) {
  window.addEventListener("eip6963:announceProvider", (e: Event) => {
    const detail = (e as CustomEvent<{ info: WalletInfo; provider: EIP1193Provider }>).detail;
    if (detail?.info?.uuid && !announced.some((w) => w.info.uuid === detail.info.uuid)) {
      announced.push(detail);
      onChange();
    }
  });
  window.dispatchEvent(new Event("eip6963:requestProvider"));
}

/** Asks wallets to announce themselves again, and gives late ones a moment. */
export function rediscover(ms = 250): Promise<void> {
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  return new Promise((done) => setTimeout(done, ms));
}

type Injected = EIP1193Provider & {
  isMetaMask?: boolean;
  isCoinbaseWallet?: boolean;
  isRabby?: boolean;
  isRainbow?: boolean;
  providers?: Injected[];
};
// Rabby and others also set isMetaMask, so the more specific flags go first.
const legacyName = (p: Injected) =>
  p.isRabby ? "Rabby" : p.isRainbow ? "Rainbow" : p.isCoinbaseWallet ? "Coinbase" : p.isMetaMask ? "MetaMask" : null;
const safeIcon = (icon: string) => (icon.startsWith("data:image/") || icon.startsWith("https://") ? icon : "");
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9.]+/g, "-");

export function wallets(withWalletConnect: boolean): Wallet[] {
  const list: Wallet[] = [];
  const seen = new Set<string>();
  for (const { info, provider } of announced) {
    const name = info.name || "Unknown wallet";
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    list.push({ key: `6963-${slug(info.rdns || name)}`, info: { ...info, name, icon: safeIcon(info.icon ?? "") }, emoji: "🔌", provider });
  }
  const eth = (window as unknown as { ethereum?: Injected }).ethereum;
  if (eth) {
    (eth.providers?.length ? eth.providers : [eth]).forEach((p, i) => {
      const name = legacyName(p);
      if (!name || seen.has(name.toLowerCase())) return;
      seen.add(name.toLowerCase());
      list.push({ key: `injected-${slug(name)}`, info: { uuid: `injected-${i}`, name, icon: "", rdns: "" }, emoji: "🔗", provider: p });
    });
    if (!list.length) list.push({ key: "injected", info: { uuid: "injected", name: "Browser wallet", icon: "", rdns: "" }, emoji: "🔗", provider: eth });
  }
  if (withWalletConnect) {
    list.push({ key: "walletconnect", info: { uuid: "walletconnect", name: "WalletConnect", icon: "", rdns: "" }, emoji: "📱", provider: null });
  }
  return list;
}

// The same WalletConnect build gwei-names loads, pinned by its hash.
const WC_SRC = "https://cdn.jsdelivr.net/npm/@walletconnect/ethereum-provider@2.10.0/dist/index.umd.js";
const WC_SRI = "sha384-ACTo60vL1/AfeYkCCXRvB1G0ugjHF0/SHU9YN7e4/KH/mitAIYpLcw5PKXW/+ekM";
type WcProvider = EIP1193Provider & { enable(): Promise<Address[]>; disconnect(): Promise<void>; session?: unknown };
type WcModule = { init(opts: unknown): Promise<WcProvider> };
let wcScript: Promise<WcModule> | null = null;

function loadWalletConnect(): Promise<WcModule> {
  wcScript ??= new Promise<WcModule>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = WC_SRC;
    s.integrity = WC_SRI;
    s.crossOrigin = "anonymous";
    s.async = true;
    s.onload = () => {
      const mod = (globalThis as Record<string, unknown>)["@walletconnect/ethereum-provider"] as { EthereumProvider?: WcModule } | undefined;
      if (mod?.EthereumProvider) resolve(mod.EthereumProvider);
      else {
        wcScript = null;
        reject(new Error("WalletConnect didn't load. Try again."));
      }
    };
    s.onerror = () => {
      wcScript = null;
      reject(new Error("WalletConnect didn't load. Check your connection and try again."));
    };
    document.head.append(s);
  });
  return wcScript;
}

export type WalletConnectOptions = { projectId: string; chainId: number; rpcUrl: string; name: string; description: string };

/** A WalletConnect provider. With `restore`, only an existing session (no QR code); null if none. */
export async function walletConnect(o: WalletConnectOptions, restore = false): Promise<WcProvider | null> {
  const EthereumProvider = await loadWalletConnect();
  const provider = await EthereumProvider.init({
    projectId: o.projectId,
    chains: [o.chainId],
    showQrModal: true,
    rpcMap: { [o.chainId]: o.rpcUrl },
    metadata: { name: o.name, description: o.description, url: window.location.origin, icons: [] },
  });
  if (restore) return provider.session ? provider : null;
  await provider.enable();
  return provider;
}

export async function connect(provider: EIP1193Provider): Promise<{ account: Address; chainId: number }> {
  const [account] = (await provider.request({ method: "eth_requestAccounts" })) as Address[];
  if (!account || !isAddress(account)) throw new Error("The wallet didn't share an account.");
  const chainId = Number(await provider.request({ method: "eth_chainId" }));
  return { account, chainId };
}

/** The accounts a wallet already shares with this site, without asking (no popup). */
export async function authorized(provider: EIP1193Provider): Promise<{ account: Address; chainId: number } | null> {
  const [account] = (await provider.request({ method: "eth_accounts" })) as Address[];
  if (!account || !isAddress(account)) return null;
  return { account, chainId: Number(await provider.request({ method: "eth_chainId" })) };
}

export async function switchChain(provider: EIP1193Provider, chainId: number) {
  await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: `0x${chainId.toString(16)}` }] });
}

/** Follows account and chain changes; returns a function that stops. */
export function listen(
  provider: EIP1193Provider,
  handlers: { accounts: (a: Address[]) => void; chain: (id: number) => void; disconnect?: () => void },
): () => void {
  const accounts = (a: unknown) => handlers.accounts(a as Address[]);
  const chain = (id: unknown) => handlers.chain(Number(id));
  const gone = () => handlers.disconnect?.();
  provider.on("accountsChanged", accounts);
  provider.on("chainChanged", chain);
  if (handlers.disconnect) provider.on("disconnect", gone);
  return () => {
    provider.removeListener("accountsChanged", accounts);
    provider.removeListener("chainChanged", chain);
    if (handlers.disconnect) provider.removeListener("disconnect", gone);
  };
}
