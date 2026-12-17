// Rules shared by the server and the pages: categories, statuses, budget
// periods and the flags a claim can carry. The server imports this file
// too, so the browser and the server always agree.

export const CATEGORIES = [
  { id: "travel", label: "Travel (air, rail, rideshare)" },
  { id: "lodging", label: "Lodging" },
  { id: "meals", label: "Meals" },
  { id: "mileage", label: "Mileage" },
  { id: "client-entertainment", label: "Client & account entertainment" },
  { id: "event-supplies", label: "Event & tasting supplies" },
  { id: "parking-tolls", label: "Parking & tolls" },
  { id: "office", label: "Office supplies" },
  { id: "phone-internet", label: "Phone & internet" },
  { id: "software", label: "Software & subscriptions" },
  { id: "training", label: "Training & conferences" },
  { id: "other", label: "Other" },
];

export const STATUSES = [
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

// Claims that count against a budget and toward spending.
export const COUNTED_STATUSES = ["submitted", "approved", "paid"];

export const BUDGET_PERIODS = [
  { id: "month", label: "Monthly", noun: "this month" },
  { id: "quarter", label: "Quarterly", noun: "this quarter" },
  { id: "year", label: "Yearly", noun: "this year" },
];

export const RECEIPT_REQUIRED_OVER_CENTS = 7500; // $75
export const STALE_DAYS = 90;
export const MAX_CLAIM_CENTS = 10_000_00; // $10,000 on one claim

export function labelFor(list, id) {
  return list.find((entry) => entry.id === id)?.label ?? id;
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
  if (!budget || !(budget.amountCents > 0)) return null;
  const { from, to } = periodRange(budget.period, today);
  const inPeriod = claims.filter((c) => COUNTED_STATUSES.includes(c.status) && c.date >= from && c.date <= to);
  const usedCents = inPeriod.reduce((sum, c) => sum + c.amountCents, 0);
  const pendingCents = inPeriod.filter((c) => c.status === "submitted").reduce((sum, c) => sum + c.amountCents, 0);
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
export function claimFlags(claim, { others = [], budget = null, today }) {
  const flags = [];
  if (!claim.receipt) {
    flags.push(claim.amountCents > RECEIPT_REQUIRED_OVER_CENTS ? `No receipt on a claim over ${formatMoney(RECEIPT_REQUIRED_OVER_CENTS)}` : "No receipt");
  }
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
  if (budget?.over) flags.push(`Over budget ${periodNoun(budget.period)} by ${formatMoney(budget.usedCents - budget.amountCents)}`);
  return flags;
}
