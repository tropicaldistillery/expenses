// Expense claims: what an employee submits, what the admin decides, and the
// spending reports built from them.
//
// A claim is one expense: a date, where the money went, a category, an
// amount and (usually) a receipt. Employees may change or withdraw their own
// claim while it's waiting or was declined; changing a declined one sends it
// back for approval. The admin approves or declines (with a note), marks
// approved claims paid with a payment reference, and can reopen a decision
// made by mistake.

import { randomUUID } from "node:crypto";

import {
  CATEGORIES,
  COUNTED_STATUSES,
  MAX_CLAIM_CENTS,
  STATUSES,
  TRANSITIONS,
  budgetStatus,
  claimFlags,
  labelFor,
  parseMoney,
} from "../public/assets/shared.js";
import { ValidationError, cleanLine, cleanText, isIsoDate } from "./validation.mjs";

export const MAX_BULK = 200;
const EDITABLE = ["submitted", "declined"];

/* ------------------------------------------------------------------ input */

/** An employee's claim form → clean fields, or a ValidationError listing what's wrong. */
export function readClaimInput(body, { today }) {
  const src = body && typeof body === "object" ? body : {};
  const errors = {};

  const date = String(src.date ?? "").trim();
  if (!isIsoDate(date)) errors.date = "Enter the date of the expense.";
  else if (date > today) errors.date = "The date can't be in the future.";
  else if (date < "2000-01-01") errors.date = "Check the year.";

  const merchant = cleanLine(src.merchant, 120);
  if (!merchant) errors.merchant = "Enter where the money was spent.";

  const category = String(src.category ?? "");
  if (!CATEGORIES.some((c) => c.id === category)) errors.category = "Choose a category.";

  const amountCents = parseMoney(src.amount);
  if (amountCents === null || amountCents <= 0) errors.amount = "Enter the amount, like 42.50.";
  else if (amountCents > MAX_CLAIM_CENTS) errors.amount = "That's more than one claim can be. Split it, or talk to your manager.";

  const description = cleanText(src.description, 1000);
  if (!description) errors.description = "Say what it was for: the event, account or trip.";

  const receiptId = src.receiptId ? String(src.receiptId) : null;

  if (Object.keys(errors).length) throw new ValidationError("Some details need attention.", errors);
  return { date, merchant, category, amountCents, description, receiptId };
}

/* ---------------------------------------------------------------- helpers */

export function findClaim(db, id) {
  const claim = db.claims.find((c) => c.id === id);
  if (!claim) throw new ValidationError("That claim could not be found.", {}, 404);
  return claim;
}

function ownClaim(db, person, id) {
  const claim = db.claims.find((c) => c.id === id && c.personId === person.id);
  if (!claim) throw new ValidationError("That claim could not be found.", {}, 404);
  return claim;
}

function requesterOf(person) {
  return { name: person.name || person.email, email: person.email };
}

/* -------------------------------------------------------------- employees */

/** A new claim, numbered EX-1001 onward. `receipt` is the checked upload, or null. */
export function createClaim(db, person, input, { at, prefix = "EX", receipt = null }) {
  db.meta.nextClaimNumber ??= 1001;
  const number = `${prefix}-${db.meta.nextClaimNumber++}`;
  const claim = {
    id: randomUUID(),
    number,
    personId: person.id,
    requester: requesterOf(person),
    date: input.date,
    merchant: input.merchant,
    category: input.category,
    amountCents: input.amountCents,
    description: input.description,
    receipt,
    status: "submitted",
    createdAt: at,
    updatedAt: at,
    decision: null,
    payment: null,
    history: [{ at, by: person.name || person.email, status: "submitted", note: "" }],
  };
  db.claims.push(claim);
  return claim;
}

/**
 * Change one's own waiting or declined claim. Returns { claim, resubmitted,
 * oldReceiptId } (the receipt replaced, if any, for deleting).
 */
