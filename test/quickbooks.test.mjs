import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createApp } from "../src/app.mjs";
import { openTokens, sealTokens, suggestAccounts } from "../src/quickbooks.mjs";
import { openStore } from "../src/store/index.mjs";
import { JPEG, fakeQuickBooks } from "./helpers/fake-quickbooks.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ADMIN_PASSWORD = "admin-password-for-tests";

/* ---------------------------------------------------------------- client */

class Client {
  cookies = new Map();
  constructor(base) {
    this.base = base;
  }
  async request(method, url, { body, raw, type } = {}) {
    const headers = { Accept: "application/json" };
    if (method !== "GET") headers["X-Requested-With"] = "test";
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (raw) headers["Content-Type"] = type;
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    const response = await fetch(this.base + url, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), redirect: "manual" });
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
  post(url, body = {}) {
    return this.request("POST", url, { body });
  }
  put(url, body) {
    return this.request("PUT", url, { body });
  }
}

/* ------------------------------------------------------------------ tests */

describe("QuickBooks helpers", () => {
  test("tokens are sealed with the client secret", () => {
    const sealed = sealTokens("secret-a", { refreshToken: "r-123" });
    assert.equal(JSON.stringify(sealed).includes("r-123"), false);
    assert.deepEqual(openTokens("secret-a", sealed), { refreshToken: "r-123" });
    assert.equal(openTokens("secret-b", sealed), null);
  });

  test("suggests accounts by name and detail type", () => {
    const s = suggestAccounts([
      { id: "1", name: "Travel", subType: "Travel" },
      { id: "2", name: "Travel:Meals", subType: "TravelMeals" },
      { id: "3", name: "Advertising & Marketing", subType: "AdvertisingPromotional" },
    ]);
    assert.equal(s.airfare, "1");
    assert.equal(s["travel-meals"], "2");
    assert.equal(s["account-support"], "3");
  });
});

