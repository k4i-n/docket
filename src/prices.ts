export type Tokens = {
  input: number;
  cache_write: number;
  cache_write_1h: number;
  cache_read: number;
  output: number;
};

type Price = { input: number; cacheRead: number; output: number };

const MILLION = 1_000_000;
const CACHE_WRITE_5M = 1.25;
const CACHE_WRITE_1H = 2;
const FAST = 2;

const FABLE_5_2: Price = { input: 8, cacheRead: 0.2, output: 40 };
const FABLE_5_1: Price = { input: 10, cacheRead: 0.25, output: 50 };
const FABLE_5: Price = { input: 10, cacheRead: 1, output: 50 };
const OPUS_5_5: Price = { input: 4, cacheRead: 0.2, output: 20 };
const OPUS_5: Price = { input: 5, cacheRead: 0.5, output: 25 };
const SONNET_5_5: Price = { input: 2, cacheRead: 0.1, output: 10 };
const SONNET_4: Price = { input: 3, cacheRead: 0.3, output: 15 };

// Dollars per million tokens: https://platform.claude.com/docs/en/about-claude/pricing
const PRICES: Record<string, Price> = {
  "claude-fable-5-2": FABLE_5_2,
  "claude-mythos-5-2": FABLE_5_2,
  "claude-fable-5-1": FABLE_5_1,
  "claude-mythos-5-1": FABLE_5_1,
  "claude-fable-5": FABLE_5,
  "claude-mythos-5": FABLE_5,
  "claude-opus-5-6": OPUS_5_5,
  "claude-opus-5-5": OPUS_5_5,
  "claude-opus-5": OPUS_5,
  "claude-opus-4-8": OPUS_5,
  "claude-opus-4-7": OPUS_5,
  "claude-opus-4-6": OPUS_5,
  "claude-opus-4-5": OPUS_5,
  "claude-sonnet-5-6": SONNET_5_5,
  "claude-sonnet-5-5": SONNET_5_5,
  "claude-sonnet-5": { input: 2, cacheRead: 0.2, output: 10 },
  "claude-sonnet-4-6": SONNET_4,
  "claude-sonnet-4-5": SONNET_4,
  "claude-haiku-5-5": { input: 0.1, cacheRead: 0.01, output: 0.5 },
  "claude-haiku-4-5": { input: 1, cacheRead: 0.1, output: 5 },
};

const LONG_PROMPT = 100_000;
const LONG_PRICES: Record<string, Price> = {
  "claude-haiku-5-5": { input: 0.5, cacheRead: 0.05, output: 2.5 },
};

export function modelName(model: string): string {
  return model.replace(/\[[^\]]*\]$/, "").replace(/-\d{8}$/, "");
}

export function priceOf(model: string, t: Tokens, fast: boolean): number | null {
  const name = modelName(model);
  const long = t.input + t.cache_write + t.cache_read > LONG_PROMPT ? LONG_PRICES[name] : undefined;
  const price = long ?? PRICES[name];
  if (price === undefined) return null;
  const written = (t.cache_write - t.cache_write_1h) * CACHE_WRITE_5M + t.cache_write_1h * CACHE_WRITE_1H;
  const dollars =
    ((t.input + written) * price.input + t.cache_read * price.cacheRead + t.output * price.output) / MILLION;
  return fast ? dollars * FAST : dollars;
}
