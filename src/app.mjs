// The HTTP application: JSON API, sign-in, receipts and the static pages.
//
// createApp() returns a plain (req, res) handler so tests can mount it on an
// ephemeral port without the environment-reading entry point in server.mjs.

import { createReadStream, existsSync, statSync } from "node:fs";
import path from "node:path";

import {
  ADMIN_COOKIE,
  ADMIN_SESSION_HOURS,
  TEAM_COOKIE,
  TEAM_SESSION_DAYS,
  clearedCookie,
  createThrottle,
  credentialFingerprint,
  parseCookies,
  safeEqual,
  sessionCookie,
  signSession,
  verifySession,
} from "./auth.mjs";
import {
  adminView,
  brandReport,
  brandStatesFor,
  claimsToCsv,
  createClaim,
  decideClaims,
  deleteOwnClaim,
  editOwnClaim,
  migrate,
  overdueReports,
  ownView,
  payClaims,
  readClaimInput,
  reopenReport,
  reportsFor,
  spendingReport,
  submitReport,
} from "./expenses.mjs";
import { createQuickBooks } from "./quickbooks.mjs";
import { EXTENSION, MAX_RECEIPT_BYTES, RECEIPT_ID_RE, newReceiptId, receiptType } from "./receipts.mjs";
import { ScanError, createScanner } from "./scan.mjs";
import {
  INVITE_GONE,
  MAX_PEOPLE,
  acceptInvite,
  addPeople,
  saveBrandSales,
  saveTeamTable,
  adminPerson,
  applyBudgets,
  credentialOf,
  hashPassword,
  issueInvite,
  passwordProblem,
  personForInvite,
  personForSignIn,
  readBudget,
  readPeriod,
  removePerson,
  setOwnPassword,
  teamState,
  updatePerson,
} from "./team.mjs";
import { STATUSES, budgetStatus, claimFlags } from "../public/assets/shared.js";
import { ValidationError, cleanLine, isIsoDate, isValidEmail, normalizeEmail, todayIn } from "./validation.mjs";
import { randomBytes } from "node:crypto";

const MAX_BODY_BYTES = 256 * 1024;

const SECURITY_HEADERS = {
  "Content-Security-Policy": [
    "default-src 'self'",
    "img-src 'self' blob: data:",
    "style-src 'self' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "script-src 'self'",
    "connect-src 'self'",
    "frame-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'self'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; "),
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(self), microphone=(), geolocation=(), payment=()",
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

const PAGES = {
  "/": { file: "index.html" },
  "/expenses": { file: "expenses.html", team: true },
  "/admin": { file: "admin.html" },
  "/welcome": { file: "welcome.html" },
  "/app": { file: "app.html" },
};

/* ----------------------------------------------------------------- helpers */

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  send(res, status, body, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...headers,
  });
}

