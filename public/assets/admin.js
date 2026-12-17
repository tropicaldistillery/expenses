// The admin console: approve and pay claims, see spending by person and
// category against budgets, and manage the team list and budgets.

import {
  $,
  $$,
  api,
  clear,
  clearFieldErrors,
  confirmDialog,
  createDrawer,
  el,
  formatCalendarDate,
  formatDate,
  formatDateTime,
  options,
  plural,
  setAlert,
  showFieldErrors,
  statusBadge,
  toast,
} from "./core.js";
import { BRAND_RATE_CENTS, BUDGET_PERIODS, CATEGORIES, OBJECTIVES, STATUSES, TRANSITIONS, US_STATES, formatMoney, isBrandClaim, labelFor, monthLabel, monthOf, parseMoney, periodNoun, periodRange, previousMonth, stateName } from "./shared.js";

/** "2026-12" → "2027-01". */
function nextMonth(month) {
  const [y, m] = month.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

const state = {
  admin: null,
  emailOn: false,
  today: "",
  claims: [],
  overdue: [], // reports past due with lines not sent
  people: [],
  brand: [], // each state's brand budget this month
  brandSales: {}, // { "2026-11": { rateCents, cases: { FL: 1200 } } }
  tab: "review",
  selected: { review: new Set(), pay: new Set() },
  all: { status: "", person: "", from: "", to: "", q: "" },
  spending: { range: "month", from: "", to: "" },
  qbo: null,
};

const drawer = createDrawer($("#claim-drawer"));

/* ------------------------------------------------------------------- api */

async function adminApi(path, options) {
  try {
    return await api(path, options);
  } catch (error) {
    if (error.status === 401) showSignIn();
    throw error;
  }
}

/* --------------------------------------------------------------- sign-in */

// Admins sign in with their own team email and password; the owner
// password (ADMIN_PASSWORD) is the fallback, with a typed name.
let signInMode = "person";

function remembered(key) {
  try {
    return localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

function remember(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore
  }
}

function setSignInMode(mode) {
  signInMode = mode;
  const form = $("#admin-signin-form");
  for (const node of form.querySelectorAll("[data-mode]")) node.hidden = node.dataset.mode !== mode;
  $("#admin-password-label").textContent = mode === "owner" ? "Owner password" : "Your password";
  $("#admin-mode-switch").textContent = mode === "owner" ? "Sign in with your own email instead" : "Use the owner password instead";
  clearFieldErrors(form);
  setAlert($(".form-alert", form), "");
  remember("tdexp:admin-mode", mode);
}

$("#admin-mode-switch").addEventListener("click", () => {
  setSignInMode(signInMode === "owner" ? "person" : "owner");
  (signInMode === "owner" ? $("#admin-name") : $("#admin-email")).focus();
});

function showSignIn() {
  $("#admin-app").hidden = true;
  $("#admin-chip").hidden = true;
  $("#admin-signin").hidden = false;
  $("#admin-name").value = remembered("tdexp:admin-name");
  $("#admin-email").value = remembered("tdexp:admin-email");
  setSignInMode(remembered("tdexp:admin-mode") === "owner" ? "owner" : "person");
  const first = signInMode === "owner" ? $("#admin-name") : $("#admin-email");
  (first.value ? $("#admin-password") : first).focus();
}

$("#admin-signin-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  clearFieldErrors(form);
  setAlert($(".form-alert", form), "");
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    const password = $("#admin-password").value;
    if (signInMode === "owner") {
      const name = $("#admin-name").value.trim();
      await api("/api/admin/session", { method: "POST", body: { name, password } });
      remember("tdexp:admin-name", name);
    } else {
      const email = $("#admin-email").value.trim();
      await api("/api/admin/session", { method: "POST", body: { email, password } });
      remember("tdexp:admin-email", email);
    }
    $("#admin-password").value = "";
    await start();
  } catch (error) {
    setAlert($(".form-alert", form), error.message);
    showFieldErrors(form, error.fieldErrors);
  } finally {
    button.disabled = false;
  }
});

$("[data-admin-sign-out]").addEventListener("click", async () => {
  await api("/api/admin/session", { method: "DELETE" }).catch(() => {});
  location.reload();
});

/* ------------------------------------------------------------------ load */

async function load() {
  const [claims, team, qbo] = await Promise.all([adminApi("/api/admin/claims"), adminApi("/api/admin/team"), adminApi("/api/admin/quickbooks")]);
  state.qbo = qbo;
  state.claims = claims.claims;
  state.overdue = claims.overdue ?? [];
  state.today = claims.today;
  state.people = team.people;
  state.brand = team.brand ?? [];
  state.brandSales = team.brandSales ?? {};
  for (const set of Object.values(state.selected)) {
    for (const id of set) if (!state.claims.some((c) => c.id === id)) set.delete(id);
  }
  render();
}

async function start() {
  const session = await adminApi("/api/admin/session");
  state.admin = session.admin;
  state.emailOn = session.emailOn;
  for (const node of $$("[data-admin-name]")) node.textContent = session.admin.name;
  $("#admin-chip").hidden = false;
  $("#admin-signin").hidden = true;
  $("#admin-app").hidden = false;
  const params = new URLSearchParams(location.search);
  if (params.get("qbo") === "connected") toast("QuickBooks is connected. Check the coding below, then save.", { timeout: 8000 });
  if (params.get("qbo_error")) toast(params.get("qbo_error"), { tone: "error", timeout: 10000 });
  if (params.has("qbo") || params.has("qbo_error")) history.replaceState(null, "", `/admin${location.hash}`);
  const fromHash = location.hash.slice(1);
  if ($$(".tab").some((t) => t.dataset.tab === fromHash)) state.tab = fromHash;
  await load();
}

$("#refresh").addEventListener("click", () => load().then(() => toast("Up to date.")).catch((e) => toast(e.message, { tone: "error" })));

for (const tab of $$(".tab")) {
  tab.addEventListener("click", () => {
    state.tab = tab.dataset.tab;
    history.replaceState(null, "", `#${state.tab}`);
    render();
  });
}

function render() {
  renderKpis();
  for (const tab of $$(".tab")) {
    const on = tab.dataset.tab === state.tab;
    tab.setAttribute("aria-selected", String(on));
    tab.tabIndex = on ? 0 : -1;
    $(`#panel-${tab.dataset.tab}`).hidden = !on;
  }
  const waiting = state.claims.filter((c) => c.status === "submitted").length;
  const toPay = state.claims.filter((c) => c.status === "approved").length;
  $("#tab-review").textContent = waiting ? `To approve (${waiting})` : "To approve";
  $("#tab-pay").textContent = toPay ? `To pay (${toPay})` : "To pay";
  const qbIssues = state.qbo?.connected ? state.qbo.problems.length + (state.qbo.broken ? 1 : 0) : 0;
  $("#tab-quickbooks").textContent = qbIssues ? `QuickBooks (${qbIssues} to fix)` : "QuickBooks";
  ({ review: renderReview, pay: renderPay, spending: renderSpending, all: renderAll, team: renderTeam, quickbooks: renderQuickBooks })[state.tab]();
}

/* ---------------------------------------------------------------- helpers */

const sum = (list) => list.reduce((n, c) => n + c.amountCents, 0);

function kpi(label, value, sub) {
  return el("div", { class: "card kpi" }, el("div", { class: "kpi-label", text: label }), el("div", { class: "kpi-value money", text: value }), sub ? el("div", { class: "kpi-sub", text: sub }) : null);
}

function renderKpis() {
  const { from: monthFrom } = periodRange("month", state.today);
  const year = state.today.slice(0, 4);
  const waiting = state.claims.filter((c) => c.status === "submitted");
  const toPay = state.claims.filter((c) => c.status === "approved");
  const paidMonth = state.claims.filter((c) => c.status === "paid" && (c.payment?.at ?? "") >= monthFrom);
  const spentYear = state.claims.filter((c) => ["submitted", "approved", "paid"].includes(c.status) && c.date.startsWith(year));
  clear(
    $("#kpis"),
    kpi("To approve", formatMoney(sum(waiting)), plural(waiting.length, "claim")),
    kpi("Approved, to pay", formatMoney(sum(toPay)), plural(toPay.length, "claim")),
    kpi("Paid this month", formatMoney(sum(paidMonth)), plural(paidMonth.length, "claim")),
    kpi(`Spent in ${year}`, formatMoney(sum(spentYear)), "Waiting, approved and paid")
  );
}

function meter(budget) {
  const pct = (cents) => `${Math.min(100, Math.max(0, (cents / budget.amountCents) * 100))}%`;
  const settled = el("span");
  settled.style.width = pct(budget.usedCents - budget.pendingCents);
  const pending = el("span", { class: "pending" });
  pending.style.left = settled.style.width;
  pending.style.width = pct(budget.pendingCents);
  return el("div", { class: `meter${budget.over ? " over" : ""}` }, settled, pending);
}

function budgetCell(budget) {
  if (!budget) return el("span", { class: "muted", text: "No budget" });
  return el(
    "div",
    { class: "budget-mini" },
    el("small", { text: `${formatMoney(budget.usedCents)} of ${formatMoney(budget.amountCents)} ${periodNoun(budget.period)}` }),
    meter(budget),
    el("small", { class: budget.over ? "field-error" : "", text: budget.over ? `${formatMoney(-budget.leftCents)} over` : `${formatMoney(budget.leftCents)} left` })
  );
}

function flagList(claim) {
  return claim.flags?.length ? el("div", { class: "flags" }, claim.flags.map((f) => el("span", { class: "flag", text: f }))) : null;
}

function receiptLink(claim) {
  if (!claim.receipt) return el("span", { class: "muted", text: "None" });
  return el("a", { href: `/api/receipts/${claim.receipt.id}`, target: "_blank", rel: "noopener", text: claim.receipt.type === "application/pdf" ? "PDF" : "Photo", onclick: (e) => e.stopPropagation() });
}

