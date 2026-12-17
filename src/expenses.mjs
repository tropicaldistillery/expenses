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
  APPROVERS,
  CATEGORIES,
  COUNTED_STATUSES,
  LEGACY_CATEGORIES,
  MAX_CLAIM_CENTS,
  OBJECTIVES,
  STATUSES,
  TRANSITIONS,
  BRAND_RATE_CENTS,
  BUDGET_STATUSES,
  US_STATES,
  brandBudgetStatus,
  budgetStatus,
  claimFlags,
  isBrandClaim,
  stateName,
  labelFor,
  monthLabel,
  monthOf,
  parseMoney,
  periodRange,
  previousMonth,
  reportDeadlines,
  reportWindow,
} from "../public/assets/shared.js";
import { ValidationError, cleanLine, cleanText, isIsoDate } from "./validation.mjs";

export const MAX_BULK = 200;
// An expense line can be changed or removed while its report is still a
// draft, or after an admin declined it (fixing it sends it straight back).
const EDITABLE = ["draft", "declined"];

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
  if (!description) errors.description = "Give the business reason: the trip, account or meeting.";
  else if (/^(good meeting|relationship building|account visit)\.?$/i.test(description)) {
    errors.description = "Say more: the policy doesn't accept \"good meeting\", \"relationship building\" or \"account visit\" on their own.";
  }

  const details = readDetails(src.details, category, errors);
  const receiptId = src.receiptId ? String(src.receiptId) : null;

  if (Object.keys(errors).length) throw new ValidationError("Some details need attention.", errors);
  return { date, merchant, category, amountCents, description, details, receiptId };
}

