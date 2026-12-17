import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createApp } from "../src/app.mjs";
import { claimsToCsv, csvCell } from "../src/expenses.mjs";
import { parseBudgetLines } from "../src/team.mjs";
import { budgetStatus, claimFlags, parseMoney, periodRange } from "../public/assets/shared.js";
import { openStore } from "../src/store/index.mjs";
import { SCAN_MODEL, checkScan, createScanner } from "../src/scan.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ADMIN_PASSWORD = "admin-password-for-tests";
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 1)]);

/* --------------------------------------------------------------- helpers */

let server;
let base;
let dir;
const sent = [];
// A stand-in for the Claude API: records each request, answers with scanReply.
const scanRequests = [];
let scanReply = {};
const fakeClaude = {
  beta: {
    messages: {
      create: async (request) => {
        scanRequests.push(request);
        return { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(scanReply) }] };
      },
    },
  },
};

class Client {
  cookies = new Map();
  async request(method, url, { body, raw, type, csrf = true } = {}) {
    const headers = { Accept: "application/json" };
    if (csrf && method !== "GET") headers["X-Requested-With"] = "test";
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (raw) headers["Content-Type"] = type ?? "application/octet-stream";
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    const response = await fetch(base + url, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), redirect: "manual" });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const [k, v] = pair.split("=");
      if (v) this.cookies.set(k, v);
      else this.cookies.delete(k);
    }
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: response.status, json, text, headers: response.headers };
  }
  get(url) {
    return this.request("GET", url);
  }
  post(url, body) {
    return this.request("POST", url, { body });
  }
  put(url, body) {
    return this.request("PUT", url, { body });
  }
  del(url) {
    return this.request("DELETE", url);
  }
}

const admin = new Client();
const jane = new Client();
const luis = new Client();
let janeId;
let luisId;

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "expenses-test-"));
  const store = await openStore({ dataDir: dir });
  const notify = (event, claim, context) => sent.push({ event, number: claim.number, flags: context?.flags ?? [] });
  const handler = await createApp({
    store,
    config: { adminPassword: ADMIN_PASSWORD, publicDir: path.join(ROOT, "public"), cookieSecure: "never", failureDelayMs: 0, timeZone: "America/New_York" },
    notify,
    clock: () => new Date("2026-12-15T15:00:00Z"),
    scanner: createScanner({ client: fakeClaude }),
  });
  server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

/* ----------------------------------------------------------------- units */

describe("shared rules", () => {
  test("parseMoney", () => {
    assert.equal(parseMoney("12.5"), 1250);
    assert.equal(parseMoney("$1,204.99"), 120499);
    assert.equal(parseMoney("abc"), null);
    assert.equal(parseMoney("1.234"), null);
  });

  test("periodRange", () => {
    assert.deepEqual(periodRange("month", "2026-02-10"), { from: "2026-02-01", to: "2026-02-28" });
    assert.deepEqual(periodRange("quarter", "2026-11-03"), { from: "2026-10-01", to: "2026-12-31" });
    assert.deepEqual(periodRange("year", "2026-05-05"), { from: "2026-01-01", to: "2026-12-31" });
  });

  test("budgetStatus counts waiting, approved and paid claims in the period", () => {
    const claims = [
      { date: "2026-12-01", amountCents: 30000, status: "paid" },
      { date: "2026-12-02", amountCents: 25000, status: "submitted" },
      { date: "2026-12-03", amountCents: 99999, status: "declined" },
      { date: "2026-11-30", amountCents: 99999, status: "paid" },
    ];
    const s = budgetStatus({ amountCents: 50000, period: "month" }, claims, "2026-12-15");
    assert.equal(s.usedCents, 55000);
    assert.equal(s.pendingCents, 25000);
    assert.equal(s.leftCents, -5000);
    assert.equal(s.over, true);
    assert.equal(budgetStatus(null, claims, "2026-12-15"), null);
  });

  test("claimFlags", () => {
    const claim = { id: "a", number: "EX-1", date: "2026-08-01", amountCents: 9000, merchant: "Publix", receipt: null };
    const twin = { ...claim, id: "b", number: "EX-2", status: "submitted" };
    const flags = claimFlags(claim, { others: [twin], today: "2026-12-15", budget: { over: true, period: "month", usedCents: 600, amountCents: 500 } });
    assert.equal(flags.length, 4);
    assert.match(flags.join(" | "), /No receipt: needs an itemized receipt over \$25\.00/);
    assert.match(flags.join(" | "), /duplicate of EX-2/);
    assert.match(flags.join(" | "), /over 90 days/);
    assert.match(flags.join(" | "), /Over budget this month by \$1\.00/);
  });

  test("budget lines from a spreadsheet", () => {
    const { rows, invalid } = parseBudgetLines(
      'Name,Email,Budget,Period\nJane Smith, jane@td.com, "$1,200", quarterly\nluis@td.com\t500\nnobody here\nbad@, 5'
    );
    assert.deepEqual(rows, [
      { email: "jane@td.com", name: "Jane Smith", amountCents: 120000, period: "quarter" },
      { email: "luis@td.com", name: "", amountCents: 50000, period: "year" }, // budgets are annual unless a period is given
    ]);
    assert.equal(invalid.length, 2);
  });

  test("CSV defuses formulas", () => {
    assert.equal(csvCell("=SUM(A1)"), `"'=SUM(A1)"`);
    assert.equal(csvCell('say "hi"'), `"say ""hi"""`);
    assert.match(claimsToCsv([]), /^"Claim","Report","Status"/);
  });
});