function empty(title, text) {
  return el("div", { class: "card empty" }, el("h2", { text: title }), el("p", { class: "muted", text }));
}

/** A table of claims; `selectable` adds checkboxes tied to state.selected[key]. */
function claimTable(claims, { selectable = null, showStatus = false } = {}) {
  const set = selectable ? state.selected[selectable] : null;
  const allBox = selectable
    ? el("input", {
        type: "checkbox",
        "aria-label": "Select all",
        checked: claims.length > 0 && claims.every((c) => set.has(c.id)),
        onchange: (e) => {
          for (const c of claims) e.target.checked ? set.add(c.id) : set.delete(c.id);
          render();
        },
      })
    : null;
  return el(
    "div",
    { class: "card table-wrap" },
    el(
      "table",
      { class: "table" },
      el(
        "thead",
        {},
        el(
          "tr",
          {},
          selectable ? el("th", {}, allBox) : null,
          el("th", { text: "Claim" }),
          el("th", { text: "Employee" }),
          el("th", { text: "Date" }),
          el("th", { text: "Where / what for" }),
          el("th", { text: "Category" }),
          el("th", { text: "Receipt" }),
          showStatus ? el("th", { text: "Status" }) : null,
          el("th", { class: "num", text: "Amount" })
        )
      ),
      el(
        "tbody",
        {},
        claims.map((c) =>
          el(
            "tr",
            { class: "clickable", onclick: () => openClaim(c.id) },
            selectable
              ? el(
                  "td",
                  { onclick: (e) => e.stopPropagation() },
                  el("input", {
                    type: "checkbox",
                    "aria-label": `Select ${c.number}`,
                    checked: set.has(c.id),
                    onchange: (e) => {
                      e.target.checked ? set.add(c.id) : set.delete(c.id);
                      render();
                    },
                  })
                )
              : null,
            el("td", {}, el("strong", { text: c.number })),
            el("td", {}, c.requester.name, c.onTeam ? null : el("div", { class: "fine", text: "No longer on the team" })),
            el("td", {}, el("div", { text: formatCalendarDate(c.date) }), el("div", { class: "fine" }, `${monthLabel(c.month ?? monthOf(c.date))} report`, c.late ? el("span", { class: "flag late-tag", text: "Late" }) : null)),
            el("td", {}, el("div", { text: c.merchant }), el("div", { class: "fine", text: c.description.length > 90 ? `${c.description.slice(0, 90)}…` : c.description }), flagList(c)),
            el("td", { class: "small", text: categoryText(c) }),
            el("td", {}, receiptLink(c)),
            showStatus ? el("td", {}, statusBadge(c.status)) : null,
            el("td", { class: "num" }, el("strong", { text: formatMoney(c.amountCents) }))
          )
        )
      )
    )
  );
}

/** A small form dialog with one text field. Resolves to the text, or null if cancelled. */
function promptDialog({ title, body, label, required = false, requiredMessage = "", confirmLabel = "Save", danger = false, multiline = false, value = "" }) {
  return new Promise((resolve) => {
    const input = multiline
      ? el("textarea", { id: "prompt-input", name: "value", rows: "3", maxlength: "500" })
      : el("input", { id: "prompt-input", name: "value", type: "text", maxlength: "120", autocomplete: "off" });
    input.value = value;
    let result = null;
    const form = el(
      "form",
      { novalidate: true },
      el("h2", { id: "prompt-title", text: title }),
      body ? el("p", { class: "muted", text: body }) : null,
      el("div", { class: "field" }, el("label", { for: "prompt-input", text: label }), input),
      el(
        "div",
        { class: "dialog-actions" },
        el("button", { type: "button", class: "btn btn-secondary", text: "Cancel", onclick: () => dialog.close() }),
        el("button", { type: "submit", class: danger ? "btn btn-danger solid" : "btn", text: confirmLabel })
      )
    );
    const dialog = el("dialog", { class: "confirm", "aria-labelledby": "prompt-title" }, form);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (required && !input.value.trim()) return showFieldErrors(form, { value: requiredMessage || "Fill this in." });
      result = input.value.trim();
      dialog.close();
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(result);
    });
    document.body.append(dialog);
    dialog.showModal();
    input.focus();
  });
}

/* ------------------------------------------------------------- decisions */

async function decide(ids, status) {
  const claims = ids.map((id) => state.claims.find((c) => c.id === id)).filter(Boolean);
  const total = formatMoney(sum(claims));
  let note = "";
  if (status === "declined") {
    note = await promptDialog({
      title: `Decline ${claims.length === 1 ? claims[0].number : plural(claims.length, "claim")}?`,
      body: "They'll get an email with your reason, and can fix and resubmit.",
      label: "Why",
      multiline: true,
      required: true,
      requiredMessage: "Say why, so they can fix it.",
      confirmLabel: "Decline",
      danger: true,
    });
    if (note === null) return false;
  } else if (status === "approved") {
    const flagged = claims.filter((c) => c.flags?.length);
    if (flagged.length) {
      const ok = await confirmDialog({
        title: `Approve ${plural(claims.length, "claim")} (${total})?`,
        body: `${flagged.length === 1 ? `${flagged[0].number} has` : `${flagged.length} of them have`} warnings: ${[...new Set(flagged.flatMap((c) => c.flags))].join("; ")}.`,
        confirmLabel: "Approve anyway",
        cancelLabel: "Go back",
      });
      if (!ok) return false;
    }
  } else if (status === "submitted") {
    const ok = await confirmDialog({
      title: `Reopen ${claims.length === 1 ? claims[0].number : plural(claims.length, "claim")}?`,
      body: "It goes back to waiting for approval, as if no decision had been made.",
      confirmLabel: "Reopen",
      cancelLabel: "Keep it",
    });
    if (!ok) return false;
  }
  try {
    const { changed } = await adminApi("/api/admin/claims/decide", { method: "POST", body: { ids, status, note } });
    const verb = { approved: "Approved", declined: "Declined", submitted: "Reopened" }[status];
    toast(`${verb} ${plural(changed, "claim")}${status === "approved" ? ` (${total})` : ""}.${state.emailOn && status !== "submitted" ? " They've been emailed." : ""}`);
    for (const set of Object.values(state.selected)) for (const id of ids) set.delete(id);
    await load();
    return true;
  } catch (error) {
    toast(error.message, { tone: "error", timeout: 8000 });
    return false;
  }
}

async function pay(ids) {
  const claims = ids.map((id) => state.claims.find((c) => c.id === id)).filter(Boolean);
  const people = new Set(claims.map((c) => c.personId));
  const reference = await promptDialog({
    title: `Mark ${plural(claims.length, "claim")} paid (${formatMoney(sum(claims))})?`,
    body: people.size === 1 ? `Paid to ${claims[0].requester.name}.` : `Paid to ${people.size} people.`,
    label: "Payment reference (optional): payroll date, check number or transfer ID",
    confirmLabel: "Mark paid",
  });
  if (reference === null) return false;
  try {
    const result = await adminApi("/api/admin/claims/pay", { method: "POST", body: { ids, reference } });
    toast(`Marked ${plural(result.paid, "claim")} paid (${formatMoney(result.totalCents)}).${state.emailOn ? " They've been emailed." : ""}`);
    for (const id of ids) state.selected.pay.delete(id);
    await load();
    return true;
  } catch (error) {
    toast(error.message, { tone: "error", timeout: 8000 });
    return false;
  }
}

function bulkBar(key, actions) {
  const set = state.selected[key];
  if (!set.size) return null;
  const chosen = state.claims.filter((c) => set.has(c.id));
  return el(
    "div",
    { class: "bulk-bar", role: "region", "aria-label": "Selected claims" },
    el("strong", { text: `${plural(chosen.length, "claim")} selected · ${formatMoney(sum(chosen))}` }),
    actions.map(([label, fn, cls]) => el("button", { type: "button", class: `btn btn-sm ${cls ?? ""}`, text: label, onclick: () => fn([...set]) })),
    el("button", { type: "button", class: "btn btn-sm btn-secondary", text: "Clear", onclick: () => { set.clear(); render(); } })
  );
}

/* ---------------------------------------------------------------- review */

function renderReview() {
  const waiting = state.claims.filter((c) => c.status === "submitted").sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const panel = $("#panel-review");
  const reports = overduePanel();
  if (!waiting.length) return clear(panel, reports, empty("Nothing to approve", "Expenses show up here when people send their monthly reports, due on the 5th."));
  clear(
    panel,
    reports,
    el("p", { class: "muted", text: "Oldest first. Click an expense to see the receipt, its policy details and its history." }),
    bulkBar("review", [
      ["Approve", (ids) => decide(ids, "approved")],
      ["Decline", (ids) => decide(ids, "declined"), "btn-danger solid"],
    ]),
    claimTable(waiting, { selectable: "review" })
  );
}

/* --------------------------------------------------------------- reports */