/** The policy's extra fields for each category, and any written approval. */
function readDetails(input, category, errors) {
  const src = input && typeof input === "object" ? input : {};
  const details = {};
  if (["lodging", "travel-meals", "account-support"].includes(category)) details.market = src.market === "high" ? "high" : "standard";
  if (category === "airfare") details.longFlight = src.longFlight === true;
  if (category === "lodging") {
    const nights = Number(src.nights);
    if (!Number.isInteger(nights) || nights < 1 || nights > 60) errors["details.nights"] = "Enter the number of nights.";
    else details.nights = nights;
  }
  if (category === "brand-pull") {
    details.state = US_STATES.some((st) => st.id === src.state) ? src.state : "";
    if (!details.state) errors["details.state"] = "Choose the state whose brand budget this comes from.";
    details.account = cleanLine(src.account ?? "", 160);
    if (!details.account) errors["details.account"] = "Enter the account and venue.";
  }
  if (category === "account-support") {
    const need = (key, max, message) => {
      const value = cleanText(src[key], max);
      if (!value) errors[`details.${key}`] = message;
      return value;
    };
    details.account = need("account", 160, "Enter the account and venue.");
    details.attendees = need("attendees", 600, "List who attended, with their roles.");
    const guests = Number(src.guests);
    if (!Number.isInteger(guests) || guests < 1 || guests > 200) errors["details.guests"] = "Enter how many people, counting Tropical staff.";
    else details.guests = guests;
    details.objective = OBJECTIVES.some((o) => o.id === src.objective) ? src.objective : "";
    if (!details.objective) errors["details.objective"] = "Choose which of the four objectives this served.";
    details.result = need("result", 600, "Say what came of it.");
    details.nextAction = need("nextAction", 300, "Enter the next action.");
    details.followUpDate = String(src.followUpDate ?? "").trim();
    if (!isIsoDate(details.followUpDate)) errors["details.followUpDate"] = "Enter the follow-up date.";
  }
  const approvedBy = String(src.approvedBy ?? "");
  if (approvedBy) {
    if (!APPROVERS.includes(approvedBy)) errors["details.approvedBy"] = "Choose who approved it.";
    else {
      details.approvedBy = approvedBy;
      details.approvalNote = cleanText(src.approvalNote, 300);
    }
  }
  return details;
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

const reportKey = (personId, month) => `${personId}:${month}`;

export function reportOf(db, personId, month) {
  return db.reports?.[reportKey(personId, month)] ?? null;
}

/** Reports start with `start` ("2027-01"): nothing dated before it goes on one. */
function assertAfterStart(date, start) {
  if (!start || !date || monthOf(date) >= start) return;
  const first = `${monthLabel(start).split(" ")[0]} 1, ${start.slice(0, 4)}`;
  throw new ValidationError(
    `Expense reports start with ${monthLabel(start)}. Add expenses dated ${first} or later.`,
    { date: `Expense reports start with ${monthLabel(start)}. Use a date from ${first}.` }
  );
}

/** A month's report must be open, late but accepted, or reopened, to add to or send. */
function assertReportOpen(db, personId, month, today) {
  const window = reportWindow(month, today, reportOf(db, personId, month));
  if (window.state === "locked") {
    throw new ValidationError(
      `Your ${monthLabel(month)} report closed on ${window.lastDay}, 30 days after it was due. Ask an admin to reopen it.`,
      { date: `The ${monthLabel(month)} report is closed. Ask an admin to reopen it.` },
      409
    );
  }
  return window;
}

/** Bring older data up to date: the policy's categories (and their QuickBooks accounts). */
export function migrate(db) {
  db.reports ??= {};
  db.brandSales ??= {};
  let changed = false;
  for (const claim of db.claims) {
    const next = LEGACY_CATEGORIES[claim.category];
    if (next && next !== claim.category) {
      claim.category = next;
      changed = true;
    }
    if (!claim.details) {
      claim.details = {};
      changed = true;
    }
  }
  const accounts = db.quickbooks?.settings?.accounts;
  if (accounts) {
    const names = db.quickbooks.settings.accountNames ?? {};
    for (const [old, next] of Object.entries(LEGACY_CATEGORIES)) {
      if (old === next || !accounts[old]) continue;
      if (!accounts[next]) {
        accounts[next] = accounts[old];
        if (names[old]) names[next] = names[old];
      }
      delete accounts[old];
      delete names[old];
      changed = true;
    }
  }
  return changed;
}

/* ----------------------------------------------------------- brand budgets */

// A state's brand budget for a month is so much a case (BRAND_RATE_CENTS, $2)
// times the cases it sold the month before, loaded by an admin each month:
// db.brandSales["2026-11"] = { rateCents: 200, cases: { FL: 1200, GA: 400 } }
// makes December's budgets FL $2,400 and GA $800. Unused budget doesn't carry over.

/** Every state that has ever had sales loaded. */
export function brandStatesKnown(db) {
  const codes = new Set();
  for (const month of Object.values(db.brandSales ?? {})) for (const code of Object.keys(month.cases ?? {})) codes.add(code);
  return [...codes].sort((a, b) => stateName(a).localeCompare(stateName(b)));
}

/** A state's brand budget for `month` ("2026-12"), or null when last month's sales aren't loaded. */
export function brandBudgetFor(db, code, month) {
  const salesMonth = previousMonth(month);
  const sales = db.brandSales?.[salesMonth];
  const cases = sales?.cases?.[code];
  if (!Number.isInteger(cases)) return null;
  const rateCents = sales.rateCents ?? BRAND_RATE_CENTS;
  return { amountCents: cases * rateCents, period: "month", cases, rateCents, salesMonth };
}

/**
 * The states someone may charge brand pull-through to: the states they're
 * assigned in Team & budgets, or, with none assigned, every state that has
 * had sales loaded.
 */
export function brandStatesFor(db, person) {
  const known = brandStatesKnown(db);
  return Array.isArray(person?.states) && person.states.length ? known.filter((code) => person.states.includes(code)) : known;
}

function assertBrandState(db, person, input) {
  if (!isBrandClaim(input)) return;
  const allowed = brandStatesFor(db, person);
  if (!allowed.length) {
    throw new ValidationError("No state brand budget is open to you yet. Ask an admin.", { "details.state": "No brand budget is open to you yet." });
  }
  if (!allowed.includes(input.details?.state)) {
    throw new ValidationError("Choose one of your states.", { "details.state": `You can charge ${allowed.map(stateName).join(", ")}.` });
  }
}

/**
 * Each state's brand budget for one month (the one holding `day`), with
 * what's used. `loaded` is false until the month before's sales are in.
 */
export function brandStatus(db, code, day) {
  const month = monthOf(day);
  const budget = brandBudgetFor(db, code, month);
  const base = { state: code, name: stateName(code), month, salesMonth: previousMonth(month) };
  if (budget) {
    return { ...base, loaded: true, cases: budget.cases, rateCents: budget.rateCents, ...brandBudgetStatus(budget, db.claims, code, day) };
  }
  const { from, to } = periodRange("month", day);
  const mine = db.claims.filter((c) => isBrandClaim(c) && c.details?.state === code && BUDGET_STATUSES.includes(c.status) && c.date >= from && c.date <= to);
  return {
    ...base,
    loaded: false,
    period: "month",
    amountCents: 0,
    usedCents: mine.reduce((n, c) => n + c.amountCents, 0),
    pendingCents: mine.filter((c) => c.status === "submitted" || c.status === "draft").reduce((n, c) => n + c.amountCents, 0),
  };
}

/** Every state's brand budget this month (or only `states`), A to Z. */
export function brandReport(db, today, { states = null } = {}) {
  return (states ?? brandStatesKnown(db)).map((code) => brandStatus(db, code, today));
}

/* -------------------------------------------------------------- employees */

/**
 * A new expense line on its month's report, as a draft until the report is
 * sent. Numbered EX-1001 onward. `receipt` is the checked upload, or null.
 */
export function createClaim(db, person, input, { at, today, prefix = "EX", receipt = null, start = null }) {
  assertAfterStart(input.date, start);
  assertReportOpen(db, person.id, monthOf(input.date), today ?? at.slice(0, 10));
  assertBrandState(db, person, input);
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
    details: input.details ?? {},
    receipt,
    status: "draft",
    createdAt: at,
    updatedAt: at,
    decision: null,
    payment: null,
    history: [{ at, by: person.name || person.email, status: "draft", note: "Added to report" }],
  };
  db.claims.push(claim);
  return claim;
}

