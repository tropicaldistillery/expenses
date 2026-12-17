/**
 * Tropical Distillery team expenses.
 *
 * Employees submit expenses with receipts for reimbursement and see where
 * each claim stands, and how much of their budget is left; an admin approves
 * or declines, marks claims paid and sees spending by person and category.
 * Node 20.12+ only — no dependencies unless DATABASE_URL is used.
 *
 *   ADMIN_PASSWORD      opens /admin (the admin console is off without it)
 *   DATABASE_URL        optional Postgres URL; otherwise data is kept in DATA_DIR
 *   REQUIRE_DATABASE    set to 1 on hosts without a permanent disk: refuse to start
 *                       without DATABASE_URL rather than keep claims and receipts in
 *                       files that disappear on the next restart
 *   DATA_DIR            where the JSON store and receipts live (default ./data)
 *   RESEND_API_KEY      optional Resend API key: turns on emails
 *   EXPENSE_EMAIL_FROM  the address emails come from, on a domain verified in Resend,
 *                       e.g. "Tropical Distillery Expenses <expenses@tropicaldistillery.com>"
 *   EXPENSE_EMAIL_TO    comma-separated approver addresses that get new-claim alerts
 *   QBO_CLIENT_ID       optional, with QBO_CLIENT_SECRET: an Intuit developer app's keys,
 *   QBO_CLIENT_SECRET   to send approved claims to QuickBooks Online as bills
 *   QBO_ENVIRONMENT     production (default) | sandbox
 *   PUBLIC_URL          optional, this site's address, used for links in emails and as
 *                       the QuickBooks redirect (PUBLIC_URL/api/admin/quickbooks/callback)
 *   SESSION_SECRET      optional; by default a secret is generated and kept with the data
 *   CLAIM_PREFIX        claim number prefix (default EX → EX-1001)
 *   TIMEZONE            where "today" is (default America/New_York)
 *   COOKIE_SECURE       auto (default) | always | never
 *   PORT                default 4200
 *
 * A .env file next to this one is read if present; real environment
 * variables take precedence over it.
 */

import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createApp } from "./src/app.mjs";
import { createEmailer, parseAddresses } from "./src/email.mjs";
import { openStore } from "./src/store/index.mjs";
import { createScanner } from "./src/scan.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));

try {
  process.loadEnvFile(path.join(ROOT, ".env"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

const env = process.env;

function fail(message) {
  console.error(`[config] ${message}`);
  process.exit(1);
}

const timeZone = env.TIMEZONE || "America/New_York";
try {
  new Intl.DateTimeFormat("en-US", { timeZone });
} catch {
  fail(`TIMEZONE "${timeZone}" is not a valid IANA time zone, e.g. America/New_York.`);
}

const claimPrefix = (env.CLAIM_PREFIX || "EX").trim().toUpperCase();
if (!/^[A-Z0-9]{1,6}$/.test(claimPrefix)) fail("CLAIM_PREFIX must be 1–6 letters or digits.");

if (/^(1|true|yes)$/i.test(env.REQUIRE_DATABASE || "") && !env.DATABASE_URL) {
  fail("REQUIRE_DATABASE is set but DATABASE_URL is missing. Add the database's connection string as DATABASE_URL.");
}

// The first month on expense reports: nothing dated before it can be added.
// Set FIRST_REPORT_MONTH to an empty value to allow any month.
const firstReportMonth = env.FIRST_REPORT_MONTH === undefined ? "2027-01" : env.FIRST_REPORT_MONTH.trim();
if (firstReportMonth && !/^\d{4}-(0[1-9]|1[0-2])$/.test(firstReportMonth)) fail("FIRST_REPORT_MONTH must look like 2027-01.");

const cookieSecure = env.COOKIE_SECURE || "auto";
if (!["auto", "always", "never"].includes(cookieSecure)) fail("COOKIE_SECURE must be auto, always or never.");

const config = {
  adminPassword: env.ADMIN_PASSWORD || "",
  sessionSecret: env.SESSION_SECRET || "",
  timeZone,
  claimPrefix,
  cookieSecure,
  firstReportMonth: firstReportMonth || null,
  publicDir: path.join(ROOT, "public"),
  publicUrl: env.PUBLIC_URL || "",
  quickbooks: {
    clientId: (env.QBO_CLIENT_ID || "").trim(),
    clientSecret: (env.QBO_CLIENT_SECRET || "").trim(),
    environment: (env.QBO_ENVIRONMENT || "production").trim().toLowerCase(),
  },
};
if (!["production", "sandbox"].includes(config.quickbooks.environment)) fail("QBO_ENVIRONMENT must be production or sandbox.");
if (Boolean(config.quickbooks.clientId) !== Boolean(config.quickbooks.clientSecret)) {
  console.warn("[config] QuickBooks is off: set both QBO_CLIENT_ID and QBO_CLIENT_SECRET.");
}

const port = Number(env.PORT || 4200);
const dataDir = env.DATA_DIR ? path.resolve(env.DATA_DIR) : path.join(ROOT, "data");

if (!config.adminPassword) console.warn("[config] ADMIN_PASSWORD is not set — the admin console is off.");
else if (config.adminPassword.length < 12) console.warn("[config] ADMIN_PASSWORD is short. Use at least 12 characters.");

const emailTo = parseAddresses(env.EXPENSE_EMAIL_TO);
const emailFrom = (env.EXPENSE_EMAIL_FROM || "").trim();
const emailsOn = Boolean(env.RESEND_API_KEY && emailFrom);
if (env.RESEND_API_KEY && !emailFrom) console.warn("[config] Emails are off: set EXPENSE_EMAIL_FROM to an address on a domain verified in Resend.");
if (emailsOn && !emailTo.length) console.warn("[config] EXPENSE_EMAIL_TO is not set, so approvers get no new-claim alerts.");
if (emailsOn && !env.PUBLIC_URL) console.warn("[config] PUBLIC_URL is not set, so emails can't link to the site.");

const store = await openStore({ databaseUrl: env.DATABASE_URL, dataDir });
const email = createEmailer({ apiKey: env.RESEND_API_KEY, from: emailFrom, adminTo: emailTo, baseUrl: env.PUBLIC_URL || "" });
const scanner = createScanner({ apiKey: (env.ANTHROPIC_API_KEY || "").trim() });
const handler = await createApp({ store, config, notify: email, mailer: email, scanner });

const server = http.createServer(handler);
server.listen(port, () => {
  console.log(`Tropical Distillery expenses   http://localhost:${port}`);
  console.log(`Data                           ${store.kind} (${store.location})`);
  console.log(`Admin console                  ${config.adminPassword ? `http://localhost:${port}/admin` : "off"}`);
  const qb = config.quickbooks;
  console.log(`QuickBooks                     ${qb.clientId && qb.clientSecret ? `on (${qb.environment}; connect it in the admin console)` : "off (set QBO_CLIENT_ID and QBO_CLIENT_SECRET)"}`);
  console.log(`Receipt scanning               ${scanner.enabled ? "on (Claude)" : "off (set ANTHROPIC_API_KEY)"}`);
  console.log(`Emails                         ${emailsOn ? `on (Resend, alerts to ${emailTo.length} address${emailTo.length === 1 ? "" : "es"})` : "off (set RESEND_API_KEY and EXPENSE_EMAIL_FROM)"}`);
});

function shutdown(signal) {
  console.log(`[server] ${signal} received, closing`);
  server.close(async () => {
    await store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