/** Reports past due that haven't been sent, and reopening closed ones. */
function overduePanel() {
  const rows = state.overdue;
  const table = rows.length
    ? el(
        "div",
        { class: "card table-wrap" },
        el(
          "table",
          { class: "table" },
          el("thead", {}, el("tr", {}, el("th", { text: "Employee" }), el("th", { text: "Report" }), el("th", { text: "Where it stands" }), el("th", { class: "num", text: "Not sent" }), el("th", {}))),
          el(
            "tbody",
            {},
            rows.map((r) =>
              el(
                "tr",
                {},
                el("td", {}, el("strong", { text: r.name }), el("div", { class: "fine", text: r.email })),
                el("td", { text: r.label }),
                el(
                  "td",
                  { class: "small" },
                  r.state === "locked"
                    ? el("span", { class: "field-error", text: `Closed ${formatCalendarDate(r.lastDay)}` })
                    : r.reopened
                      ? "Reopened, waiting for them to send it"
                      : `Due ${formatCalendarDate(r.due)}; closes ${formatCalendarDate(r.lastDay)}`
                ),
                el("td", { class: "num" }, el("strong", { text: formatMoney(r.totalCents) }), el("div", { class: "fine", text: plural(r.lines, "expense") })),
                el("td", { class: "num" }, r.state === "locked" ? el("button", { type: "button", class: "btn btn-secondary btn-sm", text: "Reopen", onclick: () => reopen(r.personId, r.month, r.name) }) : null)
              )
            )
          )
        )
      )
    : null;

  // Reopen any month for anyone, e.g. for an expense they never added in time.
  const person = el("select", { id: "reopen-person", "aria-label": "Employee" }, options(state.people.map((p) => [p.id, p.name || p.email]), { placeholder: "Employee…" }));
  const month = el("input", { id: "reopen-month", type: "month", "aria-label": "Month", max: monthOf(state.today) });
  const reopenForm = el(
    "form",
    {
      class: "reopen-form",
      novalidate: true,
      onsubmit: (e) => {
        e.preventDefault();
        if (!person.value || !month.value) return toast("Choose the employee and the month to reopen.");
        reopen(person.value, month.value, person.selectedOptions[0]?.textContent ?? "");
      },
    },
    el("span", { class: "small muted", text: "Reopen a closed report:" }),
    person,
    month,
    el("button", { type: "submit", class: "btn btn-secondary btn-sm", text: "Reopen" })
  );

  return el(
    "div",
    { class: "overdue" },
    el("h2", { class: "section-title", text: rows.length ? `Reports not sent on time (${rows.length})` : "Monthly reports" }),
    el(
      "p",
      { class: "muted small", text: "Each month's report is due on the 5th of the next month. Late reports can still be sent for 30 days; after that they close until you reopen them." }
    ),
    table,
    reopenForm
  );
}

async function reopen(personId, month, name) {
  const ok = await confirmDialog({
    title: `Reopen ${name ? `${name}'s ` : ""}${monthLabel(month)} report?`,
    body: "They'll be able to add expenses for that month and send the report. It closes again once they send it.",
    confirmLabel: "Reopen it",
  });
  if (!ok) return;
  try {
    await adminApi("/api/admin/reports/reopen", { method: "POST", body: { personId, month } });
    toast(`${monthLabel(month)} report reopened${name ? ` for ${name}` : ""}.`);
    await load();
  } catch (error) {
    toast(error.message, { tone: "error" });
  }
}

/* ------------------------------------------------------------------- pay */

function renderPay() {
  const approved = state.claims.filter((c) => c.status === "approved").sort((a, b) => a.requester.name.localeCompare(b.requester.name) || a.date.localeCompare(b.date));
  const panel = $("#panel-pay");
  if (!approved.length) return clear(panel, empty("Nothing to pay", "Approved claims wait here until you mark them paid."));
  const byPerson = new Map();
  for (const c of approved) {
    const row = byPerson.get(c.personId) ?? { name: c.requester.name, email: c.requester.email, ids: [], cents: 0 };
    row.ids.push(c.id);
    row.cents += c.amountCents;
    byPerson.set(c.personId, row);
  }
  clear(
    panel,
    el(
      "div",
      { class: "card table-wrap" },
      el(
        "table",
        { class: "table" },
        el("thead", {}, el("tr", {}, el("th", { text: "Pay" }), el("th", { text: "Claims" }), el("th", { class: "num", text: "Amount" }), el("th", {}))),
        el(
          "tbody",
          {},
          [...byPerson.values()].map((row) =>
            el(
              "tr",
              {},
              el("td", {}, el("strong", { text: row.name }), el("div", { class: "fine", text: row.email })),
              el("td", { text: String(row.ids.length) }),
              el("td", { class: "num" }, el("strong", { text: formatMoney(row.cents) })),
              el("td", { class: "num" }, el("button", { type: "button", class: "btn btn-sm", text: "Mark paid", onclick: () => pay(row.ids) }))
            )
          ),
          el("tr", {}, el("td", {}, el("strong", { text: "Total" })), el("td", { text: String(approved.length) }), el("td", { class: "num" }, el("strong", { text: formatMoney(sum(approved)) })), el("td", {}))
        )
      )
    ),
    el(
      "div",
      { class: "toolbar" },
      el("a", { class: "btn btn-secondary btn-sm", href: "/api/admin/claims.csv?status=approved", text: "Download for payroll (CSV)" })
    ),
    bulkBar("pay", [["Mark paid", pay]]),
    claimTable(approved, { selectable: "pay" })
  );
}

/* -------------------------------------------------------------- spending */

function spendingRange() {
  const s = state.spending;
  const t = state.today;
  if (s.range === "custom") return { from: s.from, to: s.to };
  if (s.range === "last-month") {
    const [y, m] = t.split("-").map(Number);
    const prev = m === 1 ? `${y - 1}-12-15` : `${y}-${String(m - 1).padStart(2, "0")}-15`;
    return periodRange("month", prev);
  }
  if (s.range === "all") return { from: "", to: "" };
  return periodRange(s.range, t);
}

async function renderSpending() {
  const panel = $("#panel-spending");
  const { from, to } = spendingRange();
  const ranges = [["month", "This month"], ["last-month", "Last month"], ["quarter", "This quarter"], ["year", "This year"], ["all", "All time"], ["custom", "Dates…"]];
  const fromInput = el("input", { type: "date", value: state.spending.from, "aria-label": "From", onchange: (e) => { state.spending.from = e.target.value; renderSpending(); } });
  const toInput = el("input", { type: "date", value: state.spending.to, "aria-label": "To", onchange: (e) => { state.spending.to = e.target.value; renderSpending(); } });
  const controls = el(
    "div",
    { class: "toolbar" },
    el(
      "div",
      { class: "chips", role: "group", "aria-label": "Period" },
      ranges.map(([id, label]) => el("button", { type: "button", class: "chip", "aria-pressed": String(state.spending.range === id), text: label, onclick: () => { state.spending.range = id; renderSpending(); } }))
    ),
    state.spending.range === "custom" ? el("span", {}, fromInput, " to ", toInput) : null,
    el("a", { class: "btn btn-secondary btn-sm", href: `/api/admin/claims.csv?${new URLSearchParams({ from, to })}`, text: "Download claims (CSV)" })
  );
  clear(panel, controls, el("div", { class: "card skeleton claim-skel" }));
  let report;
  try {
    report = await adminApi(`/api/admin/spending?${new URLSearchParams({ from, to })}`);
  } catch (error) {
    return clear(panel, controls, empty("We couldn't load spending", error.message));
  }
  if (state.tab !== "spending") return;
  const rangeText = from || to ? `${from ? formatCalendarDate(from) : "the start"} to ${to ? formatCalendarDate(to) : "today"}` : "all time";
  const maxCat = Math.max(1, ...Object.values(report.byCategory));
  const catRows = CATEGORIES.filter((c) => report.byCategory[c.id]).sort((a, b) => report.byCategory[b.id] - report.byCategory[a.id]);
  const catBar = (cents) => {
    const bar = el("span");
    bar.style.width = `${(cents / maxCat) * 100}%`;
    return el("div", { class: "meter" }, bar);
  };
  clear(
    panel,
    controls,
    el("p", { class: "muted", text: `${formatMoney(report.totalCents)} spent, ${rangeText} (${formatMoney(report.teCents)} T&E, ${formatMoney(report.brandCents)} brand): ${formatMoney(report.byStatus.paid)} paid, ${formatMoney(report.byStatus.approved)} approved to pay, ${formatMoney(report.byStatus.submitted)} waiting. Declined claims aren't counted. Budgets show the current period.` }),
    el("h2", { class: "section-title", text: "T&E by employee" }),
    el(
      "div",
      { class: "card table-wrap" },
      el(
        "table",
        { class: "table" },
        el(
          "thead",
          {},
          el("tr", {}, el("th", { text: "Employee" }), el("th", { class: "num", text: "Claims" }), el("th", { class: "num", text: "Waiting" }), el("th", { class: "num", text: "Approved" }), el("th", { class: "num", text: "Paid" }), el("th", { class: "num", text: "T&E total" }), el("th", { text: "T&E budget now" }))
        ),
        el(
          "tbody",
          {},
          report.people.map((p) =>
            el(
              "tr",
              {
                class: "clickable",
                onclick: () => {
                  Object.assign(state.all, { person: p.personId, status: "", from, to, q: "" });
                  state.tab = "all";
                  render();
                },
              },
              el("td", {}, el("strong", { text: p.name || p.email }), el("div", { class: "fine", text: p.onTeam ? p.email : "No longer on the team" })),
              el("td", { class: "num", text: String(p.claims) }),
              el("td", { class: "num", text: formatMoney(p.byStatus.submitted) }),
              el("td", { class: "num", text: formatMoney(p.byStatus.approved) }),
              el("td", { class: "num", text: formatMoney(p.byStatus.paid) }),
              el("td", { class: "num" }, el("strong", { text: formatMoney(p.totalCents) })),
              el("td", {}, budgetCell(p.budget))
            )
          )
        )
      )
    ),
    el("h2", { class: "section-title", text: "Brand budget by state" }),
    report.brand.length
      ? el(
          "div",
          { class: "card table-wrap" },
          el(
            "table",
            { class: "table" },
            el(
              "thead",
              {},
              el("tr", {}, el("th", { text: "State" }), el("th", { class: "num", text: "Lines" }), el("th", { class: "num", text: "Waiting" }), el("th", { class: "num", text: "Approved" }), el("th", { class: "num", text: "Paid" }), el("th", { class: "num", text: "Total" }), el("th", { text: "Brand budget this month" }))
            ),
            el(
              "tbody",
              {},
              report.brand.map((b) =>
                el(
                  "tr",
                  {},
                  el("td", {}, el("strong", { text: b.name })),
                  el("td", { class: "num", text: String(b.claims) }),
                  el("td", { class: "num", text: formatMoney(b.byStatus.submitted) }),
                  el("td", { class: "num", text: formatMoney(b.byStatus.approved) }),
                  el("td", { class: "num", text: formatMoney(b.byStatus.paid) }),
                  el("td", { class: "num" }, el("strong", { text: formatMoney(b.totalCents) })),
                  el("td", {}, b.budget?.loaded ? budgetCell(b.budget) : el("span", { class: "muted small", text: `${monthLabel(b.budget.salesMonth)} sales not loaded` }))
                )
              )
            )
          )
        )
      : empty("No state brand budgets yet", "Load last month's cases sold by state in Team & budgets, under State brand budgets."),
    el(
      "div",
      { class: "card card-pad" },
      el("h2", { text: "By category" }),
      catRows.length
        ? el("div", { class: "cat-bars" }, catRows.map((c) => el("div", { class: "cat-bar" }, el("span", { text: c.label }), catBar(report.byCategory[c.id]), el("span", { class: "num", text: formatMoney(report.byCategory[c.id]) }))))
        : el("p", { class: "muted", text: "Nothing spent in this period." })
    )
  );
}

