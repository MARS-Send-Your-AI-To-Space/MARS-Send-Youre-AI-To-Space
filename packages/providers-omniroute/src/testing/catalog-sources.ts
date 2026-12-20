export const FIXTURE_BUDGETS = `// fixture
import type { FreeModelBudget } from "./freeModelCatalog.ts";

export const FREE_CATALOG_CURATED_AT = "2026-10-19";

export const FREE_MODEL_BUDGETS: FreeModelBudget[] = [
  { provider: "goodapi", modelId: "clean-1", displayName: "Clean \\"One\\"", monthlyTokens: 3000000, creditTokens: 0, freeType: "recurring-daily", poolKey: "goodapi", tos: "ok" },
  { provider: "goodapi", modelId: "clean-2", displayName: "Clean Two", monthlyTokens: 0, creditTokens: 1_000_000, freeType: "one-time-initial", poolKey: "goodapi", tos: "ok", hardStopGuaranteed: true },
  { provider: "cautious", modelId: "c-1", displayName: "Caution", monthlyTokens: 500000, creditTokens: 0, freeType: "recurring-monthly", poolKey: null, tos: "caution", trainsOnPrompts: true },
  { provider: "chatgpt-web", modelId: "gpt-x", displayName: "ChatGPT Web", monthlyTokens: 0, creditTokens: 0, freeType: "recurring-uncapped", poolKey: "chatgpt-web", tos: "ok" },
  { provider: "duckduckgo-web", modelId: "ddg", displayName: "DDG", monthlyTokens: 0, creditTokens: 0, freeType: "keyless", poolKey: "duckduckgo-web", tos: "avoid" },
  { provider: "overridden", modelId: "o-1", displayName: "Overridden", monthlyTokens: 1000, creditTokens: 0, freeType: "recurring-daily", poolKey: "overridden", tos: "ok" },
  { provider: "gone", modelId: "old", displayName: "Gone", monthlyTokens: 0, creditTokens: 0, freeType: "discontinued", poolKey: null, tos: "ok" },
  { provider: "gated", modelId: "g-1", displayName: "Gated", monthlyTokens: 100, creditTokens: 0, freeType: "recurring-daily", poolKey: null, tos: "unknown", eligibilityGate: "regional-identity" },
];
`;

export const FIXTURE_TIERS = `
export type TosVerdict = "ok" | "caution" | "ambiguous" | "avoid" | "unknown";
export const FREE_TIER_BUDGETS: Record<string, number> = { goodapi: 3_000_000 };
export const FREE_TIER_TOS: Record<string, TosVerdict> = {
  "duckduckgo-web": "avoid",
  overridden: "avoid", // provider-level override
};
`;

export const FIXTURE_WEB_COOKIE = `
export const WEB_COOKIE_PROVIDERS = {
  "chatgpt-web": {
    name: "ChatGPT Web",
    notice: { text: "Paste storage state" },
  },
  "claude-web": {
    name: "Claude Web",
  },
};
`;

export const FIXTURE_NO_AUTH = `
export const NO_AUTH_PROVIDERS = {
  "duckduckgo-web": {
    name: "DuckDuckGo",
    browserBacked: true,
  },
  "cloudflare-playground": {
    name: "Cloudflare Playground",
    browserBacked: true,
  },
  aihorde: {
    name: "AI Horde",
  },
};
`;

export const FIXTURE_SOURCES = {
  budgets: FIXTURE_BUDGETS,
  tiers: FIXTURE_TIERS,
  webCookie: FIXTURE_WEB_COOKIE,
  noAuth: FIXTURE_NO_AUTH,
};
