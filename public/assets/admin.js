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
import { BUDGET_PERIODS, CATEGORIES, STATUSES, TRANSITIONS, formatMoney, labelFor, periodNoun, periodRange } from "./shared.js";

const state = {
  admin: null,
  emailOn: false,
  today: "",
  claims: [],
  people: [],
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

function showSignIn() {
  $("#admin-app").hidden = true;
  $("#admin-chip").hidden = true;
  $("#admin-signin").hidden = false;
  try {
    $("#admin-name").value = localStorage.getItem("tdexp:admin-name") || "";
  } catch {
    // ignore
  }
  ($("#admin-name").value ? $("#admin-password") : $("#admin-name")).focus();
}

$("#admin-signin-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  clearFieldErrors(form);
  setAlert($(".form-alert", form), "");
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    const name = $("#admin-name").value.trim();
    await api("/api/admin/session", { method: "POST", body: { name, password: $("#admin-password").value } });
    try {
      localStorage.setItem("tdexp:admin-name", name);
    } catch {
      // ignore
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
  state.today = claims.today;
  state.people = team.people;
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
            el("td", { text: formatCalendarDate(c.date) }),
            el("td", {}, el("div", { text: c.merchant }), el("div", { class: "fine", text: c.description.length > 90 ? `${c.description.slice(0, 90)}…` : c.description }), flagList(c)),
            el("td", { class: "small", text: labelFor(CATEGORIES, c.category) }),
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
  if (!waiting.length) return clear(panel, empty("Nothing to approve", "New claims show up here as people submit them."));
  clear(
    panel,
    el("p", { class: "muted", text: "Oldest first. Click a claim to see the receipt and its history." }),
    bulkBar("review", [
      ["Approve", (ids) => decide(ids, "approved")],
      ["Decline", (ids) => decide(ids, "declined"), "btn-danger solid"],
    ]),
    claimTable(waiting, { selectable: "review" })
  );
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
    el("p", { class: "muted", text: `${formatMoney(report.totalCents)} spent, ${rangeText}: ${formatMoney(report.byStatus.paid)} paid, ${formatMoney(report.byStatus.approved)} approved to pay, ${formatMoney(report.byStatus.submitted)} waiting. Declined claims aren't counted. Budgets show the current period.` }),
    el(
      "div",
      { class: "card table-wrap" },
      el(
        "table",
        { class: "table" },
        el(
          "thead",
          {},
          el("tr", {}, el("th", { text: "Employee" }), el("th", { class: "num", text: "Claims" }), el("th", { class: "num", text: "Waiting" }), el("th", { class: "num", text: "Approved" }), el("th", { class: "num", text: "Paid" }), el("th", { class: "num", text: "Total" }), el("th", { text: "Budget now" }))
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
        ["Category", labelFor(CATEGORIES, claim.category)],
        ["Amount", formatMoney(claim.amountCents)],
        ["What for", claim.description],
        ["Submitted", formatDateTime(claim.createdAt)],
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

function periodSelect(name, selected = "month") {
  return el("select", { name, id: name }, options(BUDGET_PERIODS, { selected }));
}

function renderTeam() {
  const panel = $("#panel-team");
  const notSetUp = state.people.filter((p) => !p.hasPassword);

  // Add people
  const addForm = el(
    "form",
    { class: "card card-pad stack", novalidate: true },
    el("h2", { text: "Add people" }),
    el("p", { class: "muted", text: "One per line: an email, or a name and email (Jane Smith, jane@tropicaldistillery.com). Paste straight from a spreadsheet." }),
    el("div", { class: "form-alert", role: "alert", hidden: true }),
    el("div", { class: "field" }, el("label", { for: "entries", text: "People" }), el("textarea", { id: "entries", name: "entries", rows: "4" })),
    el(
      "div",
      { class: "form-grid" },
      el("div", { class: "field span-3" }, el("label", { for: "add-budget", text: "Budget for each (optional)" }), el("input", { id: "add-budget", name: "budget", type: "text", inputmode: "decimal", placeholder: "e.g. 500" })),
      el("div", { class: "field span-3" }, el("label", { for: "add-period", text: "Per" }), periodSelect("add-period"))
    ),
    el("label", { class: "check" }, el("input", { type: "checkbox", name: "invite", checked: true }), state.emailOn ? " Email each of them an invite to create a password" : " Make invite links for them to create a password"),
    el("div", {}, el("button", { type: "submit", class: "btn", text: "Add" }))
  );
  addForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const alertBox = $(".form-alert", addForm);
    setAlert(alertBox, "");
    const amount = addForm.elements.budget.value.trim();
    try {
      const result = await adminApi("/api/admin/team", {
        method: "POST",
        body: { entries: addForm.elements.entries.value, budget: amount ? { amount, period: addForm.elements["add-period"].value } : null, invite: addForm.elements.invite.checked },
      });
      const notes = [];
      if (result.added.length) notes.push(`Added ${plural(result.added.length, "person", "people")}.`);
      if (result.already.length) notes.push(`Already on the list: ${result.already.join(", ")}.`);
      if (result.invalid.length) notes.push(`Not added (no valid email): ${result.invalid.join("; ")}.`);
      toast(notes.join(" ") || "Nobody new to add.", { timeout: 8000 });
      await load();
      if (result.invites.length) showInvites(result.invites, result.emailed);
    } catch (error) {
      setAlert(alertBox, error.message);
      showFieldErrors(addForm, error.fieldErrors);
    }
  });

  // Load budgets
  const budgetForm = el(
    "form",
    { class: "card card-pad stack", novalidate: true },
    el("h2", { text: "Load budgets" }),
    el("p", {
      class: "muted",
      text: "Paste rows from a spreadsheet, or choose a CSV file: an email and an amount on each line, and optionally a name and a period (monthly, quarterly or yearly). A header row is skipped. An amount of 0 takes a budget away.",
    }),
    el("pre", { class: "fine code-box", text: "Jane Smith, jane@tropicaldistillery.com, 500, monthly\nluis@tropicaldistillery.com, 1500, quarterly" }),
    el("div", { class: "form-alert", role: "alert", hidden: true }),
    el("div", { class: "field" }, el("label", { for: "budget-text", text: "Budgets" }), el("textarea", { id: "budget-text", name: "text", rows: "5" })),
    el(
      "div",
      { class: "form-grid" },
      el(
        "div",
        { class: "field span-3" },
        el("label", { for: "budget-file", text: "Or a CSV file" }),
        el("input", {
          id: "budget-file",
          type: "file",
          accept: ".csv,.txt,.tsv,text/csv,text/plain",
          onchange: async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            if (file.size > 200_000) return toast("That file is too large. Save just the email and amount columns.", { tone: "error" });
            budgetForm.elements.text.value = await file.text();
          },
        }),
        el("p", { class: "hint", text: "From Excel or Google Sheets: File → Save as / Download → CSV." })
      ),
      el("div", { class: "field span-3" }, el("label", { for: "budget-period", text: "Period when a line doesn't say" }), periodSelect("budget-period"))
    ),
    el("label", { class: "check" }, el("input", { type: "checkbox", name: "addMissing" }), " Add anyone who isn't on the team list yet"),
    el("label", { class: "check" }, el("input", { type: "checkbox", name: "invite" }), state.emailOn ? " …and email them an invite" : " …and make invite links for them"),
    el("div", {}, el("button", { type: "submit", class: "btn", text: "Load budgets" })),
    el("div", { class: "import-result", id: "import-result", "aria-live": "polite" })
  );
  budgetForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const alertBox = $(".form-alert", budgetForm);
    setAlert(alertBox, "");
    try {
      const result = await adminApi("/api/admin/budgets", {
        method: "POST",
        body: {
          text: budgetForm.elements.text.value,
          period: budgetForm.elements["budget-period"].value,
          addMissing: budgetForm.elements.addMissing.checked,
          invite: budgetForm.elements.invite.checked,
        },
      });
      await load();
      const box = $("#import-result");
      const line = (b) => `${b.name || b.email}: ${b.budget ? `${formatMoney(b.budget.amountCents)} ${labelFor(BUDGET_PERIODS, b.budget.period).toLowerCase()}` : "no budget"}`;
      clear(
        box,
        el("strong", { text: `Set ${plural(result.updated.length + result.added.length, "budget")}.` }),
        result.updated.length || result.added.length ? el("ul", {}, [...result.updated, ...result.added].map((b) => el("li", { text: line(b) }))) : null,
        result.added.length ? el("p", { text: `Added to the team: ${result.added.map((b) => b.email).join(", ")}.` }) : null,
        result.unknown.length ? el("p", { class: "field-error", text: `Not on the team list, so skipped: ${result.unknown.join(", ")}. Tick "Add anyone…" to add them.` }) : null,
        result.invalid.length ? el("p", { class: "field-error", text: `Couldn't read: ${result.invalid.map((r) => `"${r.line}" (${r.problem})`).join("; ")}.` }) : null
      );
      if (result.invites.length) showInvites(result.invites, result.emailed);
    } catch (error) {
      setAlert(alertBox, error.message);
    }
  });

  const table = state.people.length
    ? el(
        "div",
        { class: "card table-wrap" },
        el(
          "table",
          { class: "table" },
          el("thead", {}, el("tr", {}, el("th", { text: "Person" }), el("th", { text: "Sign-in" }), el("th", { text: "Budget" }), el("th", { text: "Last signed in" }), el("th", {}))),
          el(
            "tbody",
            {},
            state.people.map((p) =>
              el(
                "tr",
                {},
                el("td", {}, el("strong", { text: p.name || "(no name)" }), el("div", { class: "fine", text: p.email })),
                el(
                  "td",
                  { class: "small" },
                  p.hasPassword ? "Password set" : p.invitedAt ? `Invited ${formatDate(p.invitedAt)}` : "Not invited yet"
                ),
                el("td", {}, budgetCell(p.budgetStatus)),
                el("td", { class: "small", text: p.lastSignInAt ? formatDate(p.lastSignInAt) : "Never" }),
                el(
                  "td",
                  { class: "num" },
                  el("button", { type: "button", class: "btn btn-secondary btn-sm", text: "Edit", onclick: () => editPerson(p) }),
                  " ",
                  el("button", { type: "button", class: "btn btn-secondary btn-sm", text: p.hasPassword ? "Reset password" : p.invitedAt ? "Resend invite" : "Invite", onclick: () => invite([p.id]) })
                )
              )
            )
          )
        )
      )
    : empty("Nobody on the team list yet", "Add people above, then they can sign in.");

  clear(
    panel,
    el("div", { class: "form-grid" }, el("div", { class: "span-3" }, addForm), el("div", { class: "span-3" }, budgetForm)),
    el(
      "div",
      { class: "toolbar" },
      el("h2", { text: `Team (${state.people.length})` }),
      notSetUp.length ? el("button", { type: "button", class: "btn btn-secondary btn-sm", text: `Invite everyone without a password (${notSetUp.length})`, onclick: () => invite(null) }) : null
    ),
    table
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
      el("div", { class: "field span-3" }, el("label", { for: "edit-period", text: "Per" }), periodSelect("edit-period", person.budget?.period ?? "month"))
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