/* ------------------------------------------------------------ all claims */

function renderAll() {
  const f = state.all;
  const q = f.q.trim().toLowerCase();
  const shown = state.claims.filter(
    (c) =>
      (!f.status || c.status === f.status) &&
      (!f.person || c.personId === f.person) &&
      (!f.from || c.date >= f.from) &&
      (!f.to || c.date <= f.to) &&
      (!q || [c.number, c.merchant, c.description, c.requester.name, c.requester.email].some((t) => t.toLowerCase().includes(q)))
  );
  const people = [...new Map(state.claims.map((c) => [c.personId, c.requester.name])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const csv = new URLSearchParams(Object.entries({ status: f.status, person: f.person, from: f.from, to: f.to }).filter(([, v]) => v));
  const set = (key) => (e) => {
    state.all[key] = e.target.value;
    renderAll();
  };
  const search = el("input", { type: "search", placeholder: "Search claims", "aria-label": "Search claims", value: f.q });
  search.addEventListener("input", (e) => {
    state.all.q = e.target.value;
    clearTimeout(search.timer);
    search.timer = setTimeout(() => {
      renderAll();
      const again = $("#panel-all input[type=search]");
      again?.focus();
      again?.setSelectionRange(again.value.length, again.value.length);
    }, 250);
  });
  clear(
    $("#panel-all"),
    el(
      "div",
      { class: "toolbar" },
      el("div", { class: "search" }, search),
      el("select", { "aria-label": "Status", onchange: set("status") }, options(STATUSES, { placeholder: "Any status", selected: f.status })),
      el("select", { "aria-label": "Employee", onchange: set("person") }, options(people, { placeholder: "Everyone", selected: f.person })),
      el("input", { type: "date", "aria-label": "From", value: f.from, onchange: set("from") }),
      el("input", { type: "date", "aria-label": "To", value: f.to, onchange: set("to") }),
      el("a", { class: "btn btn-secondary btn-sm", href: `/api/admin/claims.csv?${csv}`, text: "Download (CSV)" })
    ),
    el("p", { class: "muted", text: `${plural(shown.length, "claim")} · ${formatMoney(sum(shown.filter((c) => c.status !== "declined")))} not counting declined` }),
    shown.length ? claimTable(shown, { showStatus: true }) : empty("No claims match", "Try a different filter.")
  );
}

/* ---------------------------------------------------------- claim drawer */

/** The T&E policy details on a line, as [label, value] rows. */
/** "Travel Meals", or "Brand Pull-Through · FL" for a state brand budget line. */
function categoryText(claim) {
  const label = labelFor(CATEGORIES, claim.category);
  return isBrandClaim(claim) && claim.details?.state ? `${label} · ${claim.details.state}` : label;
}

function detailRows(claim) {
  const d = claim.details ?? {};
  const rows = [];
  if (isBrandClaim(claim)) rows.push(["Charged to", d.state ? `${stateName(d.state)} brand budget` : "A state brand budget"]);
  if (d.market) rows.push(["Market", d.market === "high" ? "High-cost market" : "Standard market"]);
  if (claim.category === "airfare") rows.push(["Flight", d.longFlight ? "West Coast or over 4 hours" : "Standard"]);
  if (d.nights) rows.push(["Nights", String(d.nights)]);
  if (d.account) rows.push(["Account", d.account]);
  if (d.attendees) rows.push(["Attendees", `${d.attendees}${d.guests ? ` (${d.guests} people)` : ""}`]);
  if (d.objective) rows.push(["Objective", labelFor(OBJECTIVES, d.objective)]);
  if (d.result) rows.push(["Result", d.result]);
  if (d.nextAction) rows.push(["Next action", `${d.nextAction}${d.followUpDate ? `, by ${formatCalendarDate(d.followUpDate)}` : ""}`]);
  rows.push(["Written approval", d.approvedBy ? `${d.approvedBy}${d.approvalNote ? `: ${d.approvalNote}` : ""}` : "None given"]);
  return rows;
}

function openClaim(id) {
  const claim = state.claims.find((c) => c.id === id);
  if (!claim) return;
  $("#detail-title").textContent = `${claim.number} · ${formatMoney(claim.amountCents)}`;
  const receiptUrl = claim.receipt ? `/api/receipts/${claim.receipt.id}` : null;
  clear(
    $("#detail-body"),
    el("div", { class: "flags" }, statusBadge(claim.status)),
    flagList(claim),
    el(
      "dl",
      { class: "detail-list" },
      [
        ["Employee", `${claim.requester.name} <${claim.requester.email}>`],
        ["Date", formatCalendarDate(claim.date)],
        ["Where", claim.merchant],
        ["Category", categoryText(claim)],
        ["Amount", formatMoney(claim.amountCents)],
        ["Business purpose", claim.description],
        ...detailRows(claim),
        ["Report", `${monthLabel(claim.month ?? monthOf(claim.date))}${claim.submittedAt ? `, sent ${formatDateTime(claim.submittedAt)}` : ""}${claim.late ? " (late)" : ""}`],
        ["Added", formatDateTime(claim.createdAt)],
        claim.decision ? ["Decision", `${labelFor(STATUSES, claim.decision.status)} by ${claim.decision.by}${claim.decision.note ? `: ${claim.decision.note}` : ""}`] : null,
        claim.payment ? ["Paid", `${formatDate(claim.payment.at)} by ${claim.payment.by}${claim.payment.reference ? ` · ${claim.payment.reference}` : ""}`] : null,
      ]
        .filter(Boolean)
        .flatMap(([k, v]) => [el("dt", { text: k }), el("dd", { text: v })])
    ),
    el("h3", { text: "Receipt" }),
    receiptUrl
      ? [
          claim.receipt.type === "application/pdf"
            ? el("iframe", { class: "receipt-view", src: receiptUrl, title: `Receipt for ${claim.number}` })
            : el("a", { href: receiptUrl, target: "_blank", rel: "noopener" }, el("img", { class: "receipt-view", src: receiptUrl, alt: `Receipt for ${claim.number}` })),
          el("p", { class: "fine" }, el("a", { href: `${receiptUrl}?download=1`, text: "Download receipt" })),
        ]
      : el("p", { class: "muted", text: "No receipt attached." }),
    qboSection(claim),
    el("h3", { text: "History" }),
    el(
      "ul",
      { class: "history" },
      claim.history
        .slice()
        .reverse()
        .map((h) => el("li", { text: `${formatDateTime(h.at)} · ${labelFor(STATUSES, h.status)} · ${h.by}${h.note ? ` · ${h.note}` : ""}` }))
    )
  );
  const act = (label, fn, cls = "") => el("button", { type: "button", class: `btn btn-block ${cls}`, text: label, onclick: async () => { if (await fn()) drawer.close(); } });
  const next = TRANSITIONS[claim.status] ?? [];
  clear(
    $("#detail-foot"),
    next.includes("approved") ? act(claim.status === "paid" ? "Undo payment" : "Approve", () => decide([claim.id], "approved")) : null,
    next.includes("paid") ? act("Mark paid", () => pay([claim.id])) : null,
    next.includes("declined") ? act("Decline", () => decide([claim.id], "declined"), "btn-danger") : null,
    next.includes("submitted") ? act("Reopen", () => decide([claim.id], "submitted"), "btn-secondary") : null
  );
  drawer.open();
}

/* ------------------------------------------------------------ QuickBooks */

function qboSection(claim) {
  const q = claim.qbo;
  if (!q) return null;
  const link = (url, text) => el("a", { href: url, target: "_blank", rel: "noopener", text });
  const lines = [];
  if (q.error) lines.push(el("p", { class: "claim-note declined" }, `Not synced: ${q.error} `, el("button", { type: "button", class: "link-button", text: "Try again", onclick: () => retryQbo([claim.id]) })));
  else if (q.pending) lines.push(el("p", { class: "muted", text: "Syncing with QuickBooks…" }));
  if (q.billUrl) lines.push(el("p", {}, link(q.billUrl, "Bill in QuickBooks"), q.receiptAttached ? " · receipt attached" : ""));
  if (q.paymentUrl) lines.push(el("p", {}, link(q.paymentUrl, "Bill payment in QuickBooks")));
  if (q.noPaymentAccount) lines.push(el("p", { class: "muted", text: "Payment not recorded in QuickBooks: no pay-from account is chosen in the QuickBooks tab." }));
  if (q.notSent) lines.push(el("p", { class: "muted", text: "Not sent to QuickBooks: it was approved before the date sync starts from (QuickBooks tab)." }));
  if (!lines.length) lines.push(el("p", { class: "muted", text: "Goes to QuickBooks as a bill once it's approved." }));
  return [el("h3", { text: "QuickBooks" }), lines];
}

async function retryQbo(ids = null) {
  try {
    const status = await adminApi("/api/admin/quickbooks/sync", { method: "POST", body: ids ? { ids } : {} });
    toast(status.problems.length ? `${plural(status.problems.length, "claim")} still can't sync. See the QuickBooks tab.` : "QuickBooks is up to date.", { tone: status.problems.length ? "error" : "info" });
    drawer.close();
    await load();
  } catch (error) {
    toast(error.message, { tone: "error" });
  }
}

async function connectQbo() {
  try {
    const { url } = await adminApi("/api/admin/quickbooks/connect", { method: "POST", body: {} });
    location.href = url;
  } catch (error) {
    toast(error.message, { tone: "error", timeout: 8000 });
  }
}

async function renderQuickBooks() {
  const panel = $("#panel-quickbooks");
  const q = state.qbo;
  if (!q) return clear(panel, el("div", { class: "card skeleton claim-skel" }));

  if (!q.configured) {
    return clear(
      panel,
      el(
        "div",
        { class: "card card-pad stack" },
        el("h2", { text: "Connect QuickBooks" }),
        el("p", { text: "Approved claims can go to QuickBooks Online as bills, coded to the account you choose for each category, with the receipt attached. Paid claims are recorded as bill payments." }),
        el("p", { class: "muted", text: "To turn it on, add the QBO_CLIENT_ID and QBO_CLIENT_SECRET settings from your Intuit developer app on the server (Render → Environment). The README explains the steps." })
      )
    );
  }

  if (!q.connected || q.broken) {
    return clear(
      panel,
      el(
        "div",
        { class: "card card-pad stack" },
        el("h2", { text: q.broken ? "Reconnect QuickBooks" : "Connect QuickBooks" }),
        q.broken ? el("p", { class: "claim-note declined", text: q.broken }) : null,
        el("p", { text: "You'll sign in to QuickBooks and choose the company. After that, approved claims become bills to the employee, coded to the account you pick for each category, with the receipt attached." }),
        q.environment === "sandbox" ? el("p", { class: "flag", text: "Sandbox: test company only" }) : null,
        el("div", {}, el("button", { type: "button", class: "btn", text: q.broken ? "Reconnect QuickBooks" : "Connect to QuickBooks", onclick: connectQbo }))
      )
    );
  }

  clear(panel, el("div", { class: "card skeleton claim-skel" }));
  let full;
  try {
    full = await adminApi("/api/admin/quickbooks?accounts=1");
  } catch (error) {
    return clear(panel, empty("We couldn't reach QuickBooks", error.message));
  }
  if (state.tab !== "quickbooks") return;
  state.qbo = full;
  const accounts = full.accounts;
  const settings = full.settings;

  const header = el(
    "div",
    { class: "card card-pad" },
    el("div", { class: "toolbar" },
      el("div", {},
        el("h2", { text: `Connected to ${full.companyName || "QuickBooks"}` }),
        el("p", { class: "fine", text: `${full.environment === "sandbox" ? "Sandbox · " : ""}Connected ${formatDate(full.connectedAt)}${full.connectedBy ? ` by ${full.connectedBy}` : ""}` })
      ),
      el("button", {
        type: "button",
        class: "btn btn-secondary btn-sm",
        text: "Disconnect",
        onclick: async () => {
          const ok = await confirmDialog({ title: "Disconnect QuickBooks?", body: "Nothing more is sent to QuickBooks. Bills already there stay there.", confirmLabel: "Disconnect", danger: true });
          if (!ok) return;
          await adminApi("/api/admin/quickbooks/disconnect", { method: "POST", body: {} });
          toast("QuickBooks disconnected.");
          await load();
        },
      })
    ),
    el("p", { class: "muted", text: "Each approved claim becomes a bill to the employee (set up as a vendor in QuickBooks), dated the day of the expense and numbered with the claim number, with the receipt attached. Marking it paid records a bill payment. Declining or reopening an approved claim takes its bill back out." })
  );

  const status = el(
    "div",
    { class: "card card-pad stack" },
    el("h2", { text: "Sync" }),
    full.problems.length
      ? [
          el("p", { class: "field-error", text: `${plural(full.problems.length, "claim")} couldn't be sent:` }),
          el("ul", { class: "history" }, full.problems.map((p) => el("li", {}, el("button", { type: "button", class: "link-button", text: p.number, onclick: () => openClaim(p.id) }), ` · ${p.name} · ${formatMoney(p.amountCents)} · ${p.error}`))),
        ]
      : el("p", { text: full.pending ? `${plural(full.pending, "claim")} waiting to sync.` : "Everything approved since sync started is in QuickBooks." }),
    full.notSent ? el("p", { class: "muted", text: `${plural(full.notSent, "approved claim")} from before ${formatCalendarDate(settings.syncFrom)} ${full.notSent === 1 ? "isn't" : "aren't"} sent, so nothing already in your books is doubled. Move the date below to send ${full.notSent === 1 ? "it" : "them"}.` }) : null,
    el("div", {}, el("button", { type: "button", class: "btn btn-secondary btn-sm", text: "Sync now", onclick: () => retryQbo(null) }))
  );

  if (!accounts) return clear(panel, header, status, empty("We couldn't load your QuickBooks accounts", full.accountsError || "Try again in a moment."));

  const suggested = accounts.suggested;
  const accountOptions = accounts.expense.map((a) => [a.id, a.name]);
  const form = el(
    "form",
    { class: "card card-pad stack", novalidate: true },
    el("h2", { text: "Coding" }),
    el("p", { class: "muted", text: "Choose the expense account each category is coded to. Suggestions are marked; check them before you save." }),
    el("div", { class: "form-alert", role: "alert", hidden: true }),
    el(
      "div",
      { class: "card table-wrap" },
      el(
        "table",
        { class: "table" },
        el("thead", {}, el("tr", {}, el("th", { text: "Category" }), el("th", { text: "QuickBooks account" }))),
        el(
          "tbody",
          {},
          CATEGORIES.map((c) => {
            const current = settings.accounts[c.id] ?? "";
            const pick = current || suggested[c.id] || "";
            return el(
              "tr",
              {},
              el("td", {}, el("label", { for: `qbo-${c.id}`, text: c.label }), !current && suggested[c.id] ? el("div", { class: "fine", text: "Suggested" }) : null),
              el("td", {}, el("select", { id: `qbo-${c.id}`, name: `account-${c.id}` }, options(accountOptions, { placeholder: "Choose an account…", selected: pick })))
            );
          })
        )
      )
    ),
    el(
      "div",
      { class: "form-grid" },
      el(
        "div",
        { class: "field span-3" },
        el("label", { for: "qbo-payfrom", text: "Pay reimbursements from" }),
        el("select", { id: "qbo-payfrom", name: "payFrom" }, options(accounts.payFrom.map((a) => [a.id, `${a.name} (${a.type})`]), { placeholder: "Don't record payments in QuickBooks", selected: settings.payFrom ?? "" })),
        el("p", { class: "hint", text: "Marking a claim paid records a bill payment from this account. Leave it off if payroll records the payments." })
      ),
      el(
        "div",
        { class: "field span-3" },
        el("label", { for: "qbo-syncfrom", text: "Send claims approved from" }),
        el("input", { id: "qbo-syncfrom", name: "syncFrom", type: "date", value: settings.syncFrom }),
        el("p", { class: "hint", text: "Claims approved before this date are left out, so nothing you've already entered is doubled." })
      )
    ),
    el("div", {}, el("button", { type: "submit", class: "btn", text: "Save" }))
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const alertBox = $(".form-alert", form);
    setAlert(alertBox, "");
    const chosen = {};
    for (const c of CATEGORIES) {
      const value = form.elements[`account-${c.id}`].value;
      if (value) chosen[c.id] = value;
    }
    const missing = CATEGORIES.filter((c) => !chosen[c.id]);
    if (missing.length) {
      const ok = await confirmDialog({
        title: "Some categories have no account",
        body: `Claims in ${missing.map((c) => c.label).join(", ")} won't sync until you choose one. Save anyway?`,
        confirmLabel: "Save",
        cancelLabel: "Go back",
      });
      if (!ok) return;
    }
    try {
      await adminApi("/api/admin/quickbooks/settings", { method: "PUT", body: { accounts: chosen, payFrom: form.elements.payFrom.value || null, syncFrom: form.elements.syncFrom.value } });
      toast("Saved. Waiting claims are syncing now.");
      await load();
    } catch (error) {
      setAlert(alertBox, error.message);
    }
  });

  clear(panel, header, status, form);
}

/* ------------------------------------------------------------------ team */

function periodSelect(name, selected = "year") {
  return el("select", { name, id: name }, options(BUDGET_PERIODS, { selected }));
}

// The team table being edited. It outlives re-renders (approving a claim
// reloads everything), so typing isn't lost; null means "show what's saved".
let teamDraft = null;
let teamRowKey = 0;

const blankRow = () => ({ key: ++teamRowKey, id: null, name: "", email: "", amount: "", period: "year", states: "", isAdmin: false });

function dollars(cents) {
  return cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100);
}

