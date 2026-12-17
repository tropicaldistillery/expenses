// QuickBooks Online: each approved claim becomes a bill to the employee (as a
// vendor), coded to the expense account chosen for its category, with the
// receipt attached. Marking it paid records a bill payment from the account
// chosen to pay from. Reopening or declining an approved claim takes the bill
// back out; undoing a payment takes the payment out.
//
// Sync runs in the background, one claim at a time, and never holds up an
// approval. Every step can be repeated safely: a bill is found again by its
// claim number and a payment through the bill, so a retry after a failure
// half-way never makes duplicates. Problems are kept on the claim and shown
// in the admin console, with a button to try again.
//
// The OAuth tokens are encrypted with a key made from QBO_CLIENT_SECRET, so
// a copy of the database alone can't reach the books.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

import { CATEGORIES, labelFor } from "../public/assets/shared.js";
import { todayIn } from "./validation.mjs";

const AUTHORIZE_URL = "https://appcenter.intuit.com/connect/oauth2";
const TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const REVOKE_URL = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";
const API = { production: "https://quickbooks.api.intuit.com", sandbox: "https://sandbox-quickbooks.api.intuit.com" };
const APP = { production: "https://app.qbo.intuit.com", sandbox: "https://app.sandbox.qbo.intuit.com" };
const SCOPE = "com.intuit.quickbooks.accounting";
const MINOR_VERSION = 75;

const EXPENSE_TYPES = ["Expense", "Other Expense", "Cost of Goods Sold"];
const PAY_FROM_TYPES = ["Bank", "Credit Card"];

export class QuickBooksError extends Error {
  constructor(message, { code = "", status = 0, auth = false } = {}) {
    super(message);
    this.code = String(code);
    this.status = status;
    this.auth = auth;
  }
}

/* ------------------------------------------------------------ suggestions */

// Words to look for in account names (and QuickBooks' detail types), best first.
const HINTS = {
  airfare: [/airfare|air travel/i, /^travel$/i, /travel(?!.*meal)/i, /TravelExpenses/],
  lodging: [/lodging|hotel/i, /^travel$/i, /travel(?!.*meal)/i],
  "travel-meals": [/travel.*meal|TravelMeals/i, /meals?\b(?!.*entertain)/i, /meal/i],
  "ground-transportation": [/ground|transportation|rideshare|rental car|mileage|parking|toll/i, /vehicle|auto\b/i, /^travel$/i, /travel(?!.*meal)/i],
  "account-support": [/account support|entertain/i, /EntertainmentMeals|Entertainment|PromotionalMeals/, /sampl|tasting|promotion|marketing|advertis/i, /AdvertisingPromotional/],
  "other-travel": [/^travel$/i, /travel(?!.*meal)/i, /reimburs/i],
  "brand-pull": [/brand|depletion|pull.?through/i, /sampl|tasting|promotion|marketing|advertis/i, /AdvertisingPromotional/],
};

/** The likeliest expense account for each category, from the account list. */
export function suggestAccounts(accounts) {
  const out = {};
  for (const category of CATEGORIES) {
    for (const hint of HINTS[category.id] ?? []) {
      const hit = accounts.find((a) => hint.test(a.name) || hint.test(a.subType ?? ""));
      if (hit) {
        out[category.id] = hit.id;
        break;
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------- encryption */

function keyFrom(secret) {
  return createHash("sha256").update(`tropical-expenses:quickbooks-tokens:${secret}`).digest();
}

export function sealTokens(secret, tokens) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFrom(secret), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(tokens), "utf8"), cipher.final()]);
  return { v: 1, iv: iv.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"), data: data.toString("base64url") };
}

export function openTokens(secret, sealed) {
  try {
    const decipher = createDecipheriv("aes-256-gcm", keyFrom(secret), Buffer.from(sealed.iv, "base64url"));
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64url"));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64url")), decipher.final()]).toString("utf8"));
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ plan */