export function editOwnClaim(db, person, id, input, { at, receipt }) {
  const claim = ownClaim(db, person, id);
  if (!EDITABLE.includes(claim.status)) {
    throw new ValidationError(`This claim is ${labelFor(STATUSES, claim.status).toLowerCase()}, so it can't be changed. Ask your manager.`, {}, 409);
  }
  const oldReceiptId = receipt !== undefined && claim.receipt?.id !== receipt?.id ? claim.receipt?.id ?? null : null;
  Object.assign(claim, {
    date: input.date,
    merchant: input.merchant,
    category: input.category,
    amountCents: input.amountCents,
    description: input.description,
    requester: requesterOf(person),
    updatedAt: at,
  });
  if (receipt !== undefined) claim.receipt = receipt;
  // Its bill in QuickBooks, if still there, is made again from the new details.
  if (claim.qbo?.billId) claim.qbo.replace = true;
  const resubmitted = claim.status === "declined";
  if (resubmitted) {
    claim.status = "submitted";
    claim.decision = null;
  }
  claim.history.push({ at, by: person.name || person.email, status: "submitted", note: resubmitted ? "Changed and resubmitted" : "Changed" });
  return { claim, resubmitted, oldReceiptId };
}

/** Withdraw one's own waiting or declined claim. Returns the removed claim. */
export function deleteOwnClaim(db, person, id) {
  const claim = ownClaim(db, person, id);
  if (!EDITABLE.includes(claim.status)) {
    throw new ValidationError("Only claims still waiting for approval, or declined, can be withdrawn.", {}, 409);
  }
  if (claim.qbo?.billId) {
    throw new ValidationError("This claim is still being taken back out of QuickBooks. Try again in a minute.", {}, 409);
  }
  db.claims.splice(db.claims.indexOf(claim), 1);
  return claim;
}

/** What an employee sees of their own claim. */
export function ownView(claim) {
  return {
    id: claim.id,
    number: claim.number,
    date: claim.date,
    merchant: claim.merchant,
    category: claim.category,
    amountCents: claim.amountCents,
    description: claim.description,
    receipt: claim.receipt,
    status: claim.status,
    createdAt: claim.createdAt,
    updatedAt: claim.updatedAt,
    decision: claim.decision,
    payment: claim.payment,
  };
}

/* ------------------------------------------------------------------ admin */

function ids(list) {
  if (!Array.isArray(list) || !list.length) throw new ValidationError("Choose at least one claim.", {});
  if (list.length > MAX_BULK) throw new ValidationError(`Choose at most ${MAX_BULK} claims at a time.`, {});
  return [...new Set(list.map(String))];
}

/**
 * Approve, decline or reopen (back to "submitted") claims. Every claim must
 * be able to make the move, or none is changed. Declining needs a reason.
 */
export function decideClaims(db, claimIds, status, { note = "", by, at }) {
  const wanted = ids(claimIds);
  if (!["approved", "declined", "submitted"].includes(status)) throw new ValidationError("Choose approve, decline or reopen.", {});
  const reason = cleanText(note, 500);
  if (status === "declined" && !reason) throw new ValidationError("Say why, so they can fix it.", { note: "Say why, so they can fix it." });
  const claims = wanted.map((id) => findClaim(db, id));
  const stuck = claims.filter((c) => c.status !== status && !TRANSITIONS[c.status]?.includes(status));
  if (stuck.length) {
    throw new ValidationError(
      `${stuck.map((c) => c.number).join(", ")} ${stuck.length === 1 ? "is" : "are"} ${labelFor(STATUSES, stuck[0].status).toLowerCase()} and can't be moved to that. Nothing was changed.`,
      {},
      409
    );
  }
  const changed = [];
  for (const claim of claims) {
    if (claim.status === status) continue;
    claim.status = status;
    claim.updatedAt = at;
    claim.decision = status === "submitted" ? null : { status, by, at, note: reason };
    if (status !== "paid") claim.payment = null;
    claim.history.push({ at, by, status, note: reason || (status === "submitted" ? "Reopened" : "") });
    changed.push(claim);
  }
  return changed;
}

/** Mark approved claims paid, with how they were paid. */
export function payClaims(db, claimIds, { reference = "", by, at }) {
  const wanted = ids(claimIds);
  const ref = cleanLine(reference, 120);
  const claims = wanted.map((id) => findClaim(db, id));
  const notApproved = claims.filter((c) => c.status !== "approved");
  if (notApproved.length) {
    throw new ValidationError(`Only approved claims can be paid: ${notApproved.map((c) => c.number).join(", ")} ${notApproved.length === 1 ? "isn't" : "aren't"}. Nothing was changed.`, {}, 409);
  }
  for (const claim of claims) {
    claim.status = "paid";
    claim.updatedAt = at;
    claim.payment = { reference: ref, by, at };
    claim.history.push({ at, by, status: "paid", note: ref ? `Payment reference ${ref}` : "" });
  }
  return claims;
}