function savedRow(person) {
  return {
    key: ++teamRowKey,
    id: person.id,
    name: person.name || "",
    email: person.email,
    amount: person.budget ? dollars(person.budget.amountCents) : "",
    period: person.budget?.period ?? "year",
    states: (person.states ?? []).join(", "),
    isAdmin: person.isAdmin === true,
  };
}

function freshDraft() {
  const rows = state.people.map(savedRow);
  const blanks = state.people.length ? 1 : 3;
  for (let i = 0; i < blanks; i += 1) rows.push(blankRow());
  return rows;
}

const isBlank = (row) => !row.id && !row.name.trim() && !row.email.trim() && !row.amount.trim() && !row.states.trim() && !row.isAdmin;
const sameStates = (a, b) => a.toUpperCase().split(/[\s,;]+/).filter(Boolean).sort().join() === b.toUpperCase().split(/[\s,;]+/).filter(Boolean).sort().join();

/** How many rows differ from what's saved. */
function teamChanges() {
  if (!teamDraft) return 0;
  const saved = new Map(state.people.map((p) => [p.id, savedRow(p)]));
  let changes = 0;
  for (const row of teamDraft) {
    if (!row.id) {
      if (!isBlank(row)) changes += 1;
      continue;
    }
    const before = saved.get(row.id);
    if (!before) {
      changes += 1;
      continue;
    }
    const budgetChanged = row.amount.trim() !== before.amount || (row.amount.trim() && row.period !== before.period);
    if (row.name.trim() !== before.name || row.email.trim().toLowerCase() !== before.email || budgetChanged || row.isAdmin !== before.isAdmin || !sameStates(row.states, before.states)) changes += 1;
  }
  return changes;
}