/**
 * Change one's own waiting or declined claim. Returns { claim, resubmitted,
 * oldReceiptId } (the receipt replaced, if any, for deleting).
 */
export function editOwnClaim(db, person, id, input, { at, today, receipt, start = null }) {
  const claim = ownClaim(db, person, id);
  if (!EDITABLE.includes(claim.status)) {
    throw new ValidationError(`This expense is ${labelFor(STATUSES, claim.status).toLowerCase()}, so it can't be changed. Ask an admin.`, {}, 409);
  }
  if (claim.status === "draft") {
    const day = today ?? at.slice(0, 10);
    assertReportOpen(db, person.id, monthOf(claim.date), day);
    if (monthOf(input.date) !== monthOf(claim.date)) assertReportOpen(db, person.id, monthOf(input.date), day);
  }
  // An older line can be fixed where it is, but can't be moved to a month before the start.
  if (monthOf(input.date) !== monthOf(claim.date)) assertAfterStart(input.date, start);
  // A brand line already in a state can stay there, even if that state is no longer theirs.
  if (!(isBrandClaim(claim) && isBrandClaim(input) && claim.details?.state === input.details?.state)) assertBrandState(db, person, input);
  const oldReceiptId = receipt !== undefined && claim.receipt?.id !== receipt?.id ? claim.receipt?.id ?? null : null;
  Object.assign(claim, {
    date: input.date,
    merchant: input.merchant,
    category: input.category,
    amountCents: input.amountCents,
    description: input.description,
    details: input.details ?? {},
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
  claim.history.push({ at, by: person.name || person.email, status: claim.status, note: resubmitted ? "Changed and resubmitted" : "Changed" });
  return { claim, resubmitted, oldReceiptId };
}

/** Withdraw one's own waiting or declined claim. Returns the removed claim. */
export function deleteOwnClaim(db, person, id) {
  const claim = ownClaim(db, person, id);
  if (!EDITABLE.includes(claim.status)) {
    throw new ValidationError("Only expenses on a report not sent yet, or declined ones, can be removed.", {}, 409);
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
    details: claim.details ?? {},
    month: monthOf(claim.date),
    receipt: claim.receipt,
    status: claim.status,
    createdAt: claim.createdAt,
    updatedAt: claim.updatedAt,
    decision: claim.decision,
    payment: claim.payment,
  };
}

/* ---------------------------------------------------------------- reports */

/**
 * Send a month's report: every draft line on it goes for approval. Allowed
 * up to 30 days past the due date (the 5th of the next month), or after an
 * admin reopens it.
 */
export function submitReport(db, person, month, { at, today }) {
  if (!/^\d{4}-\d{2}$/.test(String(month))) throw new ValidationError("Choose a month.", {});
  const window = assertReportOpen(db, person.id, month, today);
  const lines = db.claims.filter((c) => c.personId === person.id && c.status === "draft" && monthOf(c.date) === month);
  if (!lines.length) throw new ValidationError(`There's nothing new on your ${monthLabel(month)} report to send.`, {}, 409);
  const by = person.name || person.email;
  const late = today > window.due;
  for (const claim of lines) {
    claim.status = "submitted";
    claim.updatedAt = at;
    claim.submittedAt = at;
    if (late) claim.late = true;
    claim.history.push({ at, by, status: "submitted", note: late ? `Report sent late (due ${window.due})` : "Report sent" });
  }
  db.reports ??= {};
  const key = reportKey(person.id, month);
  const before = db.reports[key] ?? {};
  db.reports[key] = { ...before, personId: person.id, month, submittedAt: at, late: late || Boolean(before.late), reopened: false };
  return { lines, late, due: window.due };
}

/** An admin lets someone add to and send a report that's more than 30 days late. */
export function reopenReport(db, personId, month, { by, at }) {
  if (!/^\d{4}-\d{2}$/.test(String(month))) throw new ValidationError("Choose a month.", {});
  if (!db.team.people.some((p) => p.id === personId)) throw new ValidationError("That person isn't on the team.", {}, 404);
  db.reports ??= {};
  const key = reportKey(personId, month);
  db.reports[key] = { ...(db.reports[key] ?? { personId, month }), reopened: true, reopenedBy: by, reopenedAt: at };
  return db.reports[key];
}

/** One person's reports, newest month first, each with where it stands. */
export function reportsFor(db, personId, today, { start = null } = {}) {
  const mine = db.claims.filter((c) => c.personId === personId);
  const months = new Set(mine.map((c) => monthOf(c.date)));
  const thisMonth = monthOf(today);
  months.add(start && start > thisMonth ? start : thisMonth);
  // last month's report stays in view until it's sent
  months.add(previousMonth(thisMonth));
  return [...months]
    .filter((month) => !start || month >= start || mine.some((c) => monthOf(c.date) === month))
    .sort()
    .reverse()
    .map((month) => {
      const lines = mine.filter((c) => monthOf(c.date) === month);
      const report = reportOf(db, personId, month);
      const window = reportWindow(month, today, report);
      const drafts = lines.filter((c) => c.status === "draft");
      return {
        month,
        label: monthLabel(month),
        upcoming: month > thisMonth,
        ...reportDeadlines(month),
        state: window.state,
        reopened: window.reopened ?? false,
        submittedAt: report?.submittedAt ?? null,
        late: report?.late ?? false,
        draftCount: drafts.length,
        draftCents: drafts.reduce((n, c) => n + c.amountCents, 0),
        totalCents: lines.filter((c) => c.status !== "declined").reduce((n, c) => n + c.amountCents, 0),
        lineCount: lines.length,
      };
    })
    .filter((r) => r.lineCount || r.month >= monthOf(today) || r.state !== "locked");
}

/**
 * Reports past their due date that still have lines not sent: who, which
 * month, and whether it's now locked (more than 30 days late).
 */
export function overdueReports(db, today) {
  const rows = new Map();
  for (const claim of db.claims) {
    if (claim.status !== "draft") continue;
    const month = monthOf(claim.date);
    const report = reportOf(db, claim.personId, month);
    const window = reportWindow(month, today, report);
    if (today <= window.due) continue;
    const key = reportKey(claim.personId, month);
    if (!rows.has(key)) {
      const person = db.team.people.find((p) => p.id === claim.personId);
      rows.set(key, {
        personId: claim.personId,
        name: person?.name || claim.requester?.name || person?.email || "",
        email: person?.email || claim.requester?.email || "",
        month,
        label: monthLabel(month),
        due: window.due,
        lastDay: window.lastDay,
        state: window.state,
        reopened: window.reopened ?? false,
        lines: 0,
        totalCents: 0,
      });
    }
    const row = rows.get(key);
    row.lines += 1;
    row.totalCents += claim.amountCents;
  }
  return [...rows.values()].sort((a, b) => a.month.localeCompare(b.month) || a.name.localeCompare(b.name));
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
  const stateBudget = isBrandClaim(claim) ? brandBudgetFor(db, claim.details?.state, monthOf(claim.date)) : null;
  const brand =
    stateBudget && COUNTED_STATUSES.includes(claim.status)
      ? brandBudgetStatus(stateBudget, db.claims.filter((c) => c.createdAt <= claim.createdAt), claim.details.state, claim.date)
      : null;
  return {
    ...ownView(claim),
    personId: claim.personId,
    requester: claim.requester,
    onTeam: Boolean(person),
    submittedAt: claim.submittedAt ?? null,
    late: claim.late === true,
    history: claim.history,
    flags: ["submitted", "approved"].includes(claim.status) ? claimFlags(claim, { others: theirs, budget, brand, today }) : [],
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
  for (const claim of inRange.filter((c) => !isBrandClaim(c))) {
    const row = rowFor(claim.personId, claim.requester);
    row.claims += 1;
    row.totalCents += claim.amountCents;
    row.byStatus[claim.status] += claim.amountCents;
    row.byCategory[claim.category] = (row.byCategory[claim.category] ?? 0) + claim.amountCents;
  }
  const people = [...rows.values()].sort((a, b) => b.totalCents - a.totalCents || a.name.localeCompare(b.name));
  const byCategory = {};
  for (const claim of inRange) byCategory[claim.category] = (byCategory[claim.category] ?? 0) + claim.amountCents;
  // Brand pull-through by state, in the chosen dates, beside each state's budget now.
  const brandInRange = inRange.filter(isBrandClaim);
  const brandStates = [...new Set([...brandStatesKnown(db), ...brandInRange.map((c) => c.details?.state).filter(Boolean)])];
  const brand = brandStates
    .map((code) => {
      const mine = brandInRange.filter((c) => c.details?.state === code);
      return {
        state: code,
        name: stateName(code),
        claims: mine.length,
        totalCents: mine.reduce((n, c) => n + c.amountCents, 0),
        byStatus: Object.fromEntries(COUNTED_STATUSES.map((st) => [st, mine.filter((c) => c.status === st).reduce((n, c) => n + c.amountCents, 0)])),
        budget: brandStatus(db, code, today),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return {
    from,
    to,
    brand,
    teCents: inRange.filter((c) => !isBrandClaim(c)).reduce((n, c) => n + c.amountCents, 0),
    brandCents: brandInRange.reduce((n, c) => n + c.amountCents, 0),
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
  const header = ["Claim", "Report", "Status", "Employee", "Email", "Date", "Merchant", "Category", "Budget", "State", "Amount", "Business reason", "Account", "Attendees", "Objective", "Result", "Next action", "Follow-up", "Approved in writing by", "Receipt", "Submitted", "Decided by", "Decision note", "Paid on", "Payment reference"];
  const rows = claims.map((c) => [
    c.number,
    monthLabel(monthOf(c.date)),
    labelFor(STATUSES, c.status),
    c.requester.name,
    c.requester.email,
    c.date,
    c.merchant,
    labelFor(CATEGORIES, c.category),
    isBrandClaim(c) ? "Brand" : "T&E",
    isBrandClaim(c) ? c.details?.state ?? "" : "",
    (c.amountCents / 100).toFixed(2),
    c.description,
    c.details?.account ?? "",
    c.details?.attendees ?? "",
    c.details?.objective ? labelFor(OBJECTIVES, c.details.objective) : "",
    c.details?.result ?? "",
    c.details?.nextAction ?? "",
    c.details?.followUpDate ?? "",
    c.details?.approvedBy ?? "",
    c.receipt ? "Yes" : "No",
    (c.submittedAt ?? c.createdAt).slice(0, 10),
    c.decision?.by ?? "",
    c.decision?.note ?? "",
    c.payment?.at?.slice(0, 10) ?? "",
    c.payment?.reference ?? "",
  ]);
  return [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
