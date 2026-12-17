// Reading a receipt with Claude: the photo or PDF goes to the Claude API,
// which answers in a fixed JSON shape (structured outputs). Every value is
// then checked here before it reaches the form, and the employee checks the
// form before adding the expense. On when ANTHROPIC_API_KEY is set.

import Anthropic from "@anthropic-ai/sdk";
import { CATEGORIES, HIGH_COST_MARKETS, MAX_CLAIM_CENTS, parseMoney } from "../public/assets/shared.js";

export const SCAN_MODEL = "claude-opus-5-5";

// Brand pull-through is the rep's call (it needs a state), so a scan never picks it.
const CATEGORY_IDS = CATEGORIES.filter((c) => !c.brand).map((c) => c.id);

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["isReceipt", "merchant", "date", "total", "currency", "category", "nights", "highCostMarket"],
  properties: {
    isReceipt: { type: "boolean", description: "False if this isn't a receipt, invoice or booking confirmation." },
    merchant: { type: "string", description: "The business name as a person would say it, e.g. \"Delta\", \"Bern's Steak House\". Empty if unreadable." },
    date: { type: "string", description: "Date of the purchase or stay start, YYYY-MM-DD. Empty if unreadable." },
    total: { type: "string", description: "The final amount paid, including tax and tip, digits only like 123.45. Empty if unreadable." },
    currency: { type: "string", description: "ISO currency code of the total, e.g. USD." },
    category: { type: "string", enum: [...CATEGORY_IDS, ""], description: "Best-fitting expense category, or empty if unsure." },
    nights: { type: "integer", description: "For hotel receipts, the number of nights; otherwise 0." },
    highCostMarket: { type: "boolean", description: `True if the receipt is from ${HIGH_COST_MARKETS}.` },
  },
};

const SYSTEM = `You read expense receipts for Tropical Distillery's expense app and return their details.

Categories:
- airfare: flights, airline fees, seat and bag fees
- lodging: hotels and other overnight stays
- travel-meals: meals while travelling for work, alone or with colleagues
- ground-transportation: rideshare, taxi, rental car, fuel, parking, tolls, trains within a trip
- account-support: meals, drinks or entertainment with a bar, restaurant or retail account's staff or buyers (a bar or restaurant tab with several people is usually this)
- other-travel: anything else spent while travelling

Use the final total actually paid (after tax and any tip written on the receipt), not a subtotal. If a handwritten tip and total appear, use the handwritten total. Leave a field empty rather than guess.`;

export function createScanner({ apiKey = "", client = null } = {}) {
  const api = client ?? (apiKey ? new Anthropic({ apiKey, timeout: 60_000, maxRetries: 1 }) : null);

  /** { bytes, type, today } → { fields, notes } with only values that pass the checks. */
  async function scan({ bytes, type, today }) {
    const media =
      type === "application/pdf"
        ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: bytes.toString("base64") } }
        : { type: "image", source: { type: "base64", media_type: type, data: bytes.toString("base64") } };
    const response = await api.beta.messages.create({
      model: SCAN_MODEL,
      max_tokens: 4000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
      system: SYSTEM,
      messages: [{ role: "user", content: [media, { type: "text", text: `Today is ${today}. Read this receipt.` }] }],
    });
    if (response.stop_reason === "refusal") throw new ScanError("The receipt couldn't be read.");
    const text = response.content.find((b) => b.type === "text")?.text;
    let raw;
    try {
      raw = JSON.parse(text ?? "");
    } catch {
      throw new ScanError("The receipt couldn't be read.");
    }
    return checkScan(raw, today);
  }

  return { enabled: Boolean(api), scan };
}

export class ScanError extends Error {}

/** Keep only values that make sense; say why anything was left out. */
export function checkScan(raw, today) {
  const fields = {};
  const notes = [];
  if (!raw || typeof raw !== "object") return { fields, notes: ["Nothing could be read from it."] };
  if (raw.isReceipt === false) return { fields, notes: ["That doesn't look like a receipt."] };

  const merchant = String(raw.merchant ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
  if (merchant) fields.merchant = merchant;

  const date = String(raw.date ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    const twoYearsAgo = `${Number(today.slice(0, 4)) - 2}${today.slice(4)}`;
    if (date > today) notes.push(`The date on it (${date}) is in the future, so it was left blank.`);
    else if (date < twoYearsAgo) notes.push(`The date on it (${date}) looks wrong, so it was left blank.`);
    else fields.date = date;
  }

  const currency = String(raw.currency ?? "USD").trim().toUpperCase() || "USD";
  const cents = parseMoney(String(raw.total ?? ""));
  if (currency !== "USD") notes.push(`It's in ${currency.slice(0, 3)}. Enter the amount in US dollars, as charged to your card.`);
  else if (cents && cents > 0 && cents <= MAX_CLAIM_CENTS) fields.amount = (cents / 100).toFixed(2);

  if (CATEGORY_IDS.includes(raw.category)) fields.category = raw.category;
  if (fields.category === "lodging" && Number.isInteger(raw.nights) && raw.nights >= 1 && raw.nights <= 60) fields.nights = raw.nights;
  if (["lodging", "travel-meals", "account-support"].includes(fields.category)) fields.market = raw.highCostMarket === true ? "high" : "standard";

  if (!Object.keys(fields).length && !notes.length) notes.push("Nothing could be read from it.");
  return { fields, notes };
}