window.addEventListener("beforeunload", (event) => {
  if (teamChanges()) event.preventDefault();
});

/* Pasting from a spreadsheet: tab-separated cells, or a CSV file. */

function splitCsvLine(line) {
  const cells = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      cells.push(cell);
      cell = "";
    } else cell += ch;
  }
  cells.push(cell);
  return cells;
}

const PERIOD_WORDS = { month: "month", monthly: "month", mo: "month", quarter: "quarter", quarterly: "quarter", qtr: "quarter", q: "quarter", year: "year", yearly: "year", annual: "year", annually: "year", yr: "year" };

/** Rows of { name, email, amount, period } from pasted or uploaded text. */
function parseTeamText(text) {
  const rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cells = (line.includes("\t") ? line.split("\t") : splitCsvLine(line)).map((c) => c.trim());
    let email = cells.find((c) => c.includes("@")) ?? "";
    const amountCell = cells.find((c) => c !== email && /^\$?\s*\d[\d,]*(\.\d{1,2})?$/.test(c));
    const periodCell = cells.find((c) => PERIOD_WORDS[c.toLowerCase()]);
    let rest = cells.filter((c) => c && c !== email && c !== amountCell && c !== periodCell);
    // A mistyped email ("jane.td.com") still goes in the Email box, where saving flags it.
    if (!email && rest.length > 1 && !/\s/.test(rest[rest.length - 1])) email = rest.pop();
    const name = rest.join(" ");
    // A header row ("Name, Email, Budget") has no email address in it.
    if (!email && !amountCell) continue;
    rows.push({ name, email, amount: amountCell ? amountCell.replace(/[$,\s]/g, "") : "", period: periodCell ? PERIOD_WORDS[periodCell.toLowerCase()] : null });
  }
  return rows;
}

/**
 * Put pasted rows into the table: someone already listed (same email) gets
 * the new name and budget; anyone else fills the blank rows from `start` on.
 */
function mergeIntoDraft(rows, start = 0) {
  let filled = 0;
  let cursor = start;
  for (const incoming of rows) {
    const email = incoming.email.toLowerCase();
    let row = email ? teamDraft.find((r) => r.email.trim().toLowerCase() === email) : null;
    if (!row) {
      while (cursor < teamDraft.length && !isBlank(teamDraft[cursor])) cursor += 1;
      if (cursor >= teamDraft.length) teamDraft.push(blankRow());
      row = teamDraft[cursor];
      cursor += 1;
    }
    if (incoming.name) row.name = incoming.name;
    if (incoming.email) row.email = incoming.email;
    if (incoming.amount !== "") row.amount = incoming.amount;
    if (incoming.period) row.period = incoming.period;
    filled += 1;
  }
  if (!isBlank(teamDraft[teamDraft.length - 1])) teamDraft.push(blankRow());
  return filled;
}

function renderTeam() {
  const panel = $("#panel-team");
  if (!teamDraft || !teamChanges()) teamDraft = freshDraft();
  const people = new Map(state.people.map((p) => [p.id, p]));
  const notSetUp = state.people.filter((p) => !p.hasPassword);

  const alertBox = el("div", { class: "form-alert", role: "alert", hidden: true });
  const saveButton = el("button", { type: "submit", class: "btn" });
  const discardButton = el("button", {
    type: "button",
    class: "btn btn-secondary",
    text: "Discard changes",
    onclick: () => {
      teamDraft = null;
      renderTeam();
    },
  });
  const inviteBox = el("input", { type: "checkbox", name: "invite", checked: true });
  const refreshSave = () => {
    const n = teamChanges();
    saveButton.textContent = n ? `Save ${plural(n, "change")}` : "Saved";
    saveButton.disabled = !n;
    discardButton.hidden = !n;
  };

  const tbody = el("tbody", {});
  const form = el("form", { class: "team-form", novalidate: true });

  const onPaste = (index) => (event) => {
    const text = event.clipboardData?.getData("text") ?? "";
    if (!/[\t\n]/.test(text.trim())) return; // a single value: paste it as usual
    event.preventDefault();
    const rows = parseTeamText(text);
    if (!rows.length) return toast("Nothing to paste: each row needs an email address.", { tone: "error" });
    const n = mergeIntoDraft(rows, index);
    drawRows();
    refreshSave();
    toast(`Pasted ${plural(n, "row")}. Check them, then save.`);
  };

  function cellInput(row, index, key, attrs) {
    const input = el("input", { name: `rows.${index}.${key === "amount" ? "budget" : key}`, value: row[key], "aria-label": attrs.label, ...attrs.input });
    input.addEventListener("input", () => {
      row[key] = input.value;
      // Typing into the last row opens a fresh one under it.
      if (index === teamDraft.length - 1 && !isBlank(row)) {
        teamDraft.push(blankRow());
        tbody.append(rowFor(teamDraft[teamDraft.length - 1], teamDraft.length - 1));
      }
      refreshSave();
    });
    input.addEventListener("paste", onPaste(index));
    return input;
  }

  function adminBox(row, person) {
    const self = Boolean(person && state.admin?.personId === person.id);
    const box = el("input", {
      type: "checkbox",
      checked: row.isAdmin,
      disabled: self,
      "aria-label": `Admin: ${row.name || row.email || "this person"} can approve and pay claims`,
      title: self ? "You can't remove your own admin access. Ask another admin." : "Can sign in to the admin console",
    });
    box.addEventListener("change", () => {
      row.isAdmin = box.checked;
      if (isLastRow(row) && !isBlank(row)) {
        teamDraft.push(blankRow());
        drawRows();
      }
      refreshSave();
    });
    return box;
  }

  function isLastRow(row) {
    return teamDraft[teamDraft.length - 1] === row;
  }

  function rowFor(row, index) {
    const person = row.id ? people.get(row.id) : null;
    const who = row.name || row.email || "this person";
    const period = el("select", { name: `rows.${index}.budgetPeriod`, "aria-label": `Budget period for ${who}` }, options(BUDGET_PERIODS, { selected: row.period }));
    period.addEventListener("change", () => {
      row.period = period.value;
      refreshSave();
    });
    return el(
      "tr",
      { class: person ? "" : "new-row" },
      el("td", {}, cellInput(row, index, "name", { label: `Name, row ${index + 1}`, input: { type: "text", maxlength: "80", placeholder: person ? "" : "Name", autocomplete: "off" } })),
      el("td", {}, cellInput(row, index, "email", { label: `Email, row ${index + 1}`, input: { type: "email", maxlength: "160", placeholder: person ? "" : "name@tropicaldistillery.com", autocomplete: "off", spellcheck: "false" } })),
      el(
        "td",
        { class: "budget-cell" },
        el("span", { class: "money-prefix", "aria-hidden": "true", text: "$" }),
        cellInput(row, index, "amount", { label: `Budget for ${who}`, input: { type: "text", inputmode: "decimal", placeholder: "None", autocomplete: "off" } })
      ),
      el("td", {}, period),
      el("td", { class: "states-cell" }, cellInput(row, index, "states", { label: `Brand budget states for ${who}`, input: { type: "text", maxlength: "200", placeholder: "Any", autocomplete: "off", spellcheck: "false", title: "State codes, like FL, GA. Empty: any state with a brand budget." } })),
      el("td", { class: "small" }, person ? budgetCell(person.budgetStatus) : el("span", { class: "muted", text: "New" })),
      el(
        "td",
        { class: "small" },
        person ? (person.hasPassword ? "Password set" : person.invitedAt ? `Invited ${formatDate(person.invitedAt)}` : "Not invited yet") : el("span", { class: "muted", text: "Added when you save" })
      ),
      el("td", { class: "admin-cell" }, adminBox(row, person)),
      el(
        "td",
        { class: "num row-actions" },
        person
          ? [
              el("button", { type: "button", class: "btn btn-secondary btn-sm", text: person.hasPassword ? "Reset password" : person.invitedAt ? "Resend invite" : "Invite", onclick: () => invite([person.id]) }),
              " ",
              el("button", { type: "button", class: "btn btn-secondary btn-sm", text: "More", "aria-label": `More for ${who}: code, remove`, onclick: () => editPerson(person) }),
            ]
          : el("button", {
              type: "button",
              class: "link-button",
              text: "Remove row",
              onclick: () => {
                teamDraft.splice(teamDraft.indexOf(row), 1);
                if (!teamDraft.length || !isBlank(teamDraft[teamDraft.length - 1])) teamDraft.push(blankRow());
                drawRows();
                refreshSave();
              },
            })
      )
    );
  }

  function drawRows() {
    clear(tbody, teamDraft.map((row, i) => rowFor(row, i)));
  }

  const fileInput = el("input", {
    type: "file",
    accept: ".csv,.txt,.tsv,text/csv,text/plain",
    hidden: true,
    onchange: async (event) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file) return;
      if (file.size > 200_000) return toast("That file is too large. Keep just the name, email and budget columns.", { tone: "error" });
      const rows = parseTeamText(await file.text());
      if (!rows.length) return toast("No rows with an email address in that file.", { tone: "error" });
      const n = mergeIntoDraft(rows, teamDraft.findIndex(isBlank));
      drawRows();
      refreshSave();
      toast(`Filled in ${plural(n, "row")} from ${file.name}. Check them, then save.`);
    },
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    setAlert(alertBox, "");
    const rows = teamDraft.map((r) => ({ id: r.id, name: r.name, email: r.email, isAdmin: r.isAdmin, states: r.states, budget: { amount: r.amount, period: r.period } }));
    saveButton.disabled = true;
    try {
      const result = await adminApi("/api/admin/team", { method: "PUT", body: { rows, invite: inviteBox.checked } });
      const notes = [];
      if (result.added.length) notes.push(`Added ${plural(result.added.length, "person", "people")}.`);
      if (result.updated.length) notes.push(`Updated ${plural(result.updated.length, "person", "people")}.`);
      toast(notes.join(" ") || "Saved.");
      teamDraft = null;
      await load();
      if (result.invites.length) showInvites(result.invites, result.emailed);
    } catch (error) {
      setAlert(alertBox, error.message);
      showFieldErrors(form, error.fieldErrors);
      refreshSave();
    }
  });

  drawRows();
  refreshSave();

  clear(
    form,
    alertBox,
    el(
      "div",
      { class: "card table-wrap team-table" },
      el(
        "table",
        { class: "table" },
        el(
          "thead",
          {},
          el(
            "tr",
            {},
            el("th", { text: "Name" }),
            el("th", { text: "Email" }),
            el("th", { text: "T&E budget" }),
            el("th", { text: "Per" }),
            el("th", { text: "States", title: "Which state brand budgets they can charge. Empty: any state with a budget." }),
            el("th", { text: "T&E used" }),
            el("th", { text: "Sign-in" }),
            el("th", { text: "Admin", title: "Admins sign in to this console with their own email and password" }),
            el("th", {}, el("span", { class: "sr-only", text: "Actions" }))
          )
        ),
        tbody
      )
    ),
    el(
      "div",
      { class: "team-actions" },
      el("button", {
        type: "button",
        class: "btn btn-secondary btn-sm",
        text: "+ Add row",
        onclick: () => {
          teamDraft.push(blankRow());
          drawRows();
          $(`[name="rows.${teamDraft.length - 1}.name"]`, form)?.focus();
        },
      }),
      el("label", { class: "check" }, inviteBox, state.emailOn ? " Email new people an invite to create a password" : " Make invite links for new people"),
      el("span", { class: "spacer" }),
      discardButton,
      saveButton
    )
  );

  clear(
    panel,
    el(
      "div",
      { class: "toolbar" },
      el("div", {}, el("h2", { text: `Team & budgets (${state.people.length})` }), el("p", { class: "muted small", text: "Type straight into the table, or paste rows from a spreadsheet (name, email, budget, period). Each person's T&E budget is their own. States are the brand budgets they can charge pull-through to, like FL, GA; leave it empty for any state." })),
      el(
        "div",
        { class: "toolbar-actions" },
        el("button", { type: "button", class: "btn btn-secondary btn-sm", text: "Import CSV", onclick: () => fileInput.click() }),
        fileInput,
        notSetUp.length ? el("button", { type: "button", class: "btn btn-secondary btn-sm", text: `Invite everyone without a password (${notSetUp.length})`, onclick: () => invite(null) }) : null
      )
    ),
    form,
    brandPanel()
  );
}