/* ------------------------------------------------------------------ flows */

describe("the app", () => {
  test("nobody can sign in before people are added", async () => {
    const r = await jane.post("/api/session", { email: "jane@td.com", code: "whatever" });
    assert.equal(r.status, 503);
  });

  test("admin signs in and adds people with a budget", async () => {
    assert.equal((await admin.post("/api/admin/session", { name: "Allie", password: "wrong" })).status, 401);
    assert.equal((await admin.post("/api/admin/session", { name: "Allie", password: ADMIN_PASSWORD })).status, 200);
    const r = await admin.post("/api/admin/team", {
      entries: "Jane Smith, jane@td.com\nLuis Perez <luis@td.com>\nnot an email",
      budget: { amount: "500", period: "month" },
      invite: true,
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.added.length, 2);
    assert.equal(r.json.invalid.length, 1);
    assert.equal(r.json.invites.length, 2);
    janeId = r.json.added.find((p) => p.email === "jane@td.com").id;
    luisId = r.json.added.find((p) => p.email === "luis@td.com").id;
    const team = await admin.get("/api/admin/team");
    assert.equal(team.json.people.find((p) => p.id === janeId).budget.amountCents, 50000);
    assert.equal(JSON.stringify(team.json).includes("passwordHash"), false);
    assert.equal(JSON.stringify(team.json).includes("tropical-"), false, "codes aren't in the team list");
  });

  test("an employee creates a password from the invite", async () => {
    const r = await admin.post("/api/admin/team/invite", { ids: [janeId] });
    const token = new URL(r.json.invites[0].link).searchParams.get("invite");
    const look = await jane.get(`/api/invite?invite=${token}`);
    assert.equal(look.json.email, "jane@td.com");
    assert.equal((await jane.post("/api/invite", { token, password: "short" })).status, 400);
    const ok = await jane.post("/api/invite", { token, password: "mango season 2026" });
    assert.equal(ok.status, 200, ok.text);
    assert.equal((await jane.get("/api/me")).status, 200);
    assert.equal((await new Client().post("/api/invite", { token, password: "mango season 2027" })).status, 410, "links work once");
    // and signs in again with it
    const fresh = new Client();
    assert.equal((await fresh.post("/api/session", { email: "jane@td.com", code: "wrong password" })).status, 401);
    assert.equal((await fresh.post("/api/session", { email: "JANE@td.com", code: "mango season 2026" })).status, 200);
  });

  test("an employee can sign in with a personal code", async () => {
    const { json } = await admin.get(`/api/admin/team/${luisId}/code`);
    assert.match(json.code, /^tropical-luis-\d{4}$/);
    const r = await luis.post("/api/session", { email: "luis@td.com", code: json.code.toUpperCase().replace(/-/g, " ") });
    assert.equal(r.status, 200, r.text);
  });

  test("mutations need the X-Requested-With header", async () => {
    const r = await jane.request("POST", "/api/claims", { body: {}, csrf: false });
    assert.equal(r.status, 403);
  });

  let receiptId;
  let claimId;

  test("receipts are checked by content and kept private", async () => {
    const bad = await jane.request("POST", "/api/receipts", { raw: Buffer.from("<html><script>alert(1)</script></html>"), type: "image/jpeg" });
    assert.equal(bad.status, 415);
    const heic = await jane.request("POST", "/api/receipts", { raw: Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypheic"), Buffer.alloc(20)]) });
    assert.match(heic.json.error, /HEIC/);
    const up = await jane.request("POST", "/api/receipts", { raw: JPEG, type: "image/jpeg" });
    assert.equal(up.status, 201, up.text);
    receiptId = up.json.receipt.id;
    const mine = await jane.get(`/api/receipts/${receiptId}`);
    assert.equal(mine.status, 200);
    assert.equal(mine.headers.get("content-type"), "image/jpeg");
    assert.equal((await luis.get(`/api/receipts/${receiptId}`)).status, 404, "not someone else's");
    assert.equal((await new Client().get(`/api/receipts/${receiptId}`)).status, 401);
    assert.equal((await admin.get(`/api/receipts/${receiptId}`)).status, 200, "admins see every receipt");
  });

  test("an employee submits a claim and sees their budget", async () => {
    const missing = await jane.post("/api/claims", { date: "2026-12-20", amount: "abc" });
    assert.equal(missing.status, 400);
    assert.ok(missing.json.fieldErrors.date && missing.json.fieldErrors.amount && missing.json.fieldErrors.merchant);
    // someone else's receipt can't be attached
    assert.equal((await luis.post("/api/claims", { date: "2026-12-10", amount: "10", merchant: "X", category: "travel-meals", description: "x", receiptId })).status, 400);
    // the policy's own words aren't a business reason, and account support needs its details
    const vague = await jane.post("/api/claims", { date: "2026-12-10", amount: "80", merchant: "Bern's", category: "account-support", description: "Good meeting" });
    assert.ok(vague.json.fieldErrors.description && vague.json.fieldErrors["details.account"] && vague.json.fieldErrors["details.objective"]);

    const r = await jane.post("/api/claims", { date: "2026-12-10", amount: "$420.00", merchant: "Delta", category: "airfare", description: "Flight to Tampa for the Bern's tasting", details: { approvedBy: "Allie", approvalNote: "Text 12/1" }, receiptId });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.claim.number, "EX-1001");
    assert.equal(r.json.budget.leftCents, 8000);
    claimId = r.json.claim.id;

    const second = await jane.post("/api/claims", { date: "2026-12-11", amount: "120", merchant: "Bern's Steak House", category: "account-support", description: "Bar staff training on the new rum", details: { account: "Bern's, Tampa", attendees: "Sam (bar manager), Ana (bartender)", guests: 3, objective: "train-staff", result: "Staff trained; rum on the back bar", nextAction: "Check the cocktail menu draft", followUpDate: "2027-01-10", market: "standard" } });
    assert.equal(second.status, 201, second.text);
    assert.equal(second.json.claim.status, "draft");
    assert.equal(sent.length, 0, "nothing goes out until the report is sent");
    assert.equal((await admin.get("/api/admin/claims")).json.claims.length, 0, "admins don't see a report before it's sent");

    let me = await jane.get("/api/me");
    assert.equal(me.json.claims.length, 2);
    assert.equal(me.json.budget.over, true);
    const december = me.json.reports.find((rep) => rep.month === "2026-12");
    assert.deepEqual([december.due, december.state, december.draftCount], ["2027-01-05", "open", 2]);
    assert.ok(me.json.claims.find((c) => c.merchant === "Bern's Steak House").flags.some((f) => /itemized receipt/.test(f)));

    const sentReport = await jane.post("/api/reports/2026-12/submit", {});
    assert.equal(sentReport.status, 200, sentReport.text);
    assert.equal(sentReport.json.sent, 2);
    const last = sent.at(-1);
    assert.equal(last.event, "report.submitted");
    assert.ok(last.flags.some((f) => /Account support needs an itemized receipt/.test(f)));
    assert.ok(last.flags.some((f) => /Over budget this month by \$40\.00/.test(f)));
    assert.equal((await jane.post("/api/reports/2026-12/submit", {})).status, 409, "nothing new to send");
    me = await jane.get("/api/me");
    assert.ok(me.json.claims.every((c) => c.status === "submitted"));
    assert.equal((await luis.get("/api/me")).json.claims.length, 0, "each person sees only their own");
  });

  test("employees can't touch each other's claims", async () => {
    assert.equal((await luis.put(`/api/claims/${claimId}`, { date: "2026-12-10", amount: "1", merchant: "x", category: "travel-meals", description: "x" })).status, 404);
    assert.equal((await luis.del(`/api/claims/${claimId}`)).status, 404);
    assert.equal((await jane.get("/api/admin/claims")).status, 401, "employees aren't admins");
  });

  test("admin declines, employee fixes and resubmits, admin approves and pays", async () => {
    const list = await admin.get("/api/admin/claims?status=submitted");
    assert.equal(list.json.claims.length, 2);
    const flagged = list.json.claims.find((c) => c.number === "EX-1002");
    assert.ok(flagged.flags.length >= 2);

    assert.equal((await admin.post("/api/admin/claims/decide", { ids: [claimId], status: "declined" })).status, 400, "declining needs a reason");
    const declined = await admin.post("/api/admin/claims/decide", { ids: [claimId], status: "declined", note: "Add the boarding pass" });
    assert.equal(declined.status, 200);
    assert.equal(sent.at(-1).event, "claim.declined");

    const up = await jane.request("POST", "/api/receipts", { raw: PNG, type: "image/png" });
    const fixed = await jane.put(`/api/claims/${claimId}`, { date: "2026-12-10", amount: "420", merchant: "Delta", category: "airfare", description: "Flight to Tampa, with boarding pass", details: { approvedBy: "Allie" }, receiptId: up.json.receipt.id });
    assert.equal(fixed.status, 200, fixed.text);
    assert.equal(fixed.json.claim.status, "submitted");
    assert.equal(sent.at(-1).event, "claim.resubmitted");
    assert.equal((await jane.get(`/api/receipts/${receiptId}`)).status, 404, "the replaced receipt is deleted");

    const approve = await admin.post("/api/admin/claims/decide", { ids: [claimId], status: "approved" });
    assert.equal(approve.json.changed, 1);
    assert.equal((await jane.put(`/api/claims/${claimId}`, { date: "2026-12-10", amount: "1", merchant: "x", category: "travel-meals", description: "x" })).status, 409, "approved claims are locked");

    const all = (await admin.get("/api/admin/claims")).json.claims;
    const other = all.find((c) => c.number === "EX-1002");
    assert.equal((await admin.post("/api/admin/claims/pay", { ids: [claimId, other.id], reference: "Payroll 12/31" })).status, 409, "only approved claims can be paid");
    const paid = await admin.post("/api/admin/claims/pay", { ids: [claimId], reference: "Payroll 12/31" });
    assert.equal(paid.json.totalCents, 42000);
    assert.equal(sent.at(-1).event, "claim.paid");
    const mine = (await jane.get("/api/me")).json.claims.find((c) => c.id === claimId);
    assert.equal(mine.status, "paid");
    assert.equal(mine.payment.reference, "Payroll 12/31");

    const reopen = await admin.post("/api/admin/claims/decide", { ids: [claimId], status: "submitted" });
    assert.equal(reopen.status, 409, "a paid claim goes back to approved first");
  });

  test("spending report and CSV", async () => {
    const r = await admin.get("/api/admin/spending?from=2026-12-01&to=2026-12-31");
    const row = r.json.people.find((p) => p.personId === janeId);
    assert.equal(row.totalCents, 54000);
    assert.equal(row.byStatus.paid, 42000);
    assert.equal(row.byStatus.submitted, 12000);
    assert.equal(row.budget.over, true);
    assert.equal(r.json.byCategory.airfare, 42000);
    const csv = await admin.get("/api/admin/claims.csv");
    assert.match(csv.headers.get("content-type"), /text\/csv/);
    assert.match(csv.text, /"EX-1001","December 2026","Paid","Jane Smith","jane@td.com","2026-12-10","Delta"/);
  });

  test("a report more than 30 days late locks until an admin reopens it", async () => {
    // Today is Dec 15: October's report was due Nov 5 and closed Dec 5.
    const october = { date: "2026-10-20", amount: "45", merchant: "Shell", category: "ground-transportation", description: "Fuel for the Naples market day" };
    const locked = await jane.post("/api/claims", october);
    assert.equal(locked.status, 409);
    assert.match(locked.json.error, /October 2026 report closed/);

    // November's was due Dec 5: late, but still accepted, and admins see it overdue
    const nov = await jane.post("/api/claims", { ...october, date: "2026-11-20" });
    assert.equal(nov.status, 201, nov.text);
    const overdue = (await admin.get("/api/admin/claims")).json.overdue;
    assert.deepEqual(overdue.map((o) => [o.month, o.state]), [["2026-11", "late"]]);

    assert.equal((await jane.post("/api/admin/reports/reopen", { personId: janeId, month: "2026-10" })).status, 401);
    const reopen = await admin.post("/api/admin/reports/reopen", { personId: janeId, month: "2026-10" });
    assert.equal(reopen.status, 200, reopen.text);
    assert.equal((await jane.post("/api/claims", october)).status, 201);
    const sentLate = await jane.post("/api/reports/2026-10/submit", {});
    assert.equal(sentLate.json.late, true);
    assert.equal(sent.at(-1).event, "report.submitted");
    // once sent, it locks again
    assert.equal((await jane.post("/api/claims", october)).status, 409);
    assert.equal((await jane.post("/api/reports/2026-11/submit", {})).json.late, true);
  });

  test("a receipt is read to fill in the form, keeping only sensible values", async () => {
    assert.equal((await jane.get("/api/me")).json.scanOn, true);
    const up = await jane.request("POST", "/api/receipts", { raw: JPEG, type: "image/jpeg" });
    const id = up.json.receipt.id;
    scanReply = { isReceipt: true, merchant: "  Hotel  Haya ", date: "2026-12-12", total: "642.18", currency: "USD", category: "lodging", nights: 2, highCostMarket: false };
    const r = await jane.post(`/api/receipts/${id}/scan`, {});
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.fields, { merchant: "Hotel Haya", date: "2026-12-12", amount: "642.18", category: "lodging", nights: 2, market: "standard" });
    const request = scanRequests.at(-1);
    assert.equal(request.model, SCAN_MODEL);
    assert.equal(request.output_config.format.type, "json_schema");
    const media = request.messages[0].content[0];
    assert.deepEqual([media.type, media.source.media_type, media.source.data], ["image", "image/jpeg", JPEG.toString("base64")]);
    // someone else's receipt can't be read
    assert.equal((await luis.post(`/api/receipts/${id}/scan`, {})).status, 404);
  });

  test("checkScan drops what doesn't make sense", () => {
    const today = "2026-12-15";
    const { fields, notes } = checkScan({ isReceipt: true, merchant: "Le Bar", date: "2027-03-01", total: "90.00", currency: "EUR", category: "snacks", nights: 3, highCostMarket: true }, today);
    assert.deepEqual(fields, { merchant: "Le Bar" });
    assert.match(notes.join(" "), /in the future/);
    assert.match(notes.join(" "), /EUR/);
    assert.deepEqual(checkScan({ isReceipt: false, merchant: "Cat" }, today), { fields: {}, notes: ["That doesn't look like a receipt."] });
    assert.equal(checkScan({ isReceipt: true, total: "99999999", currency: "USD", category: "account-support", highCostMarket: true }, today).fields.amount, undefined);
    assert.equal(checkScan({ isReceipt: true, category: "account-support", highCostMarket: true }, today).fields.market, "high");
  });

  test("budgets load from a pasted spreadsheet", async () => {
    const r = await admin.post("/api/admin/budgets", {
      text: "email\tbudget\tperiod\njane@td.com\t$2,000\tquarterly\nnew.person@td.com\t300\nghost@td.com\t100",
      period: "month",
      addMissing: false,
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.updated.length, 1);
    assert.deepEqual(r.json.unknown, ["new.person@td.com", "ghost@td.com"]);
    const me = await jane.get("/api/me");
    assert.equal(me.json.budget.period, "quarter");
    assert.equal(me.json.budget.amountCents, 200000);

    const add = await admin.post("/api/admin/budgets", { text: "new.person@td.com, 300", addMissing: true });
    assert.equal(add.json.added.length, 1);
    assert.equal(add.json.added[0].budget.amountCents, 30000);
  });

  test("an employee removes a declined expense; removing someone signs them out", async () => {
    const claims = (await jane.get("/api/me")).json.claims;
    const waiting = claims.find((c) => c.status === "submitted");
    const count = claims.length;
    assert.equal((await jane.del(`/api/claims/${waiting.id}`)).status, 409, "a sent report's lines stay unless declined");
    await admin.post("/api/admin/claims/decide", { ids: [waiting.id], status: "declined", note: "Duplicate" });
    assert.equal((await jane.del(`/api/claims/${waiting.id}`)).status, 200);
    assert.equal((await jane.get("/api/me")).json.claims.length, count - 1);

    assert.equal((await admin.del(`/api/admin/team/${luisId}`)).status, 200);
    assert.equal((await luis.get("/api/me")).status, 401);
  });

  test("the team table saves edits and new rows in one go", async () => {
    const before = (await admin.get("/api/admin/team")).json.people;
    const janeRow = before.find((p) => p.email === "jane@td.com");
    const newRow = before.find((p) => p.email === "new.person@td.com");
    const rows = [
      { id: janeRow.id, name: "Jane Smith-Ray", email: "jane@td.com", budget: { amount: "750", period: "month" } },
      { id: newRow.id, name: newRow.name, email: "new.person@td.com", budget: { amount: "", period: "month" } },
      { name: "Kai Lee", email: "KAI@td.com", budget: { amount: "$1,000", period: "quarter" } },
      { name: "", email: "", budget: { amount: "", period: "month" } },
    ];

    const bad = await admin.put("/api/admin/team", {
      rows: [...rows.slice(0, 2), { name: "Dup", email: "jane@td.com", budget: { amount: "abc", period: "month" } }],
    });
    assert.equal(bad.status, 400, bad.text);
    assert.match(bad.json.fieldErrors["rows.2.email"], /Row 1/);
    assert.ok(bad.json.fieldErrors["rows.2.budget"]);
    assert.equal((await admin.get("/api/admin/team")).json.people.length, before.length, "nothing saved on error");

    const r = await admin.put("/api/admin/team", { rows, invite: true });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.added.length, 1);
    assert.equal(r.json.updated.length, 2);
    assert.equal(r.json.invites.length, 1, "only the new person is invited");

    const people = (await admin.get("/api/admin/team")).json.people;
    assert.equal(people.length, before.length + 1);
    assert.equal(people.find((p) => p.id === janeRow.id).name, "Jane Smith-Ray");
    assert.equal(people.find((p) => p.id === janeRow.id).budget.amountCents, 75000);
    assert.equal(people.find((p) => p.id === newRow.id).budget, null, "a blank budget clears it");
    const kai = people.find((p) => p.email === "kai@td.com");
    assert.deepEqual([kai.budget.amountCents, kai.budget.period], [100000, "quarter"]);
  });

  test("brand pull-through comes out of a state's brand budget, not the rep's T&E", async () => {
    // $2 a case on November's sales makes December's budgets.
    const dup = await admin.put("/api/admin/brand-sales", { month: "2026-11", rate: "2", rows: [{ state: "FL", cases: "2500" }, { state: "fl", cases: "10" }] });
    assert.equal(dup.status, 400, dup.text);
    assert.ok(dup.json.fieldErrors["brand.1.state"]);
    assert.ok((await admin.put("/api/admin/brand-sales", { month: "2027-01", rate: "2", rows: [{ state: "FL", cases: "1" }] })).json.fieldErrors.month, "no future months");
    assert.ok((await admin.put("/api/admin/brand-sales", { month: "2026-11", rate: "2", rows: [{ state: "FL", cases: "lots" }] })).json.fieldErrors["brand.0.cases"]);
    // October's sales set November's budgets; Texas has none for December.
    assert.equal((await admin.put("/api/admin/brand-sales", { month: "2026-10", rate: "2.00", rows: [{ state: "TX", cases: "300" }] })).status, 200);
    const saved = await admin.put("/api/admin/brand-sales", { month: "2026-11", rate: "2.00", rows: [{ state: "Florida", cases: "2,500" }, { state: "GA", cases: "1000" }, { state: "", cases: "" }] });
    assert.equal(saved.status, 200, saved.text);
    assert.deepEqual(saved.json.brandSales["2026-11"].cases, { FL: 2500, GA: 1000 });
    assert.deepEqual(
      saved.json.brand.map((b) => [b.state, b.loaded, b.amountCents, b.cases ?? null]),
      [["FL", true, 500000, 2500], ["GA", true, 200000, 1000], ["TX", false, 0, null]]
    );

    // Jane may charge Florida only; with no states, any budgeted state.
    const janeRow = (await admin.get("/api/admin/team")).json.people.find((p) => p.email === "jane@td.com");
    const badState = await admin.put("/api/admin/team", { rows: [{ id: janeRow.id, name: janeRow.name, email: janeRow.email, states: "FL, Narnia", budget: { amount: "750", period: "month" } }] });
    assert.ok(badState.json.fieldErrors["rows.0.states"]);
    assert.equal((await admin.put("/api/admin/team", { rows: [{ id: janeRow.id, name: janeRow.name, email: janeRow.email, states: "florida", budget: { amount: "750", period: "month" } }] })).status, 200);
    assert.deepEqual((await admin.get("/api/admin/team")).json.people.find((p) => p.id === janeRow.id).states, ["FL"]);

    const before = (await jane.get("/api/me")).json;
    assert.deepEqual(before.brand.map((b) => b.state), ["FL"]);

    const line = { date: "2026-12-14", amount: "60", merchant: "Bern's Steak House", category: "brand-pull", description: "Rounds of the rum daiquiri for the bar team", details: { account: "Bern's, Tampa", state: "GA" } };
    const wrong = await jane.post("/api/claims", line);
    assert.equal(wrong.status, 400);
    assert.match(wrong.json.fieldErrors["details.state"], /Florida/);
    const noAccount = await jane.post("/api/claims", { ...line, details: { state: "FL" } });
    assert.ok(noAccount.json.fieldErrors["details.account"]);
    const ok = await jane.post("/api/claims", { ...line, details: { account: "Bern's, Tampa", state: "FL" } });
    assert.equal(ok.status, 201, ok.text);
    assert.equal(ok.json.budget.usedCents, before.budget.usedCents, "the T&E budget doesn't move");
    assert.equal(ok.json.brand[0].usedCents, 6000);

    await admin.put("/api/admin/team", { rows: [{ id: janeRow.id, name: janeRow.name, email: janeRow.email, states: "", budget: { amount: "750", period: "month" } }] });
    assert.deepEqual((await jane.get("/api/me")).json.brand.map((b) => b.state), ["FL", "GA", "TX"]);
    const big = await jane.post("/api/claims", { ...line, amount: "2100", details: { account: "Ponce City Market, Atlanta", state: "GA", approvedBy: "Allie" } });
    assert.equal(big.status, 201, big.text);
    assert.equal((await jane.post("/api/reports/2026-12/submit", {})).status, 200);
    assert.ok(sent.at(-1).flags.some((f) => /Over the Georgia brand budget this month by \$100\.00/.test(f)), JSON.stringify(sent.at(-1)));

    const spending = (await admin.get("/api/admin/spending?from=2026-12-01&to=2026-12-31")).json;
    const fl = spending.brand.find((b) => b.state === "FL");
    const ga = spending.brand.find((b) => b.state === "GA");
    assert.deepEqual([fl.totalCents, fl.budget.leftCents, ga.totalCents, ga.budget.over], [6000, 494000, 210000, true]);
    assert.equal(spending.brandCents, 216000);
    assert.ok(!spending.people.some((p) => p.byCategory["brand-pull"]), "brand lines aren't in anyone's T&E");
    const csv = (await admin.get("/api/admin/claims.csv")).text;
    assert.match(csv, /"Brand Pull-Through","Brand","FL","60.00"/);

    // Loading November again without Georgia keeps its lines but closes it to new ones.
    await admin.put("/api/admin/brand-sales", { month: "2026-11", rate: "2", rows: [{ state: "FL", cases: "2500" }] });
    assert.deepEqual((await jane.get("/api/me")).json.brand.map((b) => b.state), ["FL", "TX"]);
    assert.equal((await jane.post("/api/claims", { ...line, details: { account: "x", state: "GA" } })).status, 400);
  });

  test("a team member ticked as Admin signs in to the console with their own login", async () => {
    const people = (await admin.get("/api/admin/team")).json.people;
    const rows = people.map((p) => ({ id: p.id, name: p.name, email: p.email, isAdmin: p.email === "jane@td.com", budget: { amount: p.budget ? String(p.budget.amountCents / 100) : "", period: p.budget?.period ?? "month" } }));
    const saved = await admin.put("/api/admin/team", { rows });
    assert.equal(saved.status, 200, saved.text);
    assert.equal((await admin.get("/api/admin/team")).json.people.find((p) => p.email === "jane@td.com").isAdmin, true);

    const janeAdmin = new Client();
    assert.equal((await janeAdmin.post("/api/admin/session", { email: "jane@td.com", password: "wrong" })).status, 401);
    const ok = await janeAdmin.post("/api/admin/session", { email: "jane@td.com", password: "mango season 2026" });
    assert.equal(ok.status, 200, ok.text);
    const session = await janeAdmin.get("/api/admin/session");
    assert.equal(session.json.admin.name, "Jane Smith-Ray");
    assert.equal(session.json.admin.owner, false);

    // nobody approves or pays their own claims
    const own = (await jane.get("/api/me")).json.claims[0];
    const self = await janeAdmin.post("/api/admin/claims/decide", { ids: [own.id], status: "submitted" });
    assert.equal(self.status, 403, self.text);
    // and can't take away their own admin access
    const selfRows = rows.map((r) => ({ ...r, isAdmin: false }));
    assert.equal((await janeAdmin.put("/api/admin/team", { rows: selfRows })).status, 400);

    // unticking ends the session at once and blocks signing in again
    assert.equal((await admin.put("/api/admin/team", { rows: selfRows })).status, 200);
    assert.equal((await janeAdmin.get("/api/admin/session")).status, 401);
    assert.equal((await new Client().post("/api/admin/session", { email: "jane@td.com", password: "mango season 2026" })).status, 403);
    assert.equal((await jane.get("/api/me")).status, 200, "their employee login still works");
  });

  test("the team table needs the CSRF header", async () => {
    const r = await admin.request("PUT", "/api/admin/team", { body: { rows: [] }, csrf: false });
    assert.equal(r.status, 403);
  });

  test("pages: employees are sent to sign in, admin page is open", async () => {
    const r = await new Client().get("/expenses");
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "/?next=%2Fexpenses");
    assert.equal((await new Client().get("/admin")).status, 200);
    assert.equal((await jane.get("/")).status, 302);
    assert.equal((await new Client().get("/assets/../server.mjs")).status, 404);
  });
});