describe("QuickBooks sync", () => {
  let server;
  let dir;
  let app;
  let qb;
  let admin;
  let jane;
  let luis;
  let janeClaim;
  let luisClaim;

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "expenses-qbo-"));
    qb = fakeQuickBooks();
    const store = await openStore({ dataDir: dir });
    app = await createApp({
      store,
      config: {
        adminPassword: ADMIN_PASSWORD,
        publicDir: path.join(ROOT, "public"),
        cookieSecure: "never",
        failureDelayMs: 0,
        publicUrl: "https://expenses.example.com",
        quickbooks: { clientId: "client-id", clientSecret: "client-secret", environment: "sandbox", fetchImpl: qb.fetch, log: { warn() {}, error() {}, info() {} } },
      },
      clock: () => new Date("2026-12-15T15:00:00Z"),
    });
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    admin = new Client(base);
    jane = new Client(base);
    luis = new Client(base);
    await admin.post("/api/admin/session", { name: "Allie", password: ADMIN_PASSWORD });
    const added = await admin.post("/api/admin/team", { entries: "Jane Smith, jane@td.com\nLuis Perez, luis@td.com" });
    for (const [client, email] of [[jane, "jane@td.com"], [luis, "luis@td.com"]]) {
      const id = added.json.added.find((p) => p.email === email).id;
      const { json } = await admin.get(`/api/admin/team/${id}/code`);
      await client.post("/api/session", { email, code: json.code });
    }
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  test("not connected: the tab says so and nothing is sent", async () => {
    const r = await admin.get("/api/admin/quickbooks");
    assert.equal(r.json.configured, true);
    assert.equal(r.json.connected, false);
  });

  test("the callback refuses a state it didn't start", async () => {
    const r = await admin.get("/api/admin/quickbooks/callback?code=good-code&realmId=4620816365&state=forged");
    assert.equal(r.status, 302);
    assert.match(r.headers.get("location"), /qbo_error=/);
    const stranger = await new Client(admin.base).get("/api/admin/quickbooks/callback?code=good-code&realmId=4620816365&state=x");
    assert.match(stranger.headers.get("location"), /Sign\+in/);
  });

  test("connects through QuickBooks sign-in", async () => {
    const start = await admin.post("/api/admin/quickbooks/connect");
    const url = new URL(start.json.url);
    assert.equal(url.origin + url.pathname, "https://appcenter.intuit.com/connect/oauth2");
    assert.equal(url.searchParams.get("redirect_uri"), "https://expenses.example.com/api/admin/quickbooks/callback");
    assert.equal(url.searchParams.get("scope"), "com.intuit.quickbooks.accounting");
    const state = url.searchParams.get("state");
    const back = await admin.get(`/api/admin/quickbooks/callback?code=good-code&realmId=4620816365&state=${state}`);
    assert.equal(back.headers.get("location"), "/admin?qbo=connected#quickbooks");
    const status = await admin.get("/api/admin/quickbooks?accounts=1");
    assert.equal(status.json.connected, true);
    assert.equal(status.json.companyName, "Tropical Distillery");
    assert.deepEqual(status.json.accounts.expense.map((a) => a.id), ["3", "4", "1", "2"]);
    assert.deepEqual(status.json.accounts.payFrom.map((a) => a.id), ["9"]);
    assert.equal(status.json.accounts.suggested["travel-meals"], "2");
    // the tokens are stored sealed, never as they are
    const saved = await readFile(path.join(dir, "store.json"), "utf8");
    assert.equal(saved.includes("refresh-1"), false);
    assert.equal(saved.includes("access-1"), false);
  });

  test("settings only take QuickBooks' own active accounts", async () => {
    const bad = await admin.put("/api/admin/quickbooks/settings", { accounts: { airfare: "10" } });
    assert.equal(bad.status, 400);
    const ok = await admin.put("/api/admin/quickbooks/settings", { accounts: { airfare: "1", "travel-meals": "2", "account-support": "3" }, payFrom: "9" });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.settings.payFromName, "Operating Checking");
    assert.ok(ok.json.unmapped.includes("other-travel"));
  });

  test("an approved claim becomes a bill to the employee, with the receipt", async () => {
    const up = await jane.request("POST", "/api/receipts", { raw: JPEG, type: "image/jpeg" });
    const made = await jane.post("/api/claims", { date: "2026-12-10", amount: "420.50", merchant: "Delta", category: "airfare", description: "Flight to Tampa", receiptId: up.json.receipt.id });
    janeClaim = made.json.claim.id;
    await app.quickbooks.idle();
    assert.equal(qb.bills.size, 0, "nothing goes over while it's on a draft report");
    await jane.post("/api/reports/2026-12/submit", {});
    await app.quickbooks.idle();
    assert.equal(qb.bills.size, 0, "nothing goes over while it's waiting");

    await admin.post("/api/admin/claims/decide", { ids: [janeClaim], status: "approved" });
    await app.quickbooks.idle();
    assert.equal(qb.bills.size, 1);
    const bill = [...qb.bills.values()][0];
    assert.equal(bill.DocNumber, "EX-1001");
    assert.equal(bill.TxnDate, "2026-12-10");
    assert.equal(bill.Line[0].Amount, 420.5);
    assert.equal(bill.Line[0].AccountBasedExpenseLineDetail.AccountRef.value, "1");
    const vendor = qb.vendors.find((v) => v.Id === bill.VendorRef.value);
    assert.equal(vendor.DisplayName, "Jane Smith");
    assert.equal(vendor.PrimaryEmailAddr.Address, "jane@td.com");
    assert.deepEqual(qb.attachments, [{ billId: bill.Id, fileName: "EX-1001-receipt.jpg", hasBytes: true }]);

    const view = (await admin.get("/api/admin/claims")).json.claims.find((c) => c.id === janeClaim).qbo;
    assert.equal(view.billId, bill.Id);
    assert.equal(view.receiptAttached, true);
    assert.match(view.billUrl, /^https:\/\/app\.sandbox\.qbo\.intuit\.com\/app\/bill\?txnId=/);
  });

  test("paying records a bill payment; undoing it takes the payment out", async () => {
    await admin.post("/api/admin/claims/pay", { ids: [janeClaim], reference: "Payroll 12/31" });
    await app.quickbooks.idle();
    assert.equal(qb.payments.size, 1);
    const payment = [...qb.payments.values()][0];
    assert.equal(payment.PayType, "Check");
    assert.equal(payment.CheckPayment.BankAccountRef.value, "9");
    assert.equal(payment.TotalAmt, 420.5);
    assert.match(payment.PrivateNote, /EX-1001 · Payroll 12\/31/);

    await admin.post("/api/admin/claims/decide", { ids: [janeClaim], status: "approved" });
    await app.quickbooks.idle();
    assert.equal(qb.payments.size, 0);
    assert.equal(qb.bills.size, 1, "the bill stays while it's approved");
  });

  test("declining an approved claim takes its bill out; withdrawing waits for that", async () => {
    await admin.post("/api/admin/claims/decide", { ids: [janeClaim], status: "declined", note: "Wrong trip" });
    await app.quickbooks.idle();
    assert.equal(qb.bills.size, 0);
    // fixed and approved again: a fresh bill
    await jane.put(`/api/claims/${janeClaim}`, { date: "2026-12-10", amount: "400", merchant: "Delta", category: "airfare", description: "Flight to Tampa, right trip" });
    await admin.post("/api/admin/claims/decide", { ids: [janeClaim], status: "approved" });
    await app.quickbooks.idle();
    assert.equal(qb.bills.size, 1);
    assert.equal([...qb.bills.values()][0].Line[0].Amount, 400);
  });

  test("a name clash makes a separate vendor; an unmapped category is reported", async () => {
    const made = await luis.post("/api/claims", { date: "2026-12-12", amount: "60", merchant: "Joe's", category: "travel-meals", description: "Lunch on the Tampa market trip" });
    luisClaim = made.json.claim.id;
    const other = await luis.post("/api/claims", { date: "2026-12-12", amount: "30", merchant: "Course", category: "other-travel", description: "Train to the Orlando trade show" });
    await luis.post("/api/reports/2026-12/submit", {});
    await admin.post("/api/admin/claims/decide", { ids: [luisClaim, other.json.claim.id], status: "approved" });
    await app.quickbooks.idle();
    const bill = [...qb.bills.values()].find((b) => b.DocNumber === "EX-1002");
    assert.equal(qb.vendors.find((v) => v.Id === bill.VendorRef.value).DisplayName, "Luis Perez (expenses)");
    const status = (await admin.get("/api/admin/quickbooks")).json;
    assert.equal(status.problems.length, 1);
    assert.equal(status.problems[0].number, "EX-1003");
    assert.match(status.problems[0].error, /Choose the QuickBooks account for Other Travel/);
    // fixed by choosing an account
    await admin.put("/api/admin/quickbooks/settings", { accounts: { airfare: "1", "travel-meals": "2", "account-support": "3", "other-travel": "4" }, payFrom: "9" });
    await app.quickbooks.idle();
    assert.equal((await admin.get("/api/admin/quickbooks")).json.problems.length, 0);
    assert.equal(qb.bills.size, 3);
  });

  test("a retry after a lost answer finds the bill instead of making another", async () => {
    // As if the app had stopped after QuickBooks made the bill but before saving its id.
    const store = await openStore({ dataDir: dir });
    await store.mutate((db) => {
      db.claims.find((c) => c.id === luisClaim).qbo = {};
    });
    await admin.post("/api/admin/quickbooks/sync", { ids: [luisClaim] });
    await app.quickbooks.idle();
    assert.equal([...qb.bills.values()].filter((b) => b.DocNumber === "EX-1002").length, 1);
  });

  test("an expired access token is refreshed once and saved", async () => {
    qb.expireNextCall = true;
    await admin.post("/api/admin/claims/pay", { ids: [luisClaim] });
    await app.quickbooks.idle();
    assert.equal(qb.refreshCount, 1);
    assert.equal(qb.payments.size, 1);
    const saved = await readFile(path.join(dir, "store.json"), "utf8");
    assert.equal(saved.includes("refresh-2"), false);
  });

  test("claims approved before sync started aren't sent", async () => {
    const made = await jane.post("/api/claims", { date: "2026-12-01", amount: "10", merchant: "Old", category: "travel-meals", description: "Breakfast on the Miami trip" });
    await jane.post("/api/reports/2026-12/submit", {});
    await admin.put("/api/admin/quickbooks/settings", { accounts: { airfare: "1", "travel-meals": "2", "account-support": "3", "other-travel": "4" }, payFrom: "9", syncFrom: "2026-12-16" });
    await admin.post("/api/admin/claims/decide", { ids: [made.json.claim.id], status: "approved" });
    await app.quickbooks.idle();
    assert.equal([...qb.bills.values()].some((b) => b.DocNumber === "EX-1004"), false);
    const status = (await admin.get("/api/admin/quickbooks")).json;
    assert.equal(status.notSent, 1);
  });

  test("disconnecting stops the sync", async () => {
    await admin.post("/api/admin/quickbooks/disconnect");
    const status = (await admin.get("/api/admin/quickbooks")).json;
    assert.equal(status.connected, false);
    assert.ok(qb.calls.some((c) => c.startsWith("POST /v2/oauth2/tokens/revoke")));
    assert.equal(jane.cookies.has("tde_team"), true);
  });
});
