// Expense emails, sent through Resend (https://resend.com):
//   - a new claim: an alert to the approvers (EXPENSE_EMAIL_TO), with any
//     warnings (no receipt, possible duplicate, over budget)
//   - a decision: approved, or declined with the reason, to the employee
//   - paid: to the employee, with the payment reference
//   - an invite from the admin: a link to create (or reset) a password
//
// Everything typed by someone else is escaped before it goes into the HTML.
// Sending never holds up or undoes a claim: emails go out one after another
// in the background, and failures are logged.

import { CATEGORIES, formatMoney, labelFor, monthLabel, monthOf } from "../public/assets/shared.js";

const RESEND_URL = "https://api.resend.com/emails";
const EMAIL_RE = /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]{2,}$/;

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** "a@x.com, b@y.com" → valid addresses only. */
export function parseAddresses(value) {
  return String(value ?? "")
    .split(/[,;\s]+/)
    .map((a) => a.trim().toLowerCase())
    .filter((a) => EMAIL_RE.test(a));
}

function calendarDate(iso) {
  if (!iso) return "";
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

function firstName(name) {
  return String(name || "").trim().split(/\s+/)[0] || "there";
}

const block = {
  p: (text) => ({ kind: "p", text }),
  note: (label, text) => ({ kind: "note", label, text }),
  details: (rows) => ({ kind: "details", rows: rows.filter(Boolean) }),
  button: (label, url) => (url ? { kind: "button", label, url } : null),
};

function claimDetails(claim, { forAdmin }) {
  return block.details([
    forAdmin ? ["Submitted by", `${claim.requester.name} <${claim.requester.email}>`] : null,
    ["Claim", claim.number],
    ["Amount", formatMoney(claim.amountCents)],
    ["Spent at", claim.merchant],
    ["Date", calendarDate(claim.date)],
    ["Category", labelFor(CATEGORIES, claim.category)],
    claim.description ? ["What for", claim.description] : null,
    ["Receipt", claim.receipt ? "Attached" : "None"],
  ]);
}

function linesTable(lines) {
  return block.details(lines.map((c) => [`${c.number} · ${calendarDate(c.date)}`, `${formatMoney(c.amountCents)} · ${c.merchant} · ${labelFor(CATEGORIES, c.category)}`]));
}

/** The emails one event sends, as [{ role, to, replyTo, subject, blocks }]. */
export function claimEmails(event, claim, { adminTo = [], baseUrl = "", flags = [], lines = [], late = false, due = "" } = {}) {
  const base = baseUrl.replace(/\/$/, "");
  const mine = base ? `${base}/expenses` : "";
  const review = base ? `${base}/admin` : "";
  const employee = [claim.requester.email];
  const amount = formatMoney(claim.amountCents);

  const month = monthLabel(monthOf(claim.date));
  const linesTotal = formatMoney(lines.reduce((n, c) => n + c.amountCents, 0));
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const grouped = { "claims.approved": "Approved", "claims.declined": "Not approved", "claims.paid": "Paid" };

  if (grouped[event]) {
    const status = event.split(".")[1];
    return [
      {
        role: "employee",
        to: employee,
        replyTo: adminTo,
        subject: `${grouped[event]}: ${plural(lines.length, "expense")} (${linesTotal}) on your ${month} report`,
        blocks: [
          block.p(`Hi ${firstName(claim.requester.name)},`),
          status === "approved"
            ? block.p(`${claim.decision?.by || "Your manager"} approved these expenses. You'll get another email when they're paid.`)
            : status === "declined"
              ? block.p(`${claim.decision?.by || "Your manager"} didn't approve these expenses. Fix them on your expenses page and they go straight back for approval.`)
              : block.p(`These expenses have been paid${claim.payment?.reference ? ` (reference ${claim.payment.reference})` : ""}.`),
          status !== "paid" && claim.decision?.note ? block.note(status === "declined" ? "Why" : "Note", claim.decision.note) : null,
          linesTable(lines),
          block.button("See your expenses", mine),
        ].filter(Boolean),
      },
    ];
  }

  switch (event) {
    case "report.submitted":
      return adminTo.length
        ? [
            {
              role: "admin",
              to: adminTo,
              replyTo: employee,
              subject: `${late ? "Late expense report" : "Expense report"}: ${claim.requester.name}, ${month} (${linesTotal})`,
              blocks: [
                block.p(`${claim.requester.name} sent their ${month} expense report: ${plural(lines.length, "expense")}, ${linesTotal}.${late ? ` It was due ${calendarDate(due)}.` : ""}`),
                flags.length ? block.note("Check before approving", flags.join("\n")) : null,
                linesTable(lines),
                block.button("Review the report", review),
              ].filter(Boolean),
            },
          ]
        : [];
    case "claim.submitted":
    case "claim.resubmitted":
      return adminTo.length
        ? [
            {
              role: "admin",
              to: adminTo,
              replyTo: employee,
              subject: `${event === "claim.resubmitted" ? "Updated" : "New"} expense claim ${claim.number}: ${amount} from ${claim.requester.name}`,
              blocks: [
                block.p(`${claim.requester.name} ${event === "claim.resubmitted" ? "updated and resubmitted" : "submitted"} an expense claim for approval.`),
                flags.length ? block.note("Check before approving", flags.join("\n")) : null,
                claimDetails(claim, { forAdmin: true }),
                block.button("Review claims", review),
              ].filter(Boolean),
            },
          ]
        : [];
    case "claim.approved":
      return [
        {
          role: "employee",
          to: employee,
          replyTo: adminTo,
          subject: `Approved: your ${amount} expense claim ${claim.number}`,
          blocks: [
            block.p(`Hi ${firstName(claim.requester.name)},`),
            block.p(`${claim.decision?.by || "Your manager"} approved your expense claim. You'll get another email when it's paid.`),
            claim.decision?.note ? block.note("Note", claim.decision.note) : null,
            claimDetails(claim, { forAdmin: false }),
            block.button("See your expenses", mine),
          ].filter(Boolean),
        },
      ];
    case "claim.declined":
      return [
        {
          role: "employee",
          to: employee,
          replyTo: adminTo,
          subject: `Not approved: your ${amount} expense claim ${claim.number}`,
          blocks: [
            block.p(`Hi ${firstName(claim.requester.name)},`),
            block.p(`${claim.decision?.by || "Your manager"} didn't approve this expense claim.`),
            block.note("Why", claim.decision?.note || "No reason was given. Reply to ask."),
            claimDetails(claim, { forAdmin: false }),
            block.p("You can fix and resubmit it from your expenses page, or reply to this email with questions."),
            block.button("See your expenses", mine),
          ].filter(Boolean),
        },
      ];
    case "claim.paid":
      return [
        {
          role: "employee",
          to: employee,
          replyTo: adminTo,
          subject: `Paid: your ${amount} expense claim ${claim.number}`,
          blocks: [
            block.p(`Hi ${firstName(claim.requester.name)},`),
            block.p(`Your expense claim for ${amount} has been paid.`),
            block.details([
              claim.payment?.reference ? ["Payment reference", claim.payment.reference] : null,
              claim.payment?.at ? ["Paid on", calendarDate(claim.payment.at.slice(0, 10))] : null,
            ]),
            claimDetails(claim, { forAdmin: false }),
            block.button("See your expenses", mine),
          ].filter(Boolean),
        },
      ];
    default:
      return [];
  }
}

/** "Put the app on your phone" with a link to /app, on the same site as `link`. */
function appLink(link) {
  try {
    return [block.p(`Then put the app on your phone: ${new URL("/app", link).href}`)];
  } catch {
    return [];
  }
}

/** An invite to create a password, or to choose a new one. Replies go to the approvers. */
export function inviteEmail(person, { link, by = "", days = 14, replyTo = [] } = {}) {
  const reset = Boolean(person.passwordSetAt);
  const who = by && by !== "Admin" ? by : "The expenses admin";
  return {
    role: "invite",
    to: [person.email],
    replyTo,
    subject: reset ? "Choose a new password for Tropical Distillery expenses" : "Create your Tropical Distillery expenses password",
    blocks: [
      block.p(`Hi ${firstName(person.name)},`),
      reset
        ? block.p(`${who} sent you a link to choose a new password for Tropical Distillery expenses.`)
        : block.p(`${who} invited you to Tropical Distillery expenses, where you submit receipts for reimbursement and see where each claim stands.`),
      block.button(reset ? "Choose a new password" : "Create your password", link),
      block.p(`You'll sign in with ${person.email} and the password you choose. The link works once and expires in ${days} days; if it runs out, ask for a new one.`),
      ...(reset ? [] : appLink(link)),
    ],
  };
}

/* -------------------------------------------------------------- rendering */

const INK = "#14203a";
const MUTED = "#556078";
const PINK = "#c92f74";
const BUTTON = "#cf3579";
const LINE = "#eadfd6";
const FOOTER = "Sent by Tropical Distillery expenses.";

function htmlBlock(b) {
  switch (b.kind) {
    case "p":
      return `<p style="margin:0 0 14px;font-size:15px;line-height:1.55">${escapeHtml(b.text)}</p>`;
    case "note":
      return `<div style="margin:0 0 16px;padding:12px 14px;background:#fdedf4;border-radius:10px"><div style="font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${PINK}">${escapeHtml(b.label)}</div><div style="margin-top:4px;font-size:15px;line-height:1.5;white-space:pre-line">${escapeHtml(b.text)}</div></div>`;
    case "details":
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;border-collapse:collapse">${b.rows
        .map(
          ([k, v]) =>
            `<tr><td style="padding:5px 12px 5px 0;font-size:13px;color:${MUTED};vertical-align:top;white-space:nowrap">${escapeHtml(k)}</td><td style="padding:5px 0;font-size:14px;line-height:1.45;white-space:pre-line">${escapeHtml(v)}</td></tr>`
        )
        .join("")}</table>`;
    case "button":
      return `<p style="margin:6px 0 18px"><a href="${escapeHtml(b.url)}" style="display:inline-block;padding:12px 22px;background:${BUTTON};color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;border-radius:999px">${escapeHtml(b.label)}</a></p>`;
    default:
      return "";
  }
}

function textBlock(b) {
  switch (b.kind) {
    case "p":
      return b.text;
    case "note":
      return `${b.label}: ${b.text}`;
    case "details":
      return b.rows.map(([k, v]) => `${k}: ${String(v).replace(/\n/g, ", ")}`).join("\n");
    case "button":
      return `${b.label}: ${b.url}`;
    default:
      return "";
  }
}

export function renderEmail({ subject, blocks, footer = FOOTER }) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head><body style="margin:0;padding:0;background:#fffaf5;color:${INK};font-family:Inter,'Segoe UI',Helvetica,Arial,sans-serif"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fffaf5"><tr><td align="center" style="padding:24px 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid ${LINE};border-radius:16px;overflow:hidden"><tr><td style="height:5px;background:#e84890;background-image:linear-gradient(90deg,#e84890,#50b0e0)"></td></tr><tr><td style="padding:26px 28px 10px"><div style="font-size:12px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:${PINK}">Tropical Distillery expenses</div><h1 style="margin:6px 0 16px;font-size:21px;line-height:1.3;color:${INK}">${escapeHtml(subject)}</h1>${blocks.map(htmlBlock).join("")}</td></tr></table><p style="max-width:560px;margin:14px auto 0;font-size:12px;line-height:1.5;color:${MUTED}">${escapeHtml(footer)}</p></td></tr></table></body></html>`;
  const text = `${subject}\n\n${blocks.map(textBlock).join("\n\n")}\n\n--\nTropical Distillery expenses\n`;
  return { html, text };
}

/* ---------------------------------------------------------------- sending */

/**
 * notify(event, claim, { flags }) for the app, or a no-op without an API key
 * and a from address. notify.invite(person, { link, by, key }) sends an
 * invite; notify.enabled says whether anything is sent at all. Emails go one
 * at a time, a little apart; a 429 or server error is retried twice.
 */
export function createEmailer({
  apiKey,
  from,
  adminTo = [],
  baseUrl = "",
  log = console,
  fetchImpl = (...args) => fetch(...args),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  gapMs = 250,
} = {}) {
  if (!apiKey || !from) {
    const off = () => Promise.resolve();
    off.enabled = false;
    off.invite = () => Promise.resolve();
    return off;
  }

  let queue = Promise.resolve();
  let last = 0;

  async function send(email, key) {
    const { html, text } = renderEmail(email);
    const body = JSON.stringify({ from, to: email.to, reply_to: email.replyTo?.length ? email.replyTo : undefined, subject: email.subject, html, text });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const wait = last + gapMs - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
      let response;
      try {
        response = await fetchImpl(RESEND_URL, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "Idempotency-Key": key },
          body,
          signal: AbortSignal.timeout(10000),
        });
      } catch (error) {
        if (attempt === 3) return log.error(`[email] couldn't reach Resend for "${email.subject}": ${error.message}`);
        await sleep(1000 * attempt);
        continue;
      }
      if (response.ok) {
        const { id } = await response.json().catch(() => ({}));
        return log.info?.(`[email] sent "${email.subject}" to ${email.to.length} address${email.to.length === 1 ? "" : "es"}${id ? ` (Resend id ${id})` : ""}`);
      }
      const retry = response.status === 429 || response.status >= 500;
      if (!retry || attempt === 3) {
        const detail = await response.text().catch(() => "");
        return log.error(`[email] Resend answered ${response.status} for "${email.subject}": ${detail.slice(0, 300)}`);
      }
      await sleep(Math.max(1000 * attempt, Number(response.headers.get("retry-after")) * 1000 || 0));
    }
  }

  function enqueue(email, key) {
    queue = queue.then(() => send(email, key)).catch((error) => log.error(`[email] ${error.message}`));
    return queue;
  }

  // The same event on the same claim is emailed once, even if a request is
  // retried: the key carries the claim's history length.
  function notify(event, claim, { flags = [], lines = [], late = false, due = "" } = {}) {
    for (const email of claimEmails(event, claim, { adminTo, baseUrl, flags, lines, late, due })) {
      enqueue(email, `${claim.id}:${event}:${claim.history.length}:${email.role}`);
    }
    return queue;
  }

  notify.enabled = true;
  notify.invite = (person, { link, by, key }) => enqueue(inviteEmail(person, { link, by, replyTo: adminTo }), `invite:${person.id}:${key}`);
  return notify;
}
