// Rules shared by the server and the pages: categories, statuses, budget
// periods and the flags a claim can carry. The server imports this file
// too, so the browser and the server always agree.

// The six categories of the Tropical Distillery T&E policy (effective
// January 1, 2027), section 10.
export const CATEGORIES = [
  { id: "airfare", label: "Airfare" },
  { id: "lodging", label: "Lodging" },
  { id: "travel-meals", label: "Travel Meals" },
  { id: "ground-transportation", label: "Ground Transportation" },
  { id: "account-support", label: "Account Support" },
  { id: "other-travel", label: "Other Travel" },
  // Charged to a state's brand budget, not the person's own T&E budget:
  // pouring our brand in an account to get it tried and reordered.
  { id: "brand-pull", label: "Brand Pull-Through", brand: true },
];

export const BRAND_CATEGORY_IDS = CATEGORIES.filter((c) => c.brand).map((c) => c.id);

/** True when a claim is charged to a state's brand budget rather than T&E. */
export function isBrandClaim(claim) {
  return BRAND_CATEGORY_IDS.includes(claim?.category);
}

export const US_STATES = [
  ["AL", "Alabama"], ["AK", "Alaska"], ["AZ", "Arizona"], ["AR", "Arkansas"], ["CA", "California"], ["CO", "Colorado"],
  ["CT", "Connecticut"], ["DE", "Delaware"], ["DC", "District of Columbia"], ["FL", "Florida"], ["GA", "Georgia"],
  ["HI", "Hawaii"], ["ID", "Idaho"], ["IL", "Illinois"], ["IN", "Indiana"], ["IA", "Iowa"], ["KS", "Kansas"],
  ["KY", "Kentucky"], ["LA", "Louisiana"], ["ME", "Maine"], ["MD", "Maryland"], ["MA", "Massachusetts"],
  ["MI", "Michigan"], ["MN", "Minnesota"], ["MS", "Mississippi"], ["MO", "Missouri"], ["MT", "Montana"],
  ["NE", "Nebraska"], ["NV", "Nevada"], ["NH", "New Hampshire"], ["NJ", "New Jersey"], ["NM", "New Mexico"],
  ["NY", "New York"], ["NC", "North Carolina"], ["ND", "North Dakota"], ["OH", "Ohio"], ["OK", "Oklahoma"],
  ["OR", "Oregon"], ["PA", "Pennsylvania"], ["PR", "Puerto Rico"], ["RI", "Rhode Island"], ["SC", "South Carolina"],
  ["SD", "South Dakota"], ["TN", "Tennessee"], ["TX", "Texas"], ["UT", "Utah"], ["VT", "Vermont"], ["VA", "Virginia"],
  ["WA", "Washington"], ["WV", "West Virginia"], ["WI", "Wisconsin"], ["WY", "Wyoming"],
].map(([id, label]) => ({ id, label }));

export function stateName(code) {
  return US_STATES.find((s) => s.id === code)?.label ?? code;
}

/** "fl, Georgia; TX" → ["FL", "GA", "TX"]; unknown names come back in `unknown`. */
export function parseStates(text) {
  const codes = [];
  const unknown = [];
  for (const part of String(text ?? "").split(/[,;/\n]+/)) {
    const word = part.trim();
    if (!word) continue;
    const hit = US_STATES.find((s) => s.id === word.toUpperCase() || s.label.toLowerCase() === word.toLowerCase());
    if (!hit) unknown.push(word);
    else if (!codes.includes(hit.id)) codes.push(hit.id);
  }
  return { codes, unknown };
}

// Categories used before the policy, and where their claims moved.
export const LEGACY_CATEGORIES = {
  travel: "other-travel",
  lodging: "lodging",
  meals: "travel-meals",
  mileage: "ground-transportation",
  "client-entertainment": "account-support",
  "event-supplies": "other-travel",
  "parking-tolls": "ground-transportation",
  office: "other-travel",
  "phone-internet": "other-travel",
  software: "other-travel",
  training: "other-travel",
  other: "other-travel",
};

