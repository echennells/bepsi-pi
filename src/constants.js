const { HYPEREVM_PAYMENT_ADDRESS } = require("./env");

const NETWORKS = {
  polygon: {
    implementation: "EVM",
    name: "Polygon",
    // polygon-rpc.com answers 401 without an API key since ~Oct 2026. The listener tries
    // rpcFallbacks in order when the current RPC keeps failing (EVM_RPC_<NAME> overrides).
    rpc: "https://polygon-bor-rpc.publicnode.com",
    rpcFallbacks: ["https://polygon.drpc.org"],
    // Websocket RPCs that push new payments (eth_subscribe); EVM_WSS_<NAME> overrides.
    wss: ["wss://polygon-bor-rpc.publicnode.com", "wss://polygon.drpc.org"],
    stablecoins: [
      {
        symbol: "USDC",
        decimals: 6,
        address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
      },
      {
        symbol: "USDC.e",
        decimals: 6,
        address: "0x2791bca1f2de4661ed88a30c99a7a9449aa84174",
      },
    ],
  },
  base: {
    implementation: "EVM",
    name: "Base",
    // mainnet.base.org rate-limits eth_getLogs (429).
    rpc: "https://base-rpc.publicnode.com",
    rpcFallbacks: ["https://mainnet.base.org", "https://base.drpc.org"],
    wss: ["wss://base-rpc.publicnode.com", "wss://base.drpc.org"],
    stablecoins: [
      {
        symbol: "USDC",
        decimals: 6,
        address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      },
    ],
  },
  arbitrum: {
    implementation: "EVM",
    name: "Arbitrum",
    rpc: "https://arb1.arbitrum.io/rpc",
    rpcFallbacks: ["https://arbitrum.drpc.org"],
    // arb1.arbitrum.io has no websocket.
    wss: ["wss://arbitrum-one-rpc.publicnode.com", "wss://arbitrum.drpc.org"],
    stablecoins: [
      {
        symbol: "USDC.e",
        decimals: 6,
        address: "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8",
      },
      {
        symbol: "USDC",
        decimals: 6,
        address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
      },
    ],
  },
  optimism: {
    implementation: "EVM",
    name: "Optimism",
    // Ankr's endpoint requires an API key now.
    rpc: "https://mainnet.optimism.io",
    rpcFallbacks: ["https://optimism-rpc.publicnode.com"],
    wss: ["wss://optimism-rpc.publicnode.com", "wss://optimism.drpc.org"],
    stablecoins: [
      {
        symbol: "USDC",
        decimals: 6,
        address: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
      },
    ],
  },
  hyperevm: {
    implementation: "EVM",
    name: "Hyperliquid",
    rpc: "https://rpc.hyperliquid.xyz/evm",
    // On 2026-12-10 rpc.hyperliquid.xyz answered every eth_getLogs with "rate limited" for
    // 6+ hours (from DCTRL and from Tor alike) while eth_blockNumber still worked, and with no
    // backup the poll was down. dRPC's free plan caps eth_getLogs at 100 blocks (the range
    // shrinks to fit); Hypurrscan answers but slowly (~17 s per call), so it goes last.
    rpcFallbacks: ["https://hyperliquid.drpc.org", "https://rpc.hypurrscan.io"],
    // rpc.hyperliquid.xyz has no websocket.
    wss: ["wss://hyperliquid.drpc.org"],
    paymentAddress: HYPEREVM_PAYMENT_ADDRESS,
    stablecoins: [
      {
        symbol: "USDC",
        decimals: 6,
        address: "0xb88339CB7199b77E23DB6E890353E22632Ba630f",
      },
      {
        symbol: "USDT0",
        decimals: 6,
        address: "0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb",
      },
      {
        symbol: "BESPI",
        decimals: 18,
        address: "0xDF400dFcd64590703C7A647141e1a30BE31F8888",
      },
    ],
  },
  citrea: {
    implementation: "EVM",
    name: "Citrea",
    // Polled only: Citrea's RPC answers eth_subscribe with "Method not found".
    rpc: "https://rpc.mainnet.citrea.xyz",
    paymentAddress: "0xD5184c0d23f7551DB7c8c4a3a3c5F1685059A09c",
    stablecoins: [
      {
        symbol: "ctUSD",
        decimals: 6,
        address: "0x8D82c4E3c936C7B5724A382a9c5a4E6Eb7aB6d5D",
      },
      {
        symbol: "BEPSI",
        decimals: 18,
        address: "0x5BB078C8aC361be88A27195307138A678562D281",
      },
    ],
  },
  solana: {
    implementation: "SVM",
    name: "Solana",
    rpc: "https://api.mainnet-beta.solana.com",
    rpcSubscriptions: "wss://api.mainnet-beta.solana.com",
    stablecoins: [
      {
        symbol: "USDC",
        decimals: 6,
        address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      },
    ],
  },
};

// Selection to pin
// [4, 5, 6, 12, 13, 16, 9]
const VENDOR_SELECTION_TO_PIN_MAPPING = {
  1: 516,
  2: 517,
  3: 518,
  4: 524,
  5: 525,
  6: 528,
};

module.exports = {
  NETWORKS,
  VENDOR_SELECTION_TO_PIN_MAPPING,
};