/** Everything the admin sees of a claim, with its warnings. */
export function adminView(claim, db, { today }) {
  const person = db.team.people.find((p) => p.id === claim.personId);
  const theirs = db.claims.filter((c) => c.personId === claim.personId);
  // Over budget means this claim, with the ones submitted before it, goes
  // over: a claim that fit isn't flagged because of a later one.
  const upToThis = theirs.filter((c) => c.createdAt <= claim.createdAt);
  const budget = person?.budget && COUNTED_STATUSES.includes(claim.status) ? budgetStatus(person.budget, upToThis, claim.date) : null;
  return {
    ...ownView(claim),
    personId: claim.personId,
    requester: claim.requester,
    onTeam: Boolean(person),
    history: claim.history,
    flags: ["submitted", "approved"].includes(claim.status) ? claimFlags(claim, { others: theirs, budget, today }) : [],
  };
}

/* ---------------------------------------------------------------- reports */

/**
 * Spending by person between two dates (inclusive), counting claims that are
 * waiting, approved or paid, with each person's budget for the current period.
 */
export function spendingReport(db, { from, to, today }) {
  const inRange = db.claims.filter((c) => COUNTED_STATUSES.includes(c.status) && (!from || c.date >= from) && (!to || c.date <= to));
  const rows = new Map();
  const rowFor = (personId, requester) => {
    if (!rows.has(personId)) {
      const person = db.team.people.find((p) => p.id === personId);
      rows.set(personId, {
        personId,
        name: person?.name || requester?.name || person?.email || "",
        email: person?.email || requester?.email || "",
        onTeam: Boolean(person),
        claims: 0,
        totalCents: 0,
        byStatus: { submitted: 0, approved: 0, paid: 0 },
        byCategory: {},
        budget: person ? budgetStatus(person.budget, db.claims.filter((c) => c.personId === personId), today) : null,
      });
    }
    return rows.get(personId);
  };
  for (const person of db.team.people) rowFor(person.id);
  for (const claim of inRange) {
    const row = rowFor(claim.personId, claim.requester);
    row.claims += 1;
    row.totalCents += claim.amountCents;
    row.byStatus[claim.status] += claim.amountCents;
    row.byCategory[claim.category] = (row.byCategory[claim.category] ?? 0) + claim.amountCents;
  }
  const people = [...rows.values()].sort((a, b) => b.totalCents - a.totalCents || a.name.localeCompare(b.name));
  const byCategory = {};
  for (const claim of inRange) byCategory[claim.category] = (byCategory[claim.category] ?? 0) + claim.amountCents;
  return {
    from,
    to,
    totalCents: inRange.reduce((n, c) => n + c.amountCents, 0),
    byStatus: Object.fromEntries(COUNTED_STATUSES.map((s) => [s, inRange.filter((c) => c.status === s).reduce((n, c) => n + c.amountCents, 0)])),
    byCategory,
    people,
  };
}

/* -------------------------------------------------------------------- CSV */

/** One CSV cell, quoted, with anything a spreadsheet would run as a formula defused. */
export function csvCell(value) {
  let text = String(value ?? "");
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function claimsToCsv(claims) {
  const header = ["Claim", "Status", "Employee", "Email", "Date", "Merchant", "Category", "Amount", "What for", "Receipt", "Submitted", "Decided by", "Decision note", "Paid on", "Payment reference"];
  const rows = claims.map((c) => [
    c.number,
    labelFor(STATUSES, c.status),
    c.requester.name,
    c.requester.email,
    c.date,
    c.merchant,
    labelFor(CATEGORIES, c.category),
    (c.amountCents / 100).toFixed(2),
    c.description,
    c.receipt ? "Yes" : "No",
    c.createdAt.slice(0, 10),
    c.decision?.by ?? "",
    c.decision?.note ?? "",
    c.payment?.at?.slice(0, 10) ?? "",
    c.payment?.reference ?? "",
  ]);
  return [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