/* ------------------------------------------------------ state brand budgets */

// Brand budgets are $2 a case (or the rate given) times each state's case
// sales the month before. An admin loads last month's cases each month.
let brandDraft = null; // { month, rate, rows: [{ key, state, cases }] }
let brandRowKey = 0;
const blankBrandRow = () => ({ key: ++brandRowKey, state: "", cases: "" });

function lastMonth() {
  return previousMonth(monthOf(state.today));
}

function savedBrand(month) {
  const saved = state.brandSales[month];
  const months = Object.keys(state.brandSales).sort();
  const lastRate = months.length ? state.brandSales[months.at(-1)].rateCents : BRAND_RATE_CENTS;
  const rows = Object.entries(saved?.cases ?? {})
    .sort((a, b) => stateName(a[0]).localeCompare(stateName(b[0])))
    .map(([code, cases]) => ({ key: ++brandRowKey, state: code, cases: String(cases) }));
  return { month, rate: ((saved?.rateCents ?? lastRate) / 100).toFixed(2), rows };
}

const brandKey = (d) => `${d.month}|${d.rate}|${d.rows.filter((r) => r.state || r.cases.trim()).map((r) => `${r.state}:${r.cases.replace(/[,\s]/g, "")}`).sort().join(",")}`;
const brandChanged = () => Boolean(brandDraft) && brandKey(brandDraft) !== brandKey(savedBrand(brandDraft.month));

window.addEventListener("beforeunload", (event) => {
  if (brandChanged()) event.preventDefault();
});

/** "FL\t1,200" or "Florida, 1200" lines from a spreadsheet → [{ state, cases }]. */
function parseSalesText(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const cells = line.split(/\t|,(?=\s*[A-Za-z])|,\s+(?=\d)|;/).map((c) => c.trim()).filter(Boolean);
    if (cells.length < 2) continue;
    const name = cells.find((c) => /[A-Za-z]/.test(c));
    const number = cells.find((c) => /^\d[\d,]*$/.test(c));
    const hit = name && US_STATES.find((st) => st.id === name.toUpperCase() || st.label.toLowerCase() === name.toLowerCase());
    if (hit && number) out.push({ state: hit.id, cases: number.replace(/,/g, "") });
  }
  return out;
}