describe("first report month", () => {
  let startServer;
  let startDir;
  let now = "2026-12-15T15:00:00Z";
  const owner = new Client();
  const mia = new Client();
  const call = async (client, method, url, body) => {
    const saved = base;
    base = `http://127.0.0.1:${startServer.address().port}`;
    try {
      return await client.request(method, url, { body });
    } finally {
      base = saved;
    }
  };
  const taxi = (date) => ({ date, amount: "18.00", merchant: "Airport taxi", category: "ground-transportation", description: "Airport to the Tampa market visit", details: {} });

  before(async () => {
    startDir = await mkdtemp(path.join(os.tmpdir(), "expenses-start-"));
    const handler = await createApp({
      store: await openStore({ dataDir: startDir }),
      config: { adminPassword: ADMIN_PASSWORD, publicDir: path.join(ROOT, "public"), cookieSecure: "never", failureDelayMs: 0, timeZone: "America/New_York", firstReportMonth: "2027-01" },
      clock: () => new Date(now),
      scanner: createScanner({ client: fakeClaude }),
    });
    startServer = http.createServer(handler);
    await new Promise((resolve) => startServer.listen(0, resolve));
  });

  after(async () => {
    await new Promise((resolve) => startServer.close(resolve));
    await rm(startDir, { recursive: true, force: true });
  });

  test("nothing before January 2027 goes on a report, and earlier months don't show", async () => {
    assert.equal((await call(owner, "POST", "/api/admin/session", { name: "Allie", password: ADMIN_PASSWORD })).status, 200);
    const added = await call(owner, "POST", "/api/admin/team", { entries: "Mia Lopez, mia@td.com", invite: false });
    assert.equal(added.status, 200, added.text);
    assert.equal((await call(mia, "POST", "/api/session", { email: "mia@td.com", code: added.json.added[0].code })).status, 200);

    // Before the start: only January shows, as upcoming, and December can't be added to.
    let me = await call(mia, "GET", "/api/me");
    assert.equal(me.json.reportsStart, "2027-01");
    assert.deepEqual(me.json.reports.map((r) => [r.month, r.upcoming]), [["2027-01", true]]);
    const early = await call(mia, "POST", "/api/claims", taxi("2026-12-10"));
    assert.equal(early.status, 400, early.text);
    assert.match(early.text, /start with January 2027/);

    // In January: January's report is open and December stays out of view.
    now = "2027-01-20T15:00:00Z";
    const made = await call(mia, "POST", "/api/claims", taxi("2027-01-12"));
    assert.equal(made.status, 201, made.text);
    me = await call(mia, "GET", "/api/me");
    assert.deepEqual(me.json.reports.map((r) => [r.month, r.upcoming, r.draftCount]), [["2027-01", false, 1]]);

    // A January line can't be moved back into December.
    const moved = await call(mia, "PUT", `/api/claims/${made.json.claim.id}`, taxi("2026-12-30"));
    assert.equal(moved.status, 400, moved.text);
    assert.equal((await call(mia, "POST", "/api/reports/2027-01/submit", {})).status, 200);
  });
});

describe("get the app", () => {
  test("the /app page is public and the invite email links to it", async () => {
    const page = await new Client().get("/app");
    assert.equal(page.status, 200);
    assert.match(page.text, /Add to Home Screen/);
    const { inviteEmail } = await import("../src/email.mjs");
    const mail = inviteEmail({ name: "Mia Lopez", email: "mia@td.com" }, { link: "https://expenses.example.com/welcome#abc" });
    assert.ok(JSON.stringify(mail.blocks).includes("https://expenses.example.com/app"));
    const reset = inviteEmail({ name: "Mia Lopez", email: "mia@td.com", passwordSetAt: "2027-01-02" }, { link: "https://expenses.example.com/welcome#abc" });
    assert.equal(JSON.stringify(reset.blocks).includes("/app"), false);
  });
});
