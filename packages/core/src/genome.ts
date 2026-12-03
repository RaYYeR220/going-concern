/** A genome is the full set of choices that makes one agent-business different from another. */
export type Species = "merchant" | "maker";

export interface MerchantGenome {
  species: "merchant";
  /** upstream model the agent resells */
  upstream: "telnyx/llama-3.3-70b" | "blockrun/gpt-4o-mini";
  /** price per call, USDC micros (1e-6) */
  priceMicros: number;
  /** max output tokens sold per call */
  maxTokens: number;
  /** how the agent reacts to demand: multiplicative step applied at each pricing review */
  priceStep: number;
  /** fraction of balance held back as runway before any discretionary spend */
  reserveRatio: number;
  /** system persona the merchant sells (its "product") */
  product: "general" | "hedera-explainer" | "defi-brief";
}

export interface MakerGenome {
  species: "maker";
  /** total range width around mid price, basis points */
  widthBps: number;
  /** rebalance when price leaves the inner (1 - triggerFrac) of the range */
  rebalanceTriggerFrac: number;
  /** realised-vol lookback, hours */
  volLookbackHours: number;
  /** multiplier on realised vol when choosing width (AI can override within bounds) */
  volMultiplier: number;
  /** fraction of capital deployed into the position */
  deployFrac: number;
}

export type Genome = MerchantGenome | MakerGenome;

export interface AgentIdentity {
  label: string; // ENS label under the fleet name
  generation: number;
  parent: string | null; // parent label
  species: Species;
  evmAddress: `0x${string}`; // same key on Hedera (alias), Base and Ethereum
  hederaAccountId: string; // 0.0.x
  booksTopicId: string; // 0.0.x HCS topic
}