const dollars = (cents) => Math.round(cents) / 100;
const quote = (text) => String(text).replace(/\\/g, "\\\\").replace(/'/g, "\\'");

/** Whether a claim was decided on or after the day sync starts from. */
function decidedSince(claim, settings, timeZone) {
  const at = claim.decision?.at;
  return Boolean(at && settings.syncFrom && todayIn(timeZone, new Date(at)) >= settings.syncFrom);
}

/**
 * What QuickBooks should hold for a claim: a bill while it's approved or
 * paid (if it was approved since sync started, or already has one), and a
 * payment while it's paid, if an account to pay from is chosen.
 */
export function planFor(claim, settings, timeZone) {
  const q = claim.qbo ?? {};
  const live = ["approved", "paid"].includes(claim.status);
  const bill = live && Boolean(q.billId || decidedSince(claim, settings, timeZone));
  const payment = bill && claim.status === "paid" && Boolean(q.paymentId || settings.payFrom);
  return { bill, payment, attach: bill && Boolean(claim.receipt) };
}

export function needsSync(claim, settings, timeZone) {
  const q = claim.qbo ?? {};
  const plan = planFor(claim, settings, timeZone);
  return Boolean(q.replace && q.billId) || plan.bill !== Boolean(q.billId) || plan.payment !== Boolean(q.paymentId) || (plan.attach && !q.attachableId);
}

function blankSettings() {
  return { accounts: {}, accountNames: {}, payFrom: null, payFromName: "", payFromType: "", syncFrom: "" };
}

/* ------------------------------------------------------------------ the sync */

/**
 * @param {object} o
 * @param {string} o.clientId      QBO_CLIENT_ID
 * @param {string} o.clientSecret  QBO_CLIENT_SECRET
 * @param {"production"|"sandbox"} [o.environment]
 * @param {object} o.store
 * @param {string} [o.timeZone]
 */
export function createQuickBooks({
  clientId = "",
  clientSecret = "",
  environment = "production",
  store,
  timeZone = "America/New_York",
  log = console,
  fetchImpl = (...args) => fetch(...args),
  clock = () => new Date(),
}) {
  const configured = Boolean(clientId && clientSecret);
  const env = environment === "sandbox" ? "sandbox" : "production";
  let tokens = null; // decrypted, for the current connection
  let refreshing = null;

  /* ---------------------------------------------------------- state */

  async function state() {
    const db = await store.read();
    const qb = db.quickbooks ?? {};
    return { db, connection: qb.connection ?? null, settings: { ...blankSettings(), ...qb.settings } };
  }

  async function saveConnection(update) {
    await store.mutate((db) => {
      db.quickbooks ??= {};
      db.quickbooks.connection = update(db.quickbooks.connection ?? null);
    });
  }

  /* ---------------------------------------------------------- OAuth */

  function authorizeUrl({ state: nonce, redirectUri }) {
    const params = new URLSearchParams({ client_id: clientId, response_type: "code", scope: SCOPE, redirect_uri: redirectUri, state: nonce });
    return `${AUTHORIZE_URL}?${params}`;
  }

  async function tokenRequest(form) {
    let response;
    try {
      response = await fetchImpl(TOKEN_URL, {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(20000),
      });
    } catch (error) {
      throw new QuickBooksError(`Couldn't reach QuickBooks: ${error.message}`);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token) {
      const invalid = data.error === "invalid_grant" || data.error === "invalid_client";
      throw new QuickBooksError(
        invalid ? "QuickBooks no longer accepts this connection. Reconnect QuickBooks." : `QuickBooks sign-in failed (${data.error || response.status}).`,
        { status: response.status, auth: invalid }
      );
    }
    const now = clock().getTime();
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      accessExpiresAt: now + (Number(data.expires_in) || 3600) * 1000,
      refreshExpiresAt: now + (Number(data.x_refresh_token_expires_in) || 100 * 86400) * 1000,
    };
  }

  /** Finish connecting: the code and company id QuickBooks sent back. */
  async function connect({ code, realmId, redirectUri, by }) {
    if (!/^\d{1,32}$/.test(String(realmId))) throw new QuickBooksError("QuickBooks didn't say which company to connect.");
    const fresh = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
    tokens = fresh;
    const realm = String(realmId);
    let companyName = "";
    try {
      const info = await call("GET", `companyinfo/${realm}`, { realm });
      companyName = info.CompanyInfo?.CompanyName ?? "";
    } catch (error) {
      log.warn?.(`[quickbooks] connected, but couldn't read the company name: ${error.message}`);
    }
    const at = clock().toISOString();
    await store.mutate((db) => {
      db.quickbooks ??= {};
      const old = db.quickbooks.connection;
      db.quickbooks.connection = { realmId: realm, companyName, environment: env, connectedAt: at, connectedBy: by, broken: "", tokens: sealTokens(clientSecret, fresh) };
      // Another company's accounts and vendors mean nothing here.
      if (old && old.realmId !== realm) {
        db.quickbooks.settings = blankSettings();
        db.quickbooks.vendors = {};
        for (const claim of db.claims) delete claim.qbo;
      }
      db.quickbooks.settings = { ...blankSettings(), ...db.quickbooks.settings };
      db.quickbooks.settings.syncFrom ||= todayIn(timeZone, clock());
    });
    return { companyName, realmId: realm };
  }

  async function disconnect() {
    const { connection } = await state();
    const current = connection ? openTokens(clientSecret, connection.tokens) : null;
    if (current?.refreshToken) {
      await fetchImpl(REVOKE_URL, {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ token: current.refreshToken }),
        signal: AbortSignal.timeout(15000),
      }).catch((error) => log.warn?.(`[quickbooks] couldn't revoke the token: ${error.message}`));
    }
    tokens = null;
    await saveConnection(() => null);
  }

  async function accessToken({ force = false } = {}) {
    const { connection } = await state();
    if (!connection) throw new QuickBooksError("QuickBooks isn't connected.", { auth: true });
    if (connection.broken) throw new QuickBooksError(connection.broken, { auth: true });
    tokens ??= openTokens(clientSecret, connection.tokens);
    if (!tokens) {
      const message = "The saved QuickBooks connection can't be read (QBO_CLIENT_SECRET changed?). Reconnect QuickBooks.";
      await saveConnection((c) => c && { ...c, broken: message });
      throw new QuickBooksError(message, { auth: true });
    }
    if (!force && tokens.accessExpiresAt - 60_000 > clock().getTime()) return { token: tokens.accessToken, realm: connection.realmId };
    // One refresh at a time: QuickBooks replaces the refresh token each time.
    refreshing ??= (async () => {
      try {
        const fresh = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refreshToken });
        tokens = fresh;
        await saveConnection((c) => c && { ...c, tokens: sealTokens(clientSecret, fresh) });
      } catch (error) {
        if (error.auth) await saveConnection((c) => c && { ...c, broken: error.message });
        throw error;
      } finally {
        refreshing = null;
      }
    })();
    await refreshing;
    return { token: tokens.accessToken, realm: connection.realmId };
  }

  /* ------------------------------------------------------------ API */

  async function call(method, path, { body, raw, contentType, realm, retried = false } = {}) {
    const auth = realm && tokens ? { token: tokens.accessToken, realm } : await accessToken();
    const join = path.includes("?") ? "&" : "?";
    const url = `${API[env]}/v3/company/${auth.realm}/${path}${join}minorversion=${MINOR_VERSION}`;
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${auth.token}`,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(raw ? { "Content-Type": contentType } : {}),
        },
        body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
        signal: AbortSignal.timeout(30000),
      });
    } catch (error) {
      throw new QuickBooksError(`Couldn't reach QuickBooks: ${error.message}`);
    }
    if (response.status === 401 && !retried && !realm) {
      await accessToken({ force: true });
      return call(method, path, { body, raw, contentType, retried: true });
    }
    const data = await response.json().catch(() => ({}));
    const fault = data.Fault?.Error?.[0];
    if (!response.ok || fault) {
      const detail = fault ? [fault.Message, fault.Detail].filter(Boolean).join(": ") : `HTTP ${response.status}`;
      throw new QuickBooksError(`QuickBooks: ${detail}`, { code: fault?.code ?? "", status: response.status, auth: response.status === 401 });
    }
    return data;
  }

  async function query(entity, where = "") {
    const out = [];
    for (let start = 1; ; start += 1000) {
      const q = `select * from ${entity}${where ? ` where ${where}` : ""} startposition ${start} maxresults 1000`;
      const data = await call("GET", `query?query=${encodeURIComponent(q)}`);
      const rows = data.QueryResponse?.[entity] ?? [];
      out.push(...rows);
      if (rows.length < 1000) return out;
    }
  }

  async function deleteEntity(entity, id) {
    let current;
    try {
      current = await call("GET", `${entity.toLowerCase()}/${encodeURIComponent(id)}`);
    } catch (error) {
      if (error.code === "610" || error.status === 404) return; // already gone
      throw error;
    }
    const record = current[entity];
    if (!record || record.status === "Deleted") return;
    await call("POST", `${entity.toLowerCase()}?operation=delete`, { body: { Id: record.Id, SyncToken: record.SyncToken } });
  }

  /** Expense accounts to code to, and bank or card accounts to pay from. */
  async function listAccounts() {
    const rows = await query("Account", "Active = true");
    const shape = (a) => ({ id: a.Id, name: a.FullyQualifiedName || a.Name, type: a.AccountType, subType: a.AccountSubType ?? "" });
    const byName = (a, b) => a.name.localeCompare(b.name);
    const expense = rows.filter((a) => EXPENSE_TYPES.includes(a.AccountType)).map(shape).sort(byName);
    return { expense, payFrom: rows.filter((a) => PAY_FROM_TYPES.includes(a.AccountType)).map(shape).sort(byName), suggested: suggestAccounts(expense) };
  }

  /* --------------------------------------------------------- vendors */

  // Employees are paid as vendors. One is found by email, then by name, or
  // made; QuickBooks names are unique across customers, employees and
  // vendors, so a clash gets " (expenses)" on the end.
  async function vendorFor(claim) {
    const { db } = await state();
    const known = db.quickbooks?.vendors?.[claim.personId];
    if (known) return known.id;
    const email = claim.requester.email.toLowerCase();
    const name = claim.requester.name.replace(/:/g, " ").trim().slice(0, 90) || email;
    const vendors = await query("Vendor", "Active = true");
    let vendor =
      vendors.find((v) => String(v.PrimaryEmailAddr?.Address ?? "").toLowerCase() === email) ??
      vendors.find((v) => String(v.DisplayName).toLowerCase() === name.toLowerCase() && !v.PrimaryEmailAddr?.Address);
    if (!vendor) {
      const make = (displayName) => call("POST", "vendor", { body: { DisplayName: displayName, PrimaryEmailAddr: { Address: email } } });
      try {
        vendor = (await make(name)).Vendor;
      } catch (error) {
        if (error.code !== "6240") throw error;
        vendor = (await make(`${name} (expenses)`)).Vendor;
      }
    }
    await store.mutate((d) => {
      d.quickbooks ??= {};
      d.quickbooks.vendors ??= {};
      d.quickbooks.vendors[claim.personId] = { id: vendor.Id, name: vendor.DisplayName };
    });
    return vendor.Id;
  }

  /* ----------------------------------------------------- the steps */

  async function ensureBill(claim, settings) {
    const accountId = settings.accounts[claim.category];
    if (!accountId) {
      throw new QuickBooksError(`Choose the QuickBooks account for ${labelFor(CATEGORIES, claim.category)} in the QuickBooks tab.`, { code: "unmapped" });
    }
    const vendorId = await vendorFor(claim);
    const existing = (await query("Bill", `DocNumber = '${quote(claim.number)}'`)).find((b) => b.VendorRef?.value === vendorId);
    if (existing) return existing.Id;
    // Brand pull-through names its state, so marketing can be split by state in QuickBooks.
    const brandNote = claim.category === "brand-pull" && claim.details?.state ? `Brand ${claim.details.state} · ${claim.details.account ?? ""} · ` : "";
    const what = `${brandNote}${claim.merchant}: ${claim.description}`.slice(0, 4000);
    const { Bill } = await call("POST", "bill", {
      body: {
        VendorRef: { value: vendorId },
        TxnDate: claim.date,
        DocNumber: claim.number.slice(0, 21),
        PrivateNote: `Expense claim ${claim.number} from ${claim.requester.name}, approved by ${claim.decision?.by || "admin"}. ${claim.description}`.slice(0, 4000),
        Line: [{ DetailType: "AccountBasedExpenseLineDetail", Amount: dollars(claim.amountCents), Description: what, AccountBasedExpenseLineDetail: { AccountRef: { value: accountId } } }],
      },
    });
    return Bill.Id;
  }

  async function attachReceipt(claim, billId) {
    const file = await store.getReceipt(claim.receipt.id);
    if (!file) return "missing";
    const ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf" }[file.type] ?? "bin";
    const fileName = `${claim.number}-receipt.${ext}`;
    const boundary = `----tropical${randomBytes(12).toString("hex")}`;
    const meta = JSON.stringify({ AttachableRef: [{ EntityRef: { type: "Bill", value: billId }, IncludeOnSend: false }], FileName: fileName, ContentType: file.type });
    const raw = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file_metadata_0"\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file_content_0"; filename="${fileName}"\r\nContent-Type: ${file.type}\r\n\r\n`),
      file.bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const data = await call("POST", "upload", { raw, contentType: `multipart/form-data; boundary=${boundary}` });
    const first = data.AttachableResponse?.[0];
    if (first?.Fault) throw new QuickBooksError(`QuickBooks: ${first.Fault.Error?.[0]?.Message ?? "the receipt didn't attach"}`);
    return first?.Attachable?.Id ?? "attached";
  }

  async function ensurePayment(claim, billId, settings) {
    const { Bill } = await call("GET", `bill/${encodeURIComponent(billId)}`);
    const linked = (Bill.LinkedTxn ?? []).find((t) => String(t.TxnType).startsWith("BillPayment"));
    if (linked) return linked.TxnId;
    const card = settings.payFromType === "Credit Card";
    const { BillPayment } = await call("POST", "billpayment", {
      body: {
        VendorRef: Bill.VendorRef,
        PayType: card ? "CreditCard" : "Check",
        ...(card ? { CreditCardPayment: { CCAccountRef: { value: settings.payFrom } } } : { CheckPayment: { BankAccountRef: { value: settings.payFrom } } }),
        TotalAmt: dollars(claim.amountCents),
        TxnDate: todayIn(timeZone, new Date(claim.payment?.at ?? clock())),
        PrivateNote: [`Reimbursement for expense claim ${claim.number}`, claim.payment?.reference].filter(Boolean).join(" · ").slice(0, 4000),
        Line: [{ Amount: dollars(claim.amountCents), LinkedTxn: [{ TxnId: billId, TxnType: "Bill" }] }],
      },
    });
    return BillPayment.Id;
  }

  /** Bring one claim's bill and payment in line with its status. */
  async function syncOne(id) {
    const { db, connection, settings } = await state();
    const claim = db.claims.find((c) => c.id === id);
    if (!claim || !connection || connection.broken) return;
    const plan = planFor(claim, settings, timeZone);
    const q = { billId: null, paymentId: null, attachableId: null, ...claim.qbo };
    try {
      // Changed after its bill was made (reopened, then edited): make it again.
      if (q.replace) {
        if (q.paymentId) await deleteEntity("BillPayment", q.paymentId);
        if (q.billId) await deleteEntity("Bill", q.billId);
        Object.assign(q, { billId: null, paymentId: null, attachableId: null, replace: false });
      }
      if (!plan.payment && q.paymentId) {
        await deleteEntity("BillPayment", q.paymentId);
        q.paymentId = null;
      }
      if (!plan.bill && q.billId) {
        await deleteEntity("Bill", q.billId);
        q.billId = null;
        q.attachableId = null;
      }
      if (plan.bill && !q.billId) q.billId = await ensureBill(claim, settings);
      if (plan.attach && !q.attachableId) q.attachableId = await attachReceipt(claim, q.billId);
      if (plan.payment && !q.paymentId) q.paymentId = await ensurePayment(claim, q.billId, settings);
      q.error = "";
      q.syncedAt = clock().toISOString();
    } catch (error) {
      q.error = error.message;
      q.errorAt = clock().toISOString();
      log.warn?.(`[quickbooks] ${claim.number}: ${error.message}`);
    }
    await store.mutate((d) => {
      const c = d.claims.find((x) => x.id === id);
      if (c) c.qbo = q;
    });
  }

  /* ---------------------------------------------------------- queue */

  let queue = Promise.resolve();
  const queued = new Set();

  /** Sync these claims (or every claim that needs it) in the background. */
  function syncSoon(ids = null) {
    if (!configured) return queue;
    queue = queue
      .then(async () => {
        const { db, connection, settings } = await state();
        if (!connection || connection.broken) return;
        const wanted = ids ? new Set(ids) : null;
        const todo = db.claims.filter((c) => (!wanted || wanted.has(c.id)) && !queued.has(c.id) && needsSync(c, settings, timeZone));
        for (const c of todo) queued.add(c.id);
        for (const c of todo) {
          try {
            await syncOne(c.id);
          } finally {
            queued.delete(c.id);
          }
        }
      })
      .catch((error) => log.error(`[quickbooks] ${error.message}`));
    return queue;
  }

  /* -------------------------------------------------------- settings */

  /** Save the account choices, checked against QuickBooks' own list. */
  async function saveSettings({ accounts = {}, payFrom = null, syncFrom = "" }) {
    const list = await listAccounts();
    const expense = new Map(list.expense.map((a) => [a.id, a]));
    const pay = new Map(list.payFrom.map((a) => [a.id, a]));
    const chosen = {};
    const names = {};
    for (const category of CATEGORIES) {
      const id = accounts?.[category.id];
      if (!id) continue;
      if (!expense.has(String(id))) throw new QuickBooksError(`That account for ${category.label} isn't an active expense account in QuickBooks.`, { code: "bad-account" });
      chosen[category.id] = String(id);
      names[category.id] = expense.get(String(id)).name;
    }
    const from = payFrom ? pay.get(String(payFrom)) : null;
    if (payFrom && !from) throw new QuickBooksError("That pay-from account isn't an active bank or credit card account in QuickBooks.", { code: "bad-account" });
    await store.mutate((db) => {
      db.quickbooks ??= {};
      const old = { ...blankSettings(), ...db.quickbooks.settings };
      db.quickbooks.settings = {
        accounts: chosen,
        accountNames: names,
        payFrom: from?.id ?? null,
        payFromName: from?.name ?? "",
        payFromType: from?.type ?? "",
        syncFrom: /^\d{4}-\d{2}-\d{2}$/.test(syncFrom) ? syncFrom : old.syncFrom,
      };
    });
  }

  /** What the admin console shows. */
  function statusOf(db) {
    const qb = db.quickbooks ?? {};
    const c = qb.connection;
    const settings = { ...blankSettings(), ...qb.settings };
    const problems = db.claims
      .filter((claim) => claim.qbo?.error && needsSync(claim, settings, timeZone))
      .map((claim) => ({ id: claim.id, number: claim.number, name: claim.requester.name, amountCents: claim.amountCents, error: claim.qbo.error, at: claim.qbo.errorAt }));
    const pending = db.claims.filter((claim) => !claim.qbo?.error && needsSync(claim, settings, timeZone)).length;
    const notSent = db.claims.filter((claim) => ["approved", "paid"].includes(claim.status) && !claim.qbo?.billId && !planFor(claim, settings, timeZone).bill).length;
    return {
      configured,
      environment: env,
      connected: Boolean(c),
      broken: c?.broken || "",
      companyName: c?.companyName ?? "",
      connectedAt: c?.connectedAt ?? null,
      connectedBy: c?.connectedBy ?? "",
      settings: { accounts: settings.accounts, accountNames: settings.accountNames, payFrom: settings.payFrom, payFromName: settings.payFromName, syncFrom: settings.syncFrom },
      unmapped: CATEGORIES.filter((cat) => !settings.accounts[cat.id]).map((cat) => cat.id),
      problems,
      pending,
      notSent,
    };
  }

  /** A claim's QuickBooks state, with links into QuickBooks. */
  function claimView(claim, db) {
    const q = claim.qbo;
    const c = db.quickbooks?.connection;
    if (!c) return null;
    const settings = { ...blankSettings(), ...db.quickbooks?.settings };
    const app = APP[c.environment ?? env];
    return {
      billId: q?.billId ?? null,
      billUrl: q?.billId ? `${app}/app/bill?txnId=${encodeURIComponent(q.billId)}` : null,
      paymentId: q?.paymentId ?? null,
      paymentUrl: q?.paymentId ? `${app}/app/billpayment?txnId=${encodeURIComponent(q.paymentId)}` : null,
      receiptAttached: Boolean(q?.attachableId && q.attachableId !== "missing"),
      error: q?.error && needsSync(claim, settings, timeZone) ? q.error : "",
      pending: !q?.error && needsSync(claim, settings, timeZone),
      notSent: ["approved", "paid"].includes(claim.status) && !q?.billId && !planFor(claim, settings, timeZone).bill,
      noPaymentAccount: claim.status === "paid" && Boolean(q?.billId) && !q?.paymentId && !settings.payFrom,
    };
  }

  return {
    configured,
    environment: env,
    authorizeUrl,
    connect,
    disconnect,
    listAccounts,
    saveSettings,
    syncSoon,
    syncOne,
    statusOf,
    claimView,
    idle: () => queue,
  };
}