function readBody(req, limit, tooLarge) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new ValidationError(tooLarge, {}, 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJson(req) {
  if (!String(req.headers["content-type"] || "").includes("application/json")) {
    throw new ValidationError("Send the request as JSON.", {}, 415);
  }
  const raw = await readBody(req, MAX_BODY_BYTES, "That request is too large.");
  try {
    const parsed = JSON.parse(raw.toString("utf8") || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed;
  } catch {
    throw new ValidationError("We couldn't read that request.", {}, 400);
  }
}

function clientAddress(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length) return forwarded.split(",")[0].trim();
  return req.socket.remoteAddress || "unknown";
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Only same-site paths are honoured as a post-sign-in destination.
export function safeNext(value) {
  const text = String(value || "");
  return /^\/(?!\/)[A-Za-z0-9/_?=&.-]*$/.test(text) && !text.includes("\\") ? text : "/expenses";
}

/* ---------------------------------------------------------------- the app */

/**
 * @param {object} options
 * @param {object} options.store  see src/store
 * @param {object} options.config  see server.mjs for the fields
 * @param {(event: string, claim: object, context?: object) => void} [options.notify]
 * @param {object} [options.mailer]  for invites
 * @param {() => Date} [options.clock]
 */
export async function createApp({ store, config, notify = () => {}, mailer = null, clock = () => new Date(), scanner = createScanner() }) {
  const initial = await store.read();
  if (!initial.reports || initial.claims.some((c) => !c.details)) await store.mutate((db) => migrate(db));
  const secret = config.sessionSecret || initial.meta.sessionSecret;
  const adminPassword = String(config.adminPassword || "");
  const adminFingerprint = adminPassword ? credentialFingerprint(secret, `admin:${adminPassword}`) : null;
  const timeZone = config.timeZone || "America/New_York";
  const claimPrefix = config.claimPrefix || "EX";
  const publicDir = config.publicDir;
  const throttle = config.throttle ?? createThrottle();
  const globalThrottle = config.globalThrottle ?? createThrottle({ max: 100 });
  const emailThrottle = config.emailThrottle ?? createThrottle({ max: 10 });
  const uploadThrottle = config.uploadThrottle ?? createThrottle({ max: 60, windowMs: 60 * 60 * 1000 });
  const scanThrottle = config.scanThrottle ?? createThrottle({ max: 40, windowMs: 60 * 60 * 1000 });

  const today = () => todayIn(timeZone, clock());

  // QuickBooks sync, on when QBO_CLIENT_ID and QBO_CLIENT_SECRET are set.
  const qbo = createQuickBooks({ ...(config.quickbooks ?? {}), store, timeZone, clock });
  const QBO_STATE_COOKIE = "tde_qbo";
  qbo.syncSoon();

  function signInBlocked(address) {
    return throttle.blocked(address) || globalThrottle.blocked("*");
  }

  function signInFailed(address) {
    throttle.fail(address);
    globalThrottle.fail("*");
  }

  function secureCookies(req) {
    if (config.cookieSecure === "always") return true;
    if (config.cookieSecure === "never") return false;
    return req.socket.encrypted === true || req.headers["x-forwarded-proto"] === "https";
  }

  // Who may sign in changes from the admin console, so every request checks
  // it, through a copy kept for a few seconds; changes made here clear it.
  let access = null;

  async function teamAccess({ fresh = false } = {}) {
    const ttl = config.accessCacheMs ?? 5000;
    if (!fresh && access && Date.now() - access.at < ttl) return access;
    const team = teamState(await store.read());
    access = { at: Date.now(), team, byId: new Map(team.people.map((p) => [p.id, p])) };
    return access;
  }

  function accessChanged() {
    access = null;
  }

  function personFingerprint(person) {
    return credentialFingerprint(secret, `person:${person.id}:${credentialOf(person)}`);
  }

  // A session carries the person and a fingerprint of their current code or
  // password, so a reset, a new password or removal ends it.
  async function teamUser(req) {
    const payload = verifySession(secret, parseCookies(req.headers.cookie)[TEAM_COOKIE]);
    if (!payload || payload.role !== "team" || !payload.pid) return null;
    const person = (await teamAccess()).byId.get(payload.pid);
    if (!person || payload.fp !== personFingerprint(person)) return null;
    return { name: person.name || person.email, email: person.email, personId: person.id };
  }

  // Two kinds of admin session: the owner password (with a typed name), or
  // a team member ticked as an admin, signed in with their own login. The
  // second ends as soon as the tick is removed or their password changes.
  async function adminUser(req) {
    if (!adminFingerprint) return null;
    const payload = verifySession(secret, parseCookies(req.headers.cookie)[ADMIN_COOKIE]);
    if (!payload || payload.role !== "admin") return null;
    if (payload.pid) {
      const person = (await teamAccess()).byId.get(payload.pid);
      if (!person || person.isAdmin !== true || payload.pfp !== personFingerprint(person)) return null;
      return { name: person.name || person.email, email: person.email, personId: person.id, owner: false };
    }
    if (payload.fp !== adminFingerprint) return null;
    return { name: payload.name, owner: true };
  }

  function personSession(person) {
    return { pid: person.id, fp: personFingerprint(person) };
  }

  function teamSessionCookie(req, session) {
    const maxAgeSeconds = TEAM_SESSION_DAYS * 24 * 60 * 60;
    const token = signSession(secret, { role: "team", ...session, exp: Date.now() + maxAgeSeconds * 1000 });
    return sessionCookie(TEAM_COOKIE, token, { maxAgeSeconds, secure: secureCookies(req) });
  }

  async function personFor(user) {
    const person = (await teamAccess()).byId.get(user.personId);
    if (!person) throw new ValidationError("You're no longer on the team list. Ask the expenses admin.", {}, 403);
    return person;
  }

  /* ------------------------------------------------------------ sign-in */

  async function teamSignIn({ req, res }) {
    const { team } = await teamAccess({ fresh: true });
    if (!team.people.length) {
      throw new ValidationError("Nobody has been added yet. Ask the expenses admin to add you and send you an invite.", {}, 503);
    }
    const address = clientAddress(req);
    if (signInBlocked(address)) throw new ValidationError("Too many sign-in attempts. Wait 15 minutes and try again.", {}, 429);
    const body = await readJson(req);
    const email = normalizeEmail(body.email);
    const errors = {};
    if (!isValidEmail(email)) errors.email = "Enter your email address.";
    if (!String(body.code ?? "").trim()) errors.code = "Enter your password or code.";
    if (Object.keys(errors).length) throw new ValidationError("Some details need attention.", errors);
    if (emailThrottle.blocked(email)) throw new ValidationError("Too many wrong tries for this email. Wait 15 minutes and try again.", {}, 429);

    const person = await personForSignIn(team, email, body.code, safeEqual);
    if (!person) {
      signInFailed(address);
      emailThrottle.fail(email);
      await delay(config.failureDelayMs ?? 400);
      const message = "That email and password or code don't match. Check them, or ask the expenses admin for a new invite.";
      throw new ValidationError(message, { code: message }, 401);
    }
    const at = clock().toISOString();
    await store.mutate((db) => {
      db.members[person.email] = { ...db.members[person.email], name: person.name, lastSignInAt: at };
    });
    sendJson(res, 200, { ok: true, user: { name: person.name || person.email, email: person.email } }, {
      "Set-Cookie": teamSessionCookie(req, personSession(person)),
    });
  }

  async function changeOwnPassword({ req, res, user }) {
    const address = clientAddress(req);
    if (signInBlocked(address) || emailThrottle.blocked(user.email)) {
      throw new ValidationError("Too many wrong tries. Wait 15 minutes and try again.", {}, 429);
    }
    const body = await readJson(req);
    const { team } = await teamAccess({ fresh: true });
    const person = team.people.find((p) => p.id === user.personId);
    if (!person) throw new ValidationError("You're no longer on the team list. Ask the expenses admin.", {}, 403);

    const errors = {};
    if (!String(body.current ?? "")) errors.current = "Enter your current code or password.";
    const problem = passwordProblem(body.password, person);
    if (problem) errors.password = problem;
    if (Object.keys(errors).length) throw new ValidationError("Some details need attention.", errors);

    if (!(await personForSignIn(team, person.email, body.current, safeEqual))) {
      signInFailed(address);
      emailThrottle.fail(person.email);
      await delay(config.failureDelayMs ?? 400);
      const message = "That isn't your current code or password.";
      throw new ValidationError(message, { current: message }, 400);
    }
    const hash = await hashPassword(body.password);
    const updated = await store.mutate((db) => setOwnPassword(db, person.id, { hash, was: credentialOf(person) }, { at: clock().toISOString() }));
    accessChanged();
    sendJson(res, 200, { ok: true }, { "Set-Cookie": teamSessionCookie(req, personSession(updated)) });
  }

  /* ------------------------------------------------------------- invites */

  function siteUrl(req) {
    if (config.publicUrl) return config.publicUrl.replace(/\/$/, "");
    return `${secureCookies(req) ? "https" : "http"}://${req.headers.host}`;
  }

  async function sendInvites(req, ids, by) {
    if (!ids.length) return [];
    const at = clock().toISOString();
    const wanted = new Set(ids);
    const issued = await store.mutate((db) => teamState(db).people.filter((p) => wanted.has(p.id)).map((p) => issueInvite(db, p.id, { by, at })));
    const site = siteUrl(req);
    return issued.map(({ person, token }) => {
      const link = `${site}/welcome?invite=${token}`;
      if (mailer?.enabled) mailer.invite(person, { link, by, key: person.invite.tokenHash.slice(0, 16) });
      return { id: person.id, name: person.name, email: person.email, link };
    });
  }

  async function invitee(token) {
    const person = personForInvite((await teamAccess({ fresh: true })).team, token, clock());
    if (!person) throw new ValidationError(INVITE_GONE, {}, 410);
    return person;
  }

  async function acceptOwnInvite({ req, res }) {
    const address = clientAddress(req);
    if (signInBlocked(address)) throw new ValidationError("Too many tries. Wait 15 minutes and try again.", {}, 429);
    const body = await readJson(req);
    let person;
    try {
      person = await invitee(body.token);
    } catch (error) {
      signInFailed(address);
      throw error;
    }
    const problem = passwordProblem(body.password, person);
    if (problem) throw new ValidationError("Choose a different password.", { password: problem });
    const hash = await hashPassword(body.password);
    const now = clock();
    const updated = await store.mutate((db) => {
      const accepted = acceptInvite(db, body.token, { hash, now });
      db.members[accepted.email] = { ...db.members[accepted.email], name: accepted.name, lastSignInAt: now.toISOString() };
      return accepted;
    });
    accessChanged();
    sendJson(res, 200, { ok: true, user: { name: updated.name || updated.email, email: updated.email } }, {
      "Set-Cookie": teamSessionCookie(req, personSession(updated)),
    });
  }

  function adminSessionCookie(req, payload) {
    const maxAgeSeconds = ADMIN_SESSION_HOURS * 60 * 60;
    const token = signSession(secret, { role: "admin", ...payload, exp: Date.now() + maxAgeSeconds * 1000 });
    return sessionCookie(ADMIN_COOKIE, token, { maxAgeSeconds, secure: secureCookies(req) });
  }

  async function adminSignIn({ req, res }) {
    const address = clientAddress(req);
    if (signInBlocked(address)) throw new ValidationError("Too many sign-in attempts. Wait 15 minutes and try again.", {}, 429);
    const body = await readJson(req);
    if (body.email !== undefined) return personAdminSignIn(req, res, address, body);
    if (!safeEqual(String(body.password ?? ""), adminPassword)) {
      signInFailed(address);
      await delay(config.failureDelayMs ?? 400);
      throw new ValidationError("That password isn't right.", { password: "That password isn't right." }, 401);
    }
    const name = cleanLine(body.name, 80) || "Admin";
    sendJson(res, 200, { ok: true, admin: { name, owner: true } }, { "Set-Cookie": adminSessionCookie(req, { name, fp: adminFingerprint }) });
  }

  /** An admin's own login: their team email and password (or code), and the Admin tick. */
  async function personAdminSignIn(req, res, address, body) {
    const email = normalizeEmail(body.email);
    const errors = {};
    if (!isValidEmail(email)) errors.email = "Enter your email address.";
    if (!String(body.password ?? "")) errors.password = "Enter your password.";
    if (Object.keys(errors).length) throw new ValidationError("Some details need attention.", errors);
    if (emailThrottle.blocked(email)) throw new ValidationError("Too many wrong tries for this email. Wait 15 minutes and try again.", {}, 429);
    const { team } = await teamAccess({ fresh: true });
    const person = await personForSignIn(team, email, body.password, safeEqual);
    if (!person || person.isAdmin !== true) {
      signInFailed(address);
      emailThrottle.fail(email);
      await delay(config.failureDelayMs ?? 400);
      const message = person
        ? "You don't have admin access. Ask an admin to tick Admin next to your name in Team & budgets."
        : "That email and password don't match.";
      throw new ValidationError(message, { password: message }, person ? 403 : 401);
    }
    const at = clock().toISOString();
    await store.mutate((db) => {
      db.members[person.email] = { ...db.members[person.email], name: person.name, lastSignInAt: at };
    });
    const name = person.name || person.email;
    sendJson(res, 200, { ok: true, admin: { name, email: person.email, owner: false } }, {
      "Set-Cookie": adminSessionCookie(req, { pid: person.id, pfp: personFingerprint(person) }),
    });
  }

  /** Nobody approves or pays their own claim. */
  function notOwnClaims(db, claimIds, admin, verb) {
    if (!admin.personId) return;
    const wanted = new Set(Array.isArray(claimIds) ? claimIds.map(String) : []);
    const own = db.claims.filter((c) => wanted.has(c.id) && c.personId === admin.personId);
    if (own.length) {
      throw new ValidationError(`You can't ${verb} your own claim (${own.map((c) => c.number).join(", ")}). Another admin has to. Nothing was changed.`, {}, 403);
    }
  }

  /* ------------------------------------------------------------ receipts */

  async function uploadReceipt({ req, res, user }) {
    if (uploadThrottle.blocked(user.personId)) throw new ValidationError("That's a lot of uploads. Try again in an hour.", {}, 429);
    uploadThrottle.fail(user.personId);
    const bytes = await readBody(req, MAX_RECEIPT_BYTES, "That file is too large. Keep receipts under 10 MB.");
    const type = receiptType(bytes);
    const id = newReceiptId();
    await store.putReceipt({ id, ownerId: user.personId, type, bytes });
    sendJson(res, 201, { ok: true, receipt: { id, type, size: bytes.length } });
  }

  /** Read one of this person's own receipts with Claude, to fill in the form. */
  async function scanReceipt({ res, user, params }) {
    if (!scanner.enabled) throw new ValidationError("Receipt scanning is off. Fill the expense in by hand.", {}, 503);
    const found = RECEIPT_ID_RE.test(params[0]) ? await store.getReceipt(params[0]) : null;
    if (!found || found.ownerId !== user.personId) throw new ValidationError("That receipt could not be found.", {}, 404);
    if (scanThrottle.blocked(user.personId)) throw new ValidationError("That's a lot of receipts to read. Fill this one in by hand.", {}, 429);
    scanThrottle.fail(user.personId);
    try {
      const result = await scanner.scan({ bytes: found.bytes, type: found.type, today: today() });
      sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      if (!(error instanceof ScanError)) console.error(`[scan] ${error?.status ?? ""} ${error?.name ?? "Error"}: ${error?.message ?? error}`);
      throw new ValidationError("We couldn't read that receipt. Fill it in by hand.", {}, 502);
    }
  }

  /** A receipt id from a claim form → its details, if it's this person's own upload. */
  async function ownReceipt(receiptId, personId) {
    if (!receiptId) return null;
    const found = RECEIPT_ID_RE.test(receiptId) ? await store.getReceipt(receiptId) : null;
    if (!found || found.ownerId !== personId) {
      throw new ValidationError("That receipt didn't upload. Add it again.", { receipt: "Add the receipt again." });
    }
    return { id: receiptId, type: found.type, size: found.bytes.length };
  }

  async function serveReceipt({ req, res, params }) {
    const id = params[0];
    const admin = await adminUser(req);
    const user = admin ? null : await teamUser(req);
    if (!admin && !user) return sendJson(res, 401, { ok: false, error: "Sign in to see receipts." });
    const found = RECEIPT_ID_RE.test(id) ? await store.getReceipt(id) : null;
    if (!found || (!admin && found.ownerId !== user.personId)) return sendJson(res, 404, { ok: false, error: "That receipt could not be found." });
    const download = new URL(req.url, "http://localhost").searchParams.get("download") === "1";
    send(res, 200, found.bytes, {
      "Content-Type": found.type,
      "Content-Length": found.bytes.length,
      "Content-Disposition": `${download ? "attachment" : "inline"}; filename="receipt-${id.slice(0, 8)}.${EXTENSION[found.type] ?? "bin"}"`,
      "Cache-Control": "private, max-age=3600",
      // a receipt can never run script on this site
      "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
      "Cross-Origin-Resource-Policy": "same-origin",
    });
  }

  /* ---------------------------------------------------------- claims */

  async function myExpenses({ res, user }) {
    const person = await personFor(user);
    const db = await store.read();
    const mine = db.claims.filter((c) => c.personId === person.id);
    const now = today();
    sendJson(res, 200, {
      ok: true,
      user: { ...user, isAdmin: person.isAdmin === true },
      today: now,
      scanOn: scanner.enabled,
      budget: budgetStatus(person.budget, mine, now),
      brand: brandReport(db, now, { states: brandStatesFor(db, person) }),
      reportsStart: config.firstReportMonth ?? null,
      reports: reportsFor(db, person.id, now, { start: config.firstReportMonth }),
      claims: mine
        .slice()
        .reverse()
        .map((c) => ({ ...ownView(c), flags: c.status === "paid" ? [] : claimFlags(c, { others: mine, today: now }) })),
    });
  }

  function flagsFor(claim, db) {
    return adminView(claim, db, { today: today() }).flags;
  }

  async function submitClaim({ req, res, user }) {
    const person = await personFor(user);
    const input = readClaimInput(await readJson(req), { today: today() });
    const receipt = await ownReceipt(input.receiptId, person.id);
    const at = clock().toISOString();
    const { claim, flags } = await store.mutate((db) => {
      const created = createClaim(db, person, input, { at, today: today(), prefix: claimPrefix, receipt, start: config.firstReportMonth });
      return { claim: created, flags: flagsFor(created, db) };
    });
    const db = await store.read();
    const mine = db.claims.filter((c) => c.personId === person.id);
    sendJson(res, 201, { ok: true, claim: ownView(claim), budget: budgetStatus(person.budget, mine, today()), brand: brandReport(db, today(), { states: brandStatesFor(db, person) }) });
  }

  async function changeClaim({ req, res, user, params }) {
    const person = await personFor(user);
    const body = await readJson(req);
    const input = readClaimInput(body, { today: today() });
    // receiptId absent: keep the receipt; null: take it off; an id: that upload
    const receipt = "receiptId" in body ? await ownReceipt(input.receiptId, person.id) : undefined;
    const at = clock().toISOString();
    const { claim, resubmitted, oldReceiptId, flags } = await store.mutate((db) => {
      const result = editOwnClaim(db, person, params[0], input, { at, today: today(), receipt, start: config.firstReportMonth });
      return { ...result, flags: flagsFor(result.claim, db) };
    });
    if (oldReceiptId) await store.deleteReceipt(oldReceiptId).catch(() => {});
    if (resubmitted) notify("claim.resubmitted", claim, { flags });
    sendJson(res, 200, { ok: true, claim: ownView(claim) });
  }

  async function sendReport({ res, user, params }) {
    const person = await personFor(user);
    const at = clock().toISOString();
    const { lines, late, due, flags } = await store.mutate((db) => {
      const result = submitReport(db, person, params[0], { at, today: today() });
      return { ...result, flags: [...new Set(result.lines.flatMap((c) => flagsFor(c, db)))] };
    });
    notify("report.submitted", lines[0], { lines, flags, late, due });
    sendJson(res, 200, { ok: true, sent: lines.length, totalCents: lines.reduce((n, c) => n + c.amountCents, 0), late });
  }

  /** Decision emails: one per person, listing every line decided at once. */
  function notifyGrouped(event, claims) {
    const byPerson = new Map();
    for (const claim of claims) byPerson.set(claim.personId, [...(byPerson.get(claim.personId) ?? []), claim]);
    for (const lines of byPerson.values()) {
      if (lines.length === 1) notify(`claim.${event}`, lines[0]);
      else notify(`claims.${event}`, lines[0], { lines });
    }
  }

  async function withdrawClaim({ res, user, params }) {
    const person = await personFor(user);
    const claim = await store.mutate((db) => deleteOwnClaim(db, person, params[0]));
    if (claim.receipt) await store.deleteReceipt(claim.receipt.id).catch(() => {});
    sendJson(res, 200, { ok: true });
  }

  /* ------------------------------------------------------------- admin */

  function dateParam(url, name) {
    const value = url.searchParams.get(name);
    return value && isIsoDate(value) ? value : "";
  }

  function adminClaims(db, url) {
    const status = url.searchParams.get("status");
    const person = url.searchParams.get("person");
    const from = dateParam(url, "from");
    const to = dateParam(url, "to");
    // Lines on a report not sent yet are the employee's own until it's sent.
    return db.claims.filter(
      (c) =>
        c.status !== "draft" &&
        (!status || !STATUSES.some((s) => s.id === status) || c.status === status) &&
        (!person || c.personId === person) &&
        (!from || c.date >= from) &&
        (!to || c.date <= to)
    );
  }

  function teamReport(db) {
    const now = today();
    return db.team.people
      .map((p) => ({
        ...adminPerson(p, db.members[p.email]),
        budgetStatus: budgetStatus(p.budget, db.claims.filter((c) => c.personId === p.id), now),
      }))
      .sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email, "en", { sensitivity: "base" }));
  }

  /* -------------------------------------------------------------- routes */

  const ID = "([A-Za-z0-9_-]{8,64})";
  const routes = [
    ["GET", "/api/health", "public", async ({ res }) => sendJson(res, 200, { ok: true, store: store.kind })],

    ["GET", "/api/config", "public", async ({ res }) => {
      const { team } = await teamAccess();
      sendJson(res, 200, { ok: true, teamSignIn: team.people.length > 0, adminSignIn: Boolean(adminPassword), today: today() });
    }],

    ["GET", "/api/invite", "public", async ({ res, url }) => {
      const person = await invitee(url.searchParams.get("invite"));
      sendJson(res, 200, { ok: true, name: person.name, email: person.email, reset: Boolean(person.passwordSetAt) });
    }],
    ["POST", "/api/invite", "public", acceptOwnInvite],

    ["POST", "/api/session", "public", teamSignIn],
    ["GET", "/api/session", "team", async ({ res, user }) => sendJson(res, 200, { ok: true, user })],
    ["DELETE", "/api/session", "public", async ({ req, res }) =>
      sendJson(res, 200, { ok: true }, { "Set-Cookie": clearedCookie(TEAM_COOKIE, { secure: secureCookies(req) }) })],

    ["POST", "/api/me/password", "team", changeOwnPassword],
    ["GET", "/api/me", "team", myExpenses],

    ["POST", "/api/receipts", "team", uploadReceipt],
    ["GET", new RegExp(`^/api/receipts/${ID}$`), "public", serveReceipt],
    ["POST", new RegExp(`^/api/receipts/${ID}/scan$`), "team", scanReceipt],

    ["POST", "/api/claims", "team", submitClaim],
    ["PUT", new RegExp(`^/api/claims/${ID}$`), "team", changeClaim],
    ["DELETE", new RegExp(`^/api/claims/${ID}$`), "team", withdrawClaim],
    ["POST", /^\/api\/reports\/(\d{4}-\d{2})\/submit$/, "team", sendReport],

    // Admin session
    ["POST", "/api/admin/session", "admin-signin", adminSignIn],
    ["GET", "/api/admin/session", "admin", async ({ res, admin }) => sendJson(res, 200, { ok: true, admin, emailOn: Boolean(mailer?.enabled) })],
    ["DELETE", "/api/admin/session", "public", async ({ req, res }) =>
      sendJson(res, 200, { ok: true }, { "Set-Cookie": clearedCookie(ADMIN_COOKIE, { secure: secureCookies(req) }) })],

    // Admin: claims
    ["GET", "/api/admin/claims", "admin", async ({ res, url }) => {
      const db = await store.read();
      const now = today();
      sendJson(res, 200, {
        ok: true,
        today: now,
        claims: adminClaims(db, url).reverse().map((c) => ({ ...adminView(c, db, { today: now }), qbo: qbo.claimView(c, db) })),
        overdue: overdueReports(db, now),
      });
    }],

    ["GET", "/api/admin/claims.csv", "admin", async ({ res, url }) => {
      const db = await store.read();
      const csv = claimsToCsv(adminClaims(db, url).sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number)));
      send(res, 200, csv, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="expenses-${today()}.csv"`,
        "Cache-Control": "no-store",
      });
    }],

    // { ids, status: approved | declined | submitted, note }
    ["POST", "/api/admin/claims/decide", "admin", async ({ req, res, admin }) => {
      const body = await readJson(req);
      const at = clock().toISOString();
      const changed = await store.mutate((db) => {
        notOwnClaims(db, body.ids, admin, "approve, decline or reopen");
        return decideClaims(db, body.ids, String(body.status ?? ""), { note: body.note, by: admin.name, at });
      });
      for (const status of ["approved", "declined"]) notifyGrouped(status, changed.filter((c) => c.status === status));
      qbo.syncSoon(changed.map((c) => c.id));
      sendJson(res, 200, { ok: true, changed: changed.length });
    }],

    // { ids, reference }
    ["POST", "/api/admin/claims/pay", "admin", async ({ req, res, admin }) => {
      const body = await readJson(req);
      const at = clock().toISOString();
      const paid = await store.mutate((db) => {
        notOwnClaims(db, body.ids, admin, "mark paid");
        return payClaims(db, body.ids, { reference: body.reference, by: admin.name, at });
      });
      notifyGrouped("paid", paid);
      qbo.syncSoon(paid.map((c) => c.id));
      sendJson(res, 200, { ok: true, paid: paid.length, totalCents: paid.reduce((n, c) => n + c.amountCents, 0) });
    }],

    // { personId, month }: let someone send a report more than 30 days late
    ["POST", "/api/admin/reports/reopen", "admin", async ({ req, res, admin }) => {
      const body = await readJson(req);
      const report = await store.mutate((db) => reopenReport(db, String(body.personId ?? ""), String(body.month ?? ""), { by: admin.name, at: clock().toISOString() }));
      sendJson(res, 200, { ok: true, report });
    }],

    ["GET", "/api/admin/spending", "admin", async ({ res, url }) => {
      const db = await store.read();
      sendJson(res, 200, { ok: true, today: today(), ...spendingReport(db, { from: dateParam(url, "from"), to: dateParam(url, "to"), today: today() }) });
    }],

    // Admin: team and budgets
    ["GET", "/api/admin/team", "admin", async ({ res }) => {
      const db = await store.read();
      sendJson(res, 200, { ok: true, people: teamReport(db), brand: brandReport(db, today()), brandSales: db.brandSales ?? {}, inviteEmail: Boolean(mailer?.enabled) });
    }],

    // One month's case sales by state, which set the next month's brand
    // budgets: { month: "2026-11", rate: "2.00", rows: [{ state, cases }] }
    ["PUT", "/api/admin/brand-sales", "admin", async ({ req, res, admin }) => {
      const body = await readJson(req);
      await store.mutate((db) => saveBrandSales(db, body, { by: admin.name, at: clock().toISOString(), today: today() }));
      const db = await store.read();
      sendJson(res, 200, { ok: true, brand: brandReport(db, today()), brandSales: db.brandSales ?? {} });
    }],

    // { entries, budget: { amount, period }, invite }
    ["POST", "/api/admin/team", "admin", async ({ req, res, admin }) => {
      const body = await readJson(req);
      const errors = {};
      const budget = body.budget ? readBudget(body.budget, errors) : null;
      if (Object.keys(errors).length) throw new ValidationError("Check the budget.", errors);
      const result = await store.mutate((db) => addPeople(db, body.entries, { by: admin.name, at: clock().toISOString(), budget }));
      accessChanged();
      const invites = body.invite === true ? await sendInvites(req, result.added.map((p) => p.id), admin.name) : [];
      sendJson(res, 200, {
        ok: true,
        added: result.added.map(({ id, name, email, code }) => ({ id, name, email, code })),
        already: result.already,
        invalid: result.invalid,
        invites,
        emailed: Boolean(mailer?.enabled),
      });
    }],

    // The whole team table at once: { rows: [{ id?, name, email, budget }], invite }
    ["PUT", "/api/admin/team", "admin", async ({ req, res, admin }) => {
      const body = await readJson(req);
      const ownRow = Array.isArray(body.rows) ? body.rows.find((r) => r && admin.personId && r.id === admin.personId) : null;
      if (ownRow && ownRow.isAdmin !== true) {
        throw new ValidationError("You can't remove your own admin access. Ask another admin.", {}, 400);
      }
      const result = await store.mutate((db) => saveTeamTable(db, body.rows, { by: admin.name, at: clock().toISOString() }));
      accessChanged();
      const invites = body.invite === true && result.added.length ? await sendInvites(req, result.added.map((p) => p.id), admin.name) : [];
      sendJson(res, 200, {
        ok: true,
        added: result.added.map(({ id, name, email }) => ({ id, name, email })),
        updated: result.updated.map(({ id, name, email }) => ({ id, name, email })),
        invites,
        emailed: Boolean(mailer?.enabled),
      });
    }],

    ["PUT", new RegExp(`^/api/admin/team/${ID}$`), "admin", async ({ req, res, params }) => {
      const body = await readJson(req);
      const person = await store.mutate((db) => updatePerson(db, params[0], body, { at: clock().toISOString() }));
      accessChanged();
      sendJson(res, 200, { ok: true, person: { ...adminPerson(person), code: person.code ?? null } });
    }],

    ["DELETE", new RegExp(`^/api/admin/team/${ID}$`), "admin", async ({ res, params, admin }) => {
      if (admin.personId === params[0]) throw new ValidationError("You can't remove yourself. Ask another admin.", {}, 400);
      const removed = await store.mutate((db) => removePerson(db, params[0]));
      accessChanged();
      sendJson(res, 200, { ok: true, removed: { id: removed.id, name: removed.name, email: removed.email } });
    }],

    // { ids } or { notSetUp: true }
    ["POST", "/api/admin/team/invite", "admin", async ({ req, res, admin }) => {
      const body = await readJson(req);
      const { people } = teamState(await store.read());
      const ids =
        body.notSetUp === true
          ? people.filter((p) => !p.passwordSetAt).map((p) => p.id)
          : Array.isArray(body.ids)
            ? body.ids.slice(0, MAX_PEOPLE).map(String)
            : [];
      if (!ids.length) throw new ValidationError(body.notSetUp ? "Everyone on the list has a password already." : "Choose who to invite.", {});
      const invites = await sendInvites(req, ids, admin.name);
      if (!invites.length) throw new ValidationError("Those people aren't on the team list.", {}, 404);
      sendJson(res, 200, { ok: true, invites, emailed: Boolean(mailer?.enabled) });
    }],

    // A personal code to read out, for someone who'd rather not wait for an email.
    ["GET", new RegExp(`^/api/admin/team/${ID}/code$`), "admin", async ({ res, params }) => {
      const person = teamState(await store.read()).people.find((p) => p.id === params[0]);
      if (!person) throw new ValidationError("That person isn't on the team list.", {}, 404);
      sendJson(res, 200, { ok: true, code: person.code ?? null, hasPassword: Boolean(person.passwordHash) });
    }],

    // QuickBooks
    ["GET", "/api/admin/quickbooks", "admin", async ({ res, url }) => {
      const db = await store.read();
      const status = qbo.statusOf(db);
      let accounts = null;
      let accountsError = "";
      if (url.searchParams.get("accounts") === "1" && status.connected && !status.broken) {
        try {
          accounts = await qbo.listAccounts();
        } catch (error) {
          accountsError = error.message;
        }
      }
      sendJson(res, 200, { ok: true, ...status, accounts, accountsError });
    }],

    ["POST", "/api/admin/quickbooks/connect", "admin", async ({ req, res }) => {
      if (!qbo.configured) throw new ValidationError("Set QBO_CLIENT_ID and QBO_CLIENT_SECRET first. See the README.", {}, 409);
      const nonce = randomBytes(18).toString("base64url");
      const redirectUri = `${siteUrl(req)}/api/admin/quickbooks/callback`;
      const token = signSession(secret, { role: "qbo-state", nonce, redirectUri, exp: Date.now() + 10 * 60 * 1000 });
      sendJson(res, 200, { ok: true, url: qbo.authorizeUrl({ state: nonce, redirectUri }), redirectUri }, {
        "Set-Cookie": sessionCookie(QBO_STATE_COOKIE, token, { maxAgeSeconds: 600, secure: secureCookies(req) }),
      });
    }],

    // Where QuickBooks sends the admin back after they allow the connection.
    ["GET", "/api/admin/quickbooks/callback", "admin-page", async ({ req, res, url, admin }) => {
      const back = (params) => send(res, 302, "", {
        Location: `/admin?${new URLSearchParams(params)}#quickbooks`,
        "Cache-Control": "no-store",
        "Set-Cookie": clearedCookie(QBO_STATE_COOKIE, { secure: secureCookies(req) }),
      });
      if (!admin) return back({ qbo_error: "Sign in to the admin console, then connect QuickBooks again." });
      const saved = verifySession(secret, parseCookies(req.headers.cookie)[QBO_STATE_COOKIE]);
      const state = url.searchParams.get("state") ?? "";
      if (!saved || saved.role !== "qbo-state" || !safeEqual(state, saved.nonce)) {
        return back({ qbo_error: "That QuickBooks sign-in expired or didn't start here. Try connecting again." });
      }
      if (url.searchParams.get("error")) return back({ qbo_error: "QuickBooks wasn't connected." });
      try {
        await qbo.connect({ code: url.searchParams.get("code") ?? "", realmId: url.searchParams.get("realmId") ?? "", redirectUri: saved.redirectUri, by: admin.name });
      } catch (error) {
        return back({ qbo_error: error.message });
      }
      qbo.syncSoon();
      return back({ qbo: "connected" });
    }],

    ["POST", "/api/admin/quickbooks/disconnect", "admin", async ({ res }) => {
      await qbo.disconnect();
      sendJson(res, 200, { ok: true });
    }],

    // { accounts: { category: accountId }, payFrom, syncFrom }
    ["PUT", "/api/admin/quickbooks/settings", "admin", async ({ req, res }) => {
      const body = await readJson(req);
      try {
        await qbo.saveSettings({ accounts: body.accounts, payFrom: body.payFrom || null, syncFrom: String(body.syncFrom ?? "") });
      } catch (error) {
        throw new ValidationError(error.message, {}, error.code === "bad-account" ? 400 : 502);
      }
      qbo.syncSoon();
      sendJson(res, 200, { ok: true, ...qbo.statusOf(await store.read()) });
    }],

    // Try again now: these claims ({ ids }) or everything that needs it.
    ["POST", "/api/admin/quickbooks/sync", "admin", async ({ req, res }) => {
      const body = await readJson(req);
      const ids = Array.isArray(body.ids) ? body.ids.slice(0, 500).map(String) : null;
      // Clear the old errors so they're tried again, not skipped.
      await store.mutate((db) => {
        for (const claim of db.claims) if ((!ids || ids.includes(claim.id)) && claim.qbo?.error) claim.qbo.error = "";
      });
      await Promise.race([qbo.syncSoon(ids), delay(8000)]);
      sendJson(res, 200, { ok: true, ...qbo.statusOf(await store.read()) });
    }],

    // Budgets from a spreadsheet: { text, period, addMissing, invite }
    ["POST", "/api/admin/budgets", "admin", async ({ req, res, admin }) => {
      const body = await readJson(req);
      const defaultPeriod = readPeriod(body.period) ?? "month";
      const result = await store.mutate((db) =>
        applyBudgets(db, body.text, { by: admin.name, at: clock().toISOString(), defaultPeriod, addMissing: body.addMissing === true })
      );
      accessChanged();
      const invites = body.invite === true ? await sendInvites(req, result.added.map((p) => p.id), admin.name) : [];
      const brief = ({ id, name, email, budget }) => ({ id, name, email, budget });
      sendJson(res, 200, {
        ok: true,
        updated: result.updated.map(brief),
        added: result.added.map(brief),
        unknown: result.unknown,
        invalid: result.invalid,
        invites,
        emailed: Boolean(mailer?.enabled),
      });
    }],
  ];

  function matchRoute(pathname) {
    const matches = [];
    for (const [method, pattern, routeAccess, handle] of routes) {
      if (typeof pattern === "string") {
        if (pattern === pathname) matches.push({ method, access: routeAccess, handle, params: [] });
      } else {
        const m = pattern.exec(pathname);
        if (m) matches.push({ method, access: routeAccess, handle, params: m.slice(1) });
      }
    }
    return matches;
  }

  async function handleApi(req, res, url) {
    const matches = matchRoute(url.pathname);
    if (!matches.length) return sendJson(res, 404, { ok: false, error: "Not found." });
    const method = req.method === "HEAD" ? "GET" : req.method;
    const route = matches.find((m) => m.method === method);
    if (!route) {
      return sendJson(res, 405, { ok: false, error: "Method not allowed." }, { Allow: [...new Set(matches.map((m) => m.method))].join(", ") });
    }

    // Cross-site requests cannot set a custom header without a CORS
    // preflight, which this server never grants, so requiring one on every
    // state-changing call closes off cross-site request forgery.
    if (method !== "GET" && !req.headers["x-requested-with"]) {
      return sendJson(res, 403, { ok: false, error: "Missing request header." });
    }

    const ctx = { req, res, url, params: route.params, user: null, admin: null };
    if (route.access === "team") {
      ctx.user = await teamUser(req);
      if (!ctx.user) return sendJson(res, 401, { ok: false, error: "Your session has ended. Sign in again." });
    } else if (route.access === "admin-page") {
      ctx.admin = await adminUser(req);
    } else if (route.access === "admin" || route.access === "admin-signin") {
      if (!adminPassword) return sendJson(res, 404, { ok: false, error: "The admin console is off. Set ADMIN_PASSWORD to turn it on." });
      if (route.access === "admin") {
        ctx.admin = await adminUser(req);
        if (!ctx.admin) return sendJson(res, 401, { ok: false, error: "Sign in to the admin console." });
      }
    }
    return route.handle(ctx);
  }

  /* -------------------------------------------------------------- static */

  function resolveAsset(pathname) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    const assetsDir = path.join(publicDir, "assets");
    const candidate = path.resolve(publicDir, `.${decoded}`);
    if (!candidate.startsWith(assetsDir + path.sep)) return null;
    if (!existsSync(candidate) || !statSync(candidate).isFile()) return null;
    return candidate;
  }

  function serveFile(req, res, filePath, status = 200) {
    const stat = statSync(filePath);
    const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    const headers = {
      ...SECURITY_HEADERS,
      "Content-Type": MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache",
      ETag: etag,
    };
    if (status === 200 && req.headers["if-none-match"] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    headers["Content-Length"] = stat.size;
    res.writeHead(status, headers);
    if (req.method === "HEAD") return res.end();
    createReadStream(filePath).pipe(res);
  }

  function redirect(res, location) {
    send(res, 302, "", { Location: location, "Cache-Control": "no-store" });
  }

  async function servePage(req, res, url) {
    const page = PAGES[url.pathname];
    if (page.team && !(await teamUser(req))) return redirect(res, `/?next=${encodeURIComponent(url.pathname + url.search)}`);
    if (url.pathname === "/" && (await teamUser(req))) return redirect(res, safeNext(url.searchParams.get("next")));
    return serveFile(req, res, path.join(publicDir, page.file));
  }

  const handler = async function handler(req, res) {
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      return send(res, 400, "Bad request", { "Content-Type": "text/plain; charset=utf-8" });
    }
    try {
      if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
      if (req.method !== "GET" && req.method !== "HEAD") {
        return send(res, 405, "Method not allowed", { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" });
      }
      if (Object.hasOwn(PAGES, url.pathname)) return await servePage(req, res, url);
      // The service worker lives at the root so it can look after every page.
      if (url.pathname === "/sw.js") return serveFile(req, res, path.join(publicDir, "assets", "app", "sw.js"));
      if (url.pathname === "/manifest.webmanifest") return serveFile(req, res, path.join(publicDir, "assets", "app", "manifest.webmanifest"));
      if (url.pathname === "/favicon.ico") return serveFile(req, res, path.join(publicDir, "assets", "app", "favicon-32.png"));
      if (url.pathname.startsWith("/assets/")) {
        const asset = resolveAsset(url.pathname);
        if (asset) return serveFile(req, res, asset);
      }
      return serveFile(req, res, path.join(publicDir, "404.html"), 404);
    } catch (error) {
      if (error instanceof ValidationError) {
        return sendJson(res, error.status, { ok: false, error: error.message, fieldErrors: error.fieldErrors });
      }
      console.error("[server]", error);
      if (res.headersSent) return res.end();
      return sendJson(res, 500, { ok: false, error: "Something went wrong on our side. Try again in a moment." });
    }
  };
  handler.quickbooks = qbo;
  return handler;
}