function brandPanel() {
  if (!brandDraft || !brandChanged()) brandDraft = savedBrand(brandDraft?.month ?? lastMonth());
  if (!brandDraft.rows.length || brandDraft.rows.at(-1).state || brandDraft.rows.at(-1).cases) brandDraft.rows.push(blankBrandRow());
  const d = brandDraft;
  const budgetMonth = nextMonth(d.month);
  const isCurrent = budgetMonth === monthOf(state.today);
  const status = new Map(state.brand.map((b) => [b.state, b]));
  const rateCents = () => parseMoney(d.rate) ?? 0;
  const casesOf = (row) => (/^\d[\d,]*$/.test(row.cases.trim()) ? Number(row.cases.replace(/,/g, "")) : null);

  const alertBox = el("div", { class: "form-alert", role: "alert", hidden: true });
  const saveButton = el("button", { type: "submit", class: "btn" });
  const discardButton = el("button", { type: "button", class: "btn btn-secondary", text: "Discard changes", onclick: () => { brandDraft = savedBrand(d.month); redraw(); } });
  const totalLine = el("p", { class: "muted small brand-total" });
  const tbody = el("tbody", {});
  const form = el("form", { class: "team-form brand-form", novalidate: true });
  const refresh = () => {
    const changed = brandChanged();
    saveButton.textContent = changed ? `Save ${monthLabel(d.month)} sales` : "Saved";
    saveButton.disabled = !changed;
    discardButton.hidden = !changed;
    const filled = d.rows.filter((r) => r.state && casesOf(r) !== null);
    const cases = filled.reduce((n, r) => n + casesOf(r), 0);
    totalLine.textContent = filled.length
      ? `${cases.toLocaleString("en-US")} cases in ${plural(filled.length, "state")} → ${formatMoney(cases * rateCents())} of brand budget for ${monthLabel(budgetMonth)}.`
      : `No sales loaded for ${monthLabel(d.month)}, so there are no brand budgets for ${monthLabel(budgetMonth)} yet.`;
  };
  const budgetText = (row) => {
    const n = casesOf(row);
    return n === null ? "" : formatMoney(n * rateCents());
  };

  function rowFor(row, i) {
    const budgetCellText = el("strong", { class: "money", text: budgetText(row) });
    const pick = el("select", { name: `brand.${i}.state`, "aria-label": `State, row ${i + 1}` }, options(US_STATES, { placeholder: "Choose a state…", selected: row.state }));
    pick.addEventListener("change", () => { row.state = pick.value; grow(row); refresh(); });
    const cases = el("input", { name: `brand.${i}.cases`, type: "text", inputmode: "numeric", placeholder: "Cases", autocomplete: "off", value: row.cases, "aria-label": `Cases sold in ${monthLabel(d.month)}, row ${i + 1}` });
    cases.addEventListener("input", () => { row.cases = cases.value; budgetCellText.textContent = budgetText(row); refresh(); });
    cases.addEventListener("change", () => grow(row));
    cases.addEventListener("paste", (event) => {
      const rows = parseSalesText(event.clipboardData?.getData("text") ?? "");
      if (!rows.length) return;
      event.preventDefault();
      for (const r of rows) {
        const existing = d.rows.find((x) => x.state === r.state) ?? d.rows.find((x) => !x.state && !x.cases.trim());
        if (existing) Object.assign(existing, r);
        else d.rows.push({ key: ++brandRowKey, ...r });
      }
      draw();
      refresh();
      toast(`Pasted ${plural(rows.length, "state")}. Check them, then save.`);
    });
    const b = isCurrent && row.state ? status.get(row.state) : null;
    return el(
      "tr",
      {},
      el("td", {}, pick),
      el("td", { class: "num" }, cases),
      el("td", { class: "num" }, budgetCellText),
      el("td", { class: "small" }, b && b.loaded ? budgetCell(b) : b ? el("span", { class: "muted", text: `${formatMoney(b.usedCents)} used` }) : null),
      el(
        "td",
        { class: "num row-actions" },
        row.state || row.cases.trim()
          ? el("button", { type: "button", class: "link-button", text: "Remove", "aria-label": `Remove ${row.state ? stateName(row.state) : "this row"}`, onclick: () => { d.rows.splice(d.rows.indexOf(row), 1); redraw(); } })
          : null
      )
    );
  }
  function grow(row) {
    if (d.rows.at(-1) === row && (row.state || row.cases.trim())) {
      d.rows.push(blankBrandRow());
      draw();
    }
  }
  function draw() {
    clear(tbody, d.rows.map((row, i) => rowFor(row, i)));
  }

  const monthInput = el("input", { type: "month", name: "month", value: d.month, max: lastMonth(), "aria-label": "Month the cases were sold" });
  monthInput.addEventListener("change", () => {
    if (!/^\d{4}-\d{2}$/.test(monthInput.value)) return;
    if (brandChanged() && !confirm("Switch months? Your changes to this month aren't saved.")) {
      monthInput.value = d.month;
      return;
    }
    brandDraft = savedBrand(monthInput.value);
    redraw();
  });
  const rateInput = el("input", { type: "text", name: "rate", inputmode: "decimal", value: d.rate, "aria-label": "Brand budget a case", class: "rate-input" });
  rateInput.addEventListener("input", () => {
    d.rate = rateInput.value;
    for (const [i, row] of d.rows.entries()) {
      const cell = tbody.rows[i]?.cells[2]?.firstChild;
      if (cell) cell.textContent = budgetText(row);
    }
    refresh();
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    setAlert(alertBox, "");
    clearFieldErrors(form);
    saveButton.disabled = true;
    try {
      const result = await adminApi("/api/admin/brand-sales", { method: "PUT", body: { month: d.month, rate: d.rate, rows: d.rows.map(({ state: code, cases }) => ({ state: code, cases })) } });
      state.brand = result.brand;
      state.brandSales = result.brandSales;
      brandDraft = savedBrand(d.month);
      toast(`${monthLabel(d.month)} sales saved. ${monthLabel(budgetMonth)} brand budgets are set.`);
      redraw();
    } catch (error) {
      setAlert(alertBox, error.message);
      showFieldErrors(form, error.fieldErrors);
      refresh();
    }
  });

  const section = el("section", { class: "brand-panel", "aria-labelledby": "brand-title" });
  function redraw() {
    section.replaceWith(brandPanel());
  }
  draw();
  refresh();
  clear(
    form,
    alertBox,
    el(
      "div",
      { class: "brand-controls" },
      el("label", {}, el("span", { class: "label", text: "Cases sold in" }), monthInput),
      el("label", {}, el("span", { class: "label", text: "Budget a case" }), el("span", { class: "budget-cell rate-cell" }, el("span", { class: "money-prefix", "aria-hidden": "true", text: "$" }), rateInput))
    ),
    el(
      "div",
      { class: "card table-wrap team-table brand-table" },
      el(
        "table",
        { class: "table" },
        el(
          "thead",
          {},
          el(
            "tr",
            {},
            el("th", { text: "State" }),
            el("th", { class: "num", text: `Cases sold in ${monthLabel(d.month)}` }),
            el("th", { class: "num", text: `Brand budget for ${monthLabel(budgetMonth)}` }),
            el("th", { text: isCurrent ? "Used so far" : "" }),
            el("th", {}, el("span", { class: "sr-only", text: "Actions" }))
          )
        ),
        tbody
      )
    ),
    totalLine,
    el("div", { class: "team-actions" }, el("span", { class: "spacer" }), discardButton, saveButton)
  );
  return clear(
    section,
    el(
      "div",
      { class: "toolbar" },
      el(
        "div",
        {},
        el("h2", { id: "brand-title", text: "State brand budgets" }),
        el("p", { class: "muted small", text: `Each month, load last month's cases sold by state. That month's budget is ${formatMoney(rateCents() || BRAND_RATE_CENTS)} a case, for brand pull-through (our brand poured in an account), not the rep's T&E. Unused budget doesn't carry over. Paste "state, cases" rows from a spreadsheet into a Cases box.` })
      )
    ),
    form
  );
}

async function invite(ids) {
  try {
    const result = await adminApi("/api/admin/team/invite", { method: "POST", body: ids ? { ids } : { notSetUp: true } });
    await load();
    showInvites(result.invites, result.emailed);
  } catch (error) {
    toast(error.message, { tone: "error" });
  }
}

/** The invite links just made, to copy, with whether they were emailed. */
function showInvites(invites, emailed) {
  const dialog = el(
    "dialog",
    { class: "confirm", "aria-labelledby": "invites-title" },
    el("h2", { id: "invites-title", text: emailed ? `Emailed ${plural(invites.length, "invite")}` : `${plural(invites.length, "invite link")}` }),
    el("p", { class: "muted", text: emailed ? "Each person got a link to create their password; it works once, for 14 days. The links are here too, if anyone can't find the email." : "Email isn't set up, so send each person their link yourself. It works once, for 14 days." }),
    el(
      "div",
      { class: "stack" },
      invites.map((i) =>
        el(
          "div",
          {},
          el("strong", { text: i.name || i.email }),
          el("div", { class: "fine", text: i.email }),
          el("div", { class: "code-box", text: i.link }),
          el("button", { type: "button", class: "link-button", text: "Copy link", onclick: () => navigator.clipboard?.writeText(i.link).then(() => toast("Link copied.")) })
        )
      )
    ),
    el("div", { class: "dialog-actions" }, el("button", { type: "button", class: "btn", text: "Done", onclick: () => dialog.close() }))
  );
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

function editPerson(person) {
  const amount = el("input", { id: "edit-budget", name: "budget", type: "text", inputmode: "decimal", placeholder: "No budget" });
  amount.value = person.budget ? (person.budget.amountCents / 100).toFixed(2) : "";
  const alertBox = el("div", { class: "form-alert", role: "alert", hidden: true });
  const codeBox = el("div", {});
  const form = el(
    "form",
    { novalidate: true },
    el("h2", { id: "edit-title", text: `Edit ${person.name || person.email}` }),
    alertBox,
    el("div", { class: "field" }, el("label", { for: "edit-name", text: "Name" }), el("input", { id: "edit-name", name: "name", value: person.name, maxlength: "80" })),
    el("div", { class: "field" }, el("label", { for: "edit-email", text: "Email" }), el("input", { id: "edit-email", name: "email", type: "email", value: person.email, maxlength: "160" })),
    el(
      "div",
      { class: "form-grid" },
      el("div", { class: "field span-3" }, el("label", { for: "edit-budget", text: "Budget" }), amount, el("p", { class: "hint", text: "Leave empty for no budget." })),
      el("div", { class: "field span-3" }, el("label", { for: "edit-period", text: "Per" }), periodSelect("edit-period", person.budget?.period ?? "year"))
    ),
    el(
      "div",
      { class: "field" },
      el("span", { class: "label", text: "Personal code" }),
      el("p", { class: "fine", text: person.hasPassword ? "They've set their own password. A new code signs them out and replaces it." : "A code they can sign in with instead of waiting for an invite email." }),
      codeBox,
      el(
        "div",
        {},
        person.hasCode
          ? el("button", {
              type: "button",
              class: "btn btn-secondary btn-sm",
              text: "Show code",
              onclick: async () => {
                const { code } = await adminApi(`/api/admin/team/${person.id}/code`);
                clear(codeBox, el("div", { class: "code-box", text: code || "None" }));
              },
            })
          : null,
        " ",
        el("button", {
          type: "button",
          class: "btn btn-secondary btn-sm",
          text: "New code",
          onclick: async () => {
            const ok = await confirmDialog({ title: "Give them a new code?", body: "Their current password or code stops working and they're signed out everywhere.", confirmLabel: "New code" });
            if (!ok) return;
            const { person: updated } = await adminApi(`/api/admin/team/${person.id}`, { method: "PUT", body: { resetCode: true } });
            clear(codeBox, el("div", { class: "code-box", text: updated.code }));
            await load();
          },
        })
      )
    ),
    el(
      "div",
      { class: "dialog-actions" },
      el("button", {
        type: "button",
        class: "btn btn-danger",
        text: "Remove",
        onclick: async () => {
          const ok = await confirmDialog({ title: `Remove ${person.name || person.email}?`, body: "They can't sign in any more. Their claims stay, with their name on them.", confirmLabel: "Remove", danger: true });
          if (!ok) return;
          await adminApi(`/api/admin/team/${person.id}`, { method: "DELETE" });
          dialog.close();
          toast(`Removed ${person.name || person.email}.`);
          await load();
        },
      }),
      el("button", { type: "button", class: "btn btn-secondary", text: "Cancel", onclick: () => dialog.close() }),
      el("button", { type: "submit", class: "btn", text: "Save" })
    )
  );
  const dialog = el("dialog", { class: "confirm", "aria-labelledby": "edit-title" }, form);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    clearFieldErrors(form);
    setAlert(alertBox, "");
    const value = amount.value.trim();
    try {
      await adminApi(`/api/admin/team/${person.id}`, {
        method: "PUT",
        body: {
          name: form.elements.name.value,
          email: form.elements.email.value,
          budget: value && Number(value.replace(/[$,]/g, "")) !== 0 ? { amount: value, period: form.elements["edit-period"].value } : null,
        },
      });
      dialog.close();
      toast("Saved.");
      await load();
    } catch (error) {
      setAlert(alertBox, error.message);
      showFieldErrors(form, error.fieldErrors);
    }
  });
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

/* ------------------------------------------------------------------ init */

start().catch((error) => {
  if (error.status === 404) {
    $("#admin-signin").hidden = false;
    setAlert($("#admin-signin .form-alert"), error.message);
    $("#admin-signin-form button[type=submit]").disabled = true;
  } else if (error.status !== 401) {
    showSignIn();
    toast(error.message, { tone: "error" });
  }
});