// Section 6: every account support expense serves one of these.
export const OBJECTIVES = [
  { id: "win-placement", label: "Win a placement" },
  { id: "train-staff", label: "Train account staff" },
  { id: "menu-placement", label: "Build a menu placement" },
  { id: "protect-grow", label: "Protect or grow an existing account" },
];

// Section 3: who may give written approval.
export const APPROVERS = ["Allie", "Maurkice", "Mike Pouncey"];

export const HIGH_COST_MARKETS = "New York City, Los Angeles, San Francisco, Chicago, Boston, Miami Beach or Key West";

export const POLICY = {
  approvalOverCents: 500_00, // any single expense over $500
  airfareCents: { standard: 500_00, long: 650_00 }, // round trip, West Coast or over 4 hours
  // per room per night, before taxes; "peak" is Dec 1 – Apr 30
  hotelCents: { standard: { offPeak: 200_00, peak: 275_00 }, high: { offPeak: 375_00, peak: 550_00 } },
  travelMealsPerDayCents: { standard: 80_00, high: 100_00 },
  accountSupportPerPersonCents: { standard: 75_00, high: 150_00 },
  itemizedReceiptOverCents: 25_00,
  dueDay: 5, // a month's report is due on the 5th of the next month
  lateGraceDays: 30, // and can still be sent this long after; then it locks
};

export const STATUSES = [
  { id: "draft", label: "Not submitted yet" },
  { id: "submitted", label: "Waiting for approval" },
  { id: "approved", label: "Approved, to be paid" },
  { id: "paid", label: "Paid" },
  { id: "declined", label: "Declined" },
];

// What an admin may move a claim to from each status. "submitted" from
// approved or declined reopens it, for a decision made by mistake.
export const TRANSITIONS = {
  submitted: ["approved", "declined"],
  approved: ["paid", "declined", "submitted"],
  paid: ["approved"],
  declined: ["submitted", "approved"],
};

// Claims that count toward spending. A draft (on a report not yet sent)
// counts against the person's own budget too, as still waiting.
export const COUNTED_STATUSES = ["submitted", "approved", "paid"];
export const BUDGET_STATUSES = ["draft", "submitted", "approved", "paid"];

export const BUDGET_PERIODS = [
  { id: "month", label: "Monthly", noun: "this month" },
  { id: "quarter", label: "Quarterly", noun: "this quarter" },
  { id: "year", label: "Yearly", noun: "this year" },
];

export const RECEIPT_REQUIRED_OVER_CENTS = 25_00; // itemized receipt over $25
export const STALE_DAYS = 90;
export const MAX_CLAIM_CENTS = 10_000_00; // $10,000 on one claim

export function labelFor(list, id) {
  return list.find((entry) => entry.id === id)?.label ?? id;
}

/* ---------------------------------------------------------------- reports */

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "2026-12-14" → "2026-12": the monthly report an expense belongs to. */
export function monthOf(date) {
  return String(date).slice(0, 7);
}

/** "2027-01" → "2026-12". */
export function previousMonth(month) {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/** What a state's brand budget is made of: so much a case sold the month before. */
export const BRAND_RATE_CENTS = 200;

/** "2026-12" → "December 2026". */
export function monthLabel(month) {
  const [y, m] = month.split("-").map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}

function addDays(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * A month's report deadlines: due on the 5th of the next month, and still
 * accepted for 30 days after that; from the day after `lastDay` it's locked
 * until an admin reopens it.
 */
export function reportDeadlines(month) {
  const [y, m] = month.split("-").map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  const due = `${next}-${String(POLICY.dueDay).padStart(2, "0")}`;
  return { due, lastDay: addDays(due, POLICY.lateGraceDays) };
}

/**
 * Where a month's report stands on `today` for adding to and sending:
 * open (before the due date), late (past due, still accepted), or locked
 * (more than 30 days late, unless an admin reopened it).
 */
export function reportWindow(month, today, report = null) {
  const { due, lastDay } = reportDeadlines(month);
  if (today <= due) return { state: "open", due, lastDay };
  if (today <= lastDay || report?.reopened) return { state: "late", due, lastDay, reopened: Boolean(report?.reopened && today > lastDay) };
  return { state: "locked", due, lastDay };
}

/* ----------------------------------------------------------------- policy */

/** Dec 1 – Apr 30 is the higher hotel season. */
function hotelSeason(date) {
  const m = Number(String(date).slice(5, 7));
  return m === 12 || m <= 4 ? "peak" : "offPeak";
}

export function hotelLimitCents(date, market) {
  return POLICY.hotelCents[market === "high" ? "high" : "standard"][hotelSeason(date)];
}

/**
 * Where an expense line goes past the T&E policy. `sameDayMealsCents` is
 * the person's other travel meals on the same date. Approval in writing
 * (approvedBy) answers the "needs approval" warnings.
 */
export function policyFlags(claim, { sameDayMealsCents = 0 } = {}) {
  const flags = [];
  const d = claim.details ?? {};
  const approved = Boolean(d.approvedBy);
  const market = d.market === "high" ? "high" : "standard";
  const amount = claim.amountCents;

  if (claim.category === "airfare") {
    const limit = POLICY.airfareCents[d.longFlight ? "long" : "standard"];
    if (amount > limit) flags.push(`Over the ${formatMoney(limit)} airfare limit${approved ? "" : ": needs an approved exception"}`);
    else if (!approved) flags.push("Every flight needs written approval before booking");
  } else if (amount > POLICY.approvalOverCents && !approved) {
    flags.push(`Over ${formatMoney(POLICY.approvalOverCents)}: needs written approval`);
  }

  if (claim.category === "lodging") {
    const nights = Math.max(1, Number(d.nights) || 1);
    const limit = hotelLimitCents(claim.date, market);
    const perNight = Math.round(amount / nights);
    if (perNight > limit && !approved) {
      flags.push(`${formatMoney(perNight)} a night is over the ${formatMoney(limit)} hotel limit (before taxes)`);
    }
  }

  if (claim.category === "travel-meals") {
    const limit = POLICY.travelMealsPerDayCents[market];
    const day = amount + sameDayMealsCents;
    if (day > limit && !approved) flags.push(`Travel meals that day total ${formatMoney(day)}, over the ${formatMoney(limit)} daily limit`);
  }

  if (isBrandClaim(claim) && !claim.receipt) flags.push("Brand pull-through needs an itemized receipt showing our brand");

  if (claim.category === "account-support") {
    const people = Math.max(1, Number(d.guests) || 1);
    const limit = POLICY.accountSupportPerPersonCents[market];
    const each = Math.round(amount / people);
    if (each > limit && !approved) flags.push(`${formatMoney(each)} a person is over the ${formatMoney(limit)} limit: needs written approval`);
    if (!claim.receipt) flags.push("Account support needs an itemized receipt");
  } else if (!claim.receipt && !isBrandClaim(claim)) {
    flags.push(amount > POLICY.itemizedReceiptOverCents ? `No receipt: needs an itemized receipt over ${formatMoney(POLICY.itemizedReceiptOverCents)}` : "No proof of purchase");
  }
  return flags;
}

export function formatMoney(cents) {
  const value = (Number(cents) || 0) / 100;
  return value.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

/** "12.5", "$1,204.99", "1204" → cents, or null for anything else. */
export function parseMoney(value) {
  const text = String(value ?? "").trim().replace(/[$,\s]/g, "");
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(text)) return null;
  const [whole, frac = ""] = text.split(".");
  return Number(whole) * 100 + Number((frac + "00").slice(0, 2));
}

/** The first and last calendar dates (YYYY-MM-DD) of the period that holds `today`. */
export function periodRange(period, today) {
  const [y, m] = today.split("-").map(Number);
  const pad = (n) => String(n).padStart(2, "0");
  const last = (yy, mm) => new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  if (period === "year") return { from: `${y}-01-01`, to: `${y}-12-31` };
  if (period === "quarter") {
    const q0 = Math.floor((m - 1) / 3) * 3 + 1;
    return { from: `${y}-${pad(q0)}-01`, to: `${y}-${pad(q0 + 2)}-${pad(last(y, q0 + 2))}` };
  }
  return { from: `${y}-${pad(m)}-01`, to: `${y}-${pad(m)}-${pad(last(y, m))}` };
}

export function periodNoun(period) {
  return BUDGET_PERIODS.find((p) => p.id === period)?.noun ?? "this month";
}

/**
 * Where someone stands against their budget for the period holding `today`:
 * what counts is every claim dated in the period that is waiting, approved
 * or paid. Null when they have no budget.
 */
export function budgetStatus(budget, claims, today) {
  // A person's own budget is for T&E: brand pull-through has its state's budget.
  return statusAgainst(budget, claims.filter((c) => !isBrandClaim(c)), today);
}

/**
 * Where a state stands against its brand budget: every brand claim charged
 * to that state, from anyone, waiting, approved or paid in the period.
 */
export function brandBudgetStatus(budget, claims, stateCode, today) {
  return statusAgainst(budget, claims.filter((c) => isBrandClaim(c) && c.details?.state === stateCode), today);
}

function statusAgainst(budget, claims, today) {
  if (!budget || !(budget.amountCents > 0)) return null;
  const { from, to } = periodRange(budget.period, today);
  const inPeriod = claims.filter((c) => BUDGET_STATUSES.includes(c.status) && c.date >= from && c.date <= to);
  const usedCents = inPeriod.reduce((sum, c) => sum + c.amountCents, 0);
  const pendingCents = inPeriod.filter((c) => c.status === "submitted" || c.status === "draft").reduce((sum, c) => sum + c.amountCents, 0);
  return {
    period: budget.period,
    from,
    to,
    amountCents: budget.amountCents,
    usedCents,
    pendingCents,
    leftCents: budget.amountCents - usedCents,
    over: usedCents > budget.amountCents,
  };
}

/**
 * Warnings shown to the approver. `others` are the same person's other
 * claims; `budget` their budget status with this claim counted.
 */
export function claimFlags(claim, { others = [], budget = null, brand = null, today }) {
  const sameDayMealsCents = claim.category === "travel-meals"
    ? others.filter((o) => o.id !== claim.id && o.category === "travel-meals" && o.date === claim.date && o.status !== "declined").reduce((n, o) => n + o.amountCents, 0)
    : 0;
  const flags = policyFlags(claim, { sameDayMealsCents });
  const twin = others.find(
    (o) =>
      o.id !== claim.id &&
      o.status !== "declined" &&
      o.date === claim.date &&
      o.amountCents === claim.amountCents &&
      o.merchant.trim().toLowerCase() === claim.merchant.trim().toLowerCase()
  );
  if (twin) flags.push(`Looks like a duplicate of ${twin.number}`);
  if (today) {
    const age = (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${claim.date}T00:00:00Z`)) / 86_400_000;
    if (age > STALE_DAYS) flags.push(`Spent over ${STALE_DAYS} days ago`);
  }
  if (budget?.over && !isBrandClaim(claim)) flags.push(`Over budget ${periodNoun(budget.period)} by ${formatMoney(budget.usedCents - budget.amountCents)}`);
  if (brand?.over && isBrandClaim(claim)) flags.push(`Over the ${stateName(claim.details?.state)} brand budget ${periodNoun(brand.period)} by ${formatMoney(brand.usedCents - brand.amountCents)}`);
  return flags;
}
