// An employee's expense reports: one per month, due on the 5th of the next
// month. Lines are added all month as drafts, then the whole report is sent
// once. Receipt photos are shrunk in the browser before upload.

import {
  $,
  $$,
  ApiError,
  clear,
  clearFieldErrors,
  confirmDialog,
  createDrawer,
  el,
  formatCalendarDate,
  formatDate,
  options,
  setAlert,
  showFieldErrors,
  statusBadge,
  teamApi,
  toast,
  wireHeader,
} from "./core.js";
import {
  APPROVERS,
  BUDGET_STATUSES,
  CATEGORIES,
  HIGH_COST_MARKETS,
  OBJECTIVES,
  POLICY,
  formatMoney,
  hotelLimitCents,
  labelFor,
  monthLabel,
  monthOf,
  parseMoney,
  periodNoun,
  periodRange,
  isBrandClaim,
  policyFlags,
  stateName,
} from "./shared.js";

const drawer = createDrawer($("#claim-drawer"));
const form = $("#claim-form");
const alertBox = $(".form-alert", form);
const submitButton = $("#claim-submit");

let me = null; // { user, today, budget, brand, reports, claims }
let editing = null; // the line being changed, or null for a new one
// The receipt on the form: { id, type, url } once uploaded, or null.
let receipt = null;
let receiptChanged = false;
let uploading = null;
// Fields the person has typed in or chosen, which a receipt scan leaves alone.
const touched = new Set();

/* ---------------------------------------------------------------- loading */

async function load() {
  me = await teamApi("/api/me");
  render();
}

/** The first day expenses can be dated, e.g. "2027-01-01", or "" for any day. */
const startDate = () => (me?.reportsStart ? `${me.reportsStart}-01` : "");

/** Reports haven't started yet: nothing can be added until the first month begins. */
const beforeStart = () => Boolean(startDate()) && me.today < startDate();

function render() {
  for (const button of [$("#new-claim"), $("#new-claim-fab")]) button.hidden = beforeStart();
  renderSummary();
  renderReports();
}

function sum(list) {
  return list.reduce((n, c) => n + c.amountCents, 0);
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function meter(budget) {
  const pct = (cents) => `${Math.min(100, Math.max(0, (cents / budget.amountCents) * 100))}%`;
  const settled = el("span");
  settled.style.width = pct(budget.usedCents - budget.pendingCents);
  const pending = el("span", { class: "pending" });
  pending.style.left = settled.style.width;
  pending.style.width = pct(budget.pendingCents);
  return el("div", { class: `meter${budget.over ? " over" : ""}`, role: "img", "aria-label": `${formatMoney(budget.usedCents)} of ${formatMoney(budget.amountCents)} used` }, settled, pending);
}

function renderSummary() {
  const { budget, claims, today, reports } = me;
  const year = today.slice(0, 4);
  const kpi = (label, value, sub) =>
    el("div", { class: "card kpi" }, el("div", { class: "kpi-label", text: label }), el("div", { class: "kpi-value money", text: value }), sub ? el("div", { class: "kpi-sub", text: sub }) : null);

  const budgetCard = budget
    ? el(
        "div",
        { class: "card budget-card" },
        el("div", { class: "kpi-label", text: `T&E budget left ${periodNoun(budget.period)}` }),
        el("div", { class: `budget-left${budget.over ? " over" : ""}`, text: budget.over ? `${formatMoney(-budget.leftCents)} over` : formatMoney(budget.leftCents) }),
        meter(budget),
        el(
          "div",
          { class: "meter-legend" },
          el("span", { text: `${formatMoney(budget.usedCents)} of ${formatMoney(budget.amountCents)} used` }),
          budget.pendingCents ? el("span", { text: `${formatMoney(budget.pendingCents)} not approved yet` }) : null
        )
      )
    : el("div", { class: "card kpi" }, el("div", { class: "kpi-label", text: "T&E budget" }), el("div", { class: "kpi-value money", text: "—" }), el("div", { class: "kpi-sub", text: "No budget set for you." }));

  const toSend = reports.filter((r) => r.draftCount && r.state !== "locked");
  const next = toSend.at(-1); // the oldest report still to send
  const waiting = claims.filter((c) => c.status === "submitted");
  const paidThisYear = claims.filter((c) => c.status === "paid" && (c.payment?.at ?? "").startsWith(year));
  clear(
    $("#summary"),
    budgetCard,
    kpi(
      "Not sent yet",
      formatMoney(toSend.reduce((n, r) => n + r.draftCents, 0)),
      next ? `${next.label} report ${next.state === "late" ? "was due" : "due"} ${formatCalendarDate(next.due)}` : "Nothing waiting to send"
    ),
    kpi("Waiting for approval", formatMoney(sum(waiting)), plural(waiting.length, "expense")),
    kpi(`Paid back in ${year}`, formatMoney(sum(paidThisYear)), plural(paidThisYear.length, "expense"))
  );

  // The state brand budgets this person can charge pull-through to.
  const brand = me.brand ?? [];
  $("#brand-summary").hidden = !brand.length;
  clear(
    $("#brand-cards"),
    brand.map((b) =>
      b.loaded
        ? el(
            "div",
            { class: "card budget-card" },
            el("div", { class: "kpi-label", text: `${b.name} brand budget left in ${monthLabel(b.month).split(" ")[0]}` }),
            el("div", { class: `budget-left${b.over ? " over" : ""}`, text: b.over ? `${formatMoney(-b.leftCents)} over` : formatMoney(b.leftCents) }),
            meter(b),
            el("div", { class: "meter-legend" }, el("span", { text: `${formatMoney(b.usedCents)} of ${formatMoney(b.amountCents)} used by the team` }))
          )
        : el(
            "div",
            { class: "card kpi" },
            el("div", { class: "kpi-label", text: `${b.name} brand budget` }),
            el("div", { class: "kpi-value money", text: "—" }),
            el("div", { class: "kpi-sub", text: `${monthLabel(b.month).split(" ")[0]}'s budget is set once ${monthLabel(b.salesMonth).split(" ")[0]} sales are loaded. ${formatMoney(b.usedCents)} used so far.` })
          )
    )
  );
}

/** One line of where a report stands, and its tone. */
function reportState(report) {
  const due = formatCalendarDate(report.due);
  const lastDay = formatCalendarDate(report.lastDay);
  if (report.upcoming && !report.lineCount) {
    return { tone: "open", label: "Starts soon", text: `Opens ${formatCalendarDate(`${report.month}-01`)}. Due ${due}.` };
  }
  if (report.state === "locked") {
    return report.draftCount
      ? { tone: "error", label: "Closed", text: `Closed on ${lastDay}, 30 days after it was due. Ask an admin to reopen it so you can send it.` }
      : { tone: "muted", label: report.submittedAt ? "Sent" : "Closed", text: report.submittedAt ? `Sent ${formatDate(report.submittedAt)}${report.late ? ", late" : ""}.` : `Closed on ${lastDay}.` };
  }
  if (report.draftCount) {
    if (report.reopened) return { tone: "warn", label: "Reopened", text: `Reopened by an admin. Send it as soon as you can.` };
    if (report.state === "late") return { tone: "warn", label: "Late", text: `Was due ${due}. You can still send it until ${lastDay}; after that an admin has to reopen it.` };
    return { tone: "open", label: "Open", text: `Due ${due}. Send it once everything for ${report.label} is on it.` };
  }
  if (report.submittedAt) return { tone: "ok", label: "Sent", text: `Sent ${formatDate(report.submittedAt)}${report.late ? ", late" : ""}. Anything you add for ${report.label} goes on it and needs sending again.` };
  return { tone: "open", label: report.state === "late" ? "Late" : "Open", text: report.state === "late" ? `Nothing on it. It was due ${due}.` : `Nothing on it yet. Due ${due}.` };
}

function thumb(claim) {
  if (!claim.receipt) return el("div", { class: "claim-thumb", title: "No receipt", text: "NONE" });
  const href = `/api/receipts/${claim.receipt.id}`;
  return el(
    "a",
    { class: "claim-thumb", href, target: "_blank", rel: "noopener", "aria-label": `Receipt for ${claim.number}` },
    claim.receipt.type === "application/pdf" ? "PDF" : el("img", { src: href, alt: "", loading: "lazy" })
  );
}

function detailLine(claim) {
  const d = claim.details ?? {};
  const bits = [];
  if (d.market === "high") bits.push("High-cost market");
  if (d.nights) bits.push(plural(d.nights, "night"));
  if (d.longFlight) bits.push("West Coast / long flight");
  if (isBrandClaim(claim) && d.state) bits.push(`${stateName(d.state)} brand budget`);
  if (d.account) bits.push(d.account);
  if (d.guests) bits.push(plural(d.guests, "person").replace("persons", "people"));
  if (d.objective) bits.push(labelFor(OBJECTIVES, d.objective));
  if (d.approvedBy) bits.push(`Approved by ${d.approvedBy}${d.approvalNote ? ` (${d.approvalNote})` : ""}`);
  return bits.length ? el("div", { class: "claim-meta", text: bits.join(" · ") }) : null;
}

function claimRow(claim, report) {
  const open = report.state !== "locked";
  const editable = (claim.status === "draft" && open) || claim.status === "declined";
  const removable = claim.status === "declined" || (claim.status === "draft" && open);
  const flags = claim.status === "draft" || claim.status === "declined" ? claim.flags ?? [] : [];
  return el(
    "article",
    { class: "card claim" },
    thumb(claim),
    el(
      "div",
      {},
      el("div", { class: "claim-title", text: claim.merchant }),
      el("div", { class: "claim-meta", text: `${claim.number} · ${formatCalendarDate(claim.date)} · ${labelFor(CATEGORIES, claim.category)}` }),
      detailLine(claim),
      el("div", { class: "claim-desc", text: claim.description }),
      flags.length ? el("div", { class: "flags" }, flags.map((f) => el("span", { class: "flag", text: f }))) : null,
      claim.status === "declined"
        ? el("div", { class: "claim-note declined", text: `Not approved${claim.decision?.by ? ` by ${claim.decision.by}` : ""}: ${claim.decision?.note || "no reason given"}. Fix it and resubmit, or remove it.` })
        : null,
      claim.status === "approved" && claim.decision?.note ? el("div", { class: "claim-note", text: `${claim.decision.by}: ${claim.decision.note}` }) : null,
      claim.status === "paid"
        ? el("div", { class: "claim-note paid", text: `Paid ${formatDate(claim.payment?.at)}${claim.payment?.reference ? ` · ${claim.payment.reference}` : ""}` })
        : null
    ),
    el(
      "div",
      { class: "claim-side" },
      el("div", { class: "claim-amount", text: formatMoney(claim.amountCents) }),
      statusBadge(claim.status),
      editable || removable
        ? el(
            "div",
            { class: "claim-actions" },
            editable ? el("button", { type: "button", class: "btn btn-secondary btn-sm", text: claim.status === "declined" ? "Fix & resubmit" : "Change", onclick: () => openForm(claim) }) : null,
            removable ? el("button", { type: "button", class: "btn btn-danger btn-sm", text: "Remove", onclick: () => withdraw(claim) }) : null
          )
        : null
    )
  );
}

function renderReports() {
  const list = $("#claims");
  if (beforeStart() && !me.claims.length) {
    const first = me.reports.find((r) => r.month === me.reportsStart);
    return clear(
      list,
      el(
        "div",
        { class: "card empty" },
        el("h2", { text: `Expense reports start with ${first?.label ?? "next month"}` }),
        el("p", {
          class: "muted",
          text: `From ${formatCalendarDate(startDate())}, add each expense as you go with a photo of the receipt. Your ${first?.label ?? "first"} report is due ${first ? formatCalendarDate(first.due) : "on the 5th of the next month"}.`,
        })
      )
    );
  }
  if (!me.claims.length) {
    const current = me.reports.find((r) => r.month === monthOf(me.today));
    return clear(
      list,
      el(
        "div",
        { class: "card empty" },
        el("h2", { text: "No expenses yet" }),
        el("p", { class: "muted", text: `Add expenses as you go this month, each with a photo of the receipt. Your ${current?.label ?? "monthly"} report is due ${current ? formatCalendarDate(current.due) : "on the 5th"}.` }),
        el("button", { type: "button", class: "btn", text: "Add expense", onclick: () => openForm(null) })
      )
    );
  }
  clear(
    list,
    me.reports.map((report) => {
      const lines = me.claims.filter((c) => c.month === report.month).sort((x, y) => x.date.localeCompare(y.date) || x.number.localeCompare(y.number));
      const state = reportState(report);
      const canSend = report.draftCount > 0 && report.state !== "locked";
      return el(
        "section",
        { class: `report report-${state.tone}`, "aria-labelledby": `report-${report.month}` },
        el(
          "header",
          { class: "report-head" },
          el(
            "div",
            {},
            el("h2", { id: `report-${report.month}` }, `${report.label} report `, el("span", { class: `report-pill tone-${state.tone}`, text: state.label })),
            el("p", { class: "report-sub", text: state.text })
          ),
          el(
            "div",
            { class: "report-side" },
            el("div", { class: "report-total" }, el("span", { class: "money", text: formatMoney(report.totalCents) }), el("span", { class: "fine", text: plural(lines.length, "expense") })),
            canSend
              ? el("button", { type: "button", class: "btn btn-sm", text: `Send ${report.label} report`, onclick: () => sendReport(report, lines) })
              : null
          )
        ),
        lines.length
          ? el("div", { class: "claim-list" }, lines.map((c) => claimRow(c, report)))
          : report.state !== "locked"
            ? el("p", { class: "report-empty muted" }, "No expenses on this report. ", el("button", { type: "button", class: "link-button", text: "Add one", onclick: () => openForm(null, report.month) }))
            : null
      );
    })
  );
}

async function sendReport(report, lines) {
  const drafts = lines.filter((c) => c.status === "draft");
  const flagged = drafts.filter((c) => c.flags?.length).length;
  const ok = await confirmDialog({
    title: `Send your ${report.label} report?`,
    body:
      `${plural(drafts.length, "expense")}, ${formatMoney(report.draftCents)}, go to an admin for approval. You can't change them after sending unless one is declined.` +
      (flagged ? ` ${flagged === 1 ? "One has a policy warning" : `${flagged} have policy warnings`}; the admin will see ${flagged === 1 ? "it" : "them"}.` : "") +
      (report.state === "late" ? ` It's late: it was due ${formatCalendarDate(report.due)}.` : ""),
    confirmLabel: "Send report",
    cancelLabel: "Not yet",
  });
  if (!ok) return;
  try {
    const result = await teamApi(`/api/reports/${report.month}/submit`, { method: "POST", body: {} });
    toast(`${report.label} report sent: ${plural(result.sent, "expense")}, ${formatMoney(result.totalCents)}.`);
    await load();
  } catch (error) {
    toast(error.message, { tone: "error", timeout: 8000 });
    await load().catch(() => {});
  }
}

/* ------------------------------------------------------------------- form */

function setReceipt(next, { changed = true } = {}) {
  if (receipt?.url?.startsWith("blob:") && receipt.url !== next?.url) URL.revokeObjectURL(receipt.url);
  receipt = next;
  if (changed) receiptChanged = true;
  const preview = $("#receipt-preview");
  $("#receipt-drop").classList.toggle("has-file", Boolean(receipt));
  $("#receipt-empty").hidden = Boolean(receipt);
  $("#receipt-remove").hidden = !receipt;
  preview.hidden = !receipt;
  if (!receipt) clear(preview);
  else
    clear(
      preview,
      receipt.type === "application/pdf" ? el("div", { class: "pdf", text: "PDF" }) : el("img", { src: receipt.url, alt: "Receipt" }),
      el("div", {}, el("strong", { text: receipt.uploading ? "Uploading…" : "Receipt added" }), el("div", { class: "fine", text: receipt.note || "" }))
    );
  updateChecks();
}

/** Show only the detail fields the chosen category asks for. */
function showCategoryFields() {
  const category = $("#category").value;
  for (const node of $$("[data-for]", form)) node.hidden = !node.dataset.for.split(" ").includes(category);
  updateMarketHint();
}

function updateMarketHint() {
  const category = $("#category").value;
  const market = $("#d-market").value === "high" ? "high" : "standard";
  const date = $("#date").value || me.today;
  let text = `High-cost: ${HIGH_COST_MARKETS}.`;
  if (category === "lodging") text = `Limit ${formatMoney(hotelLimitCents(date, market))} a night before taxes. ${text}`;
  if (category === "travel-meals") text = `Limit ${formatMoney(POLICY.travelMealsPerDayCents[market])} a day for all meals. ${text}`;
  if (category === "account-support") text = `Limit ${formatMoney(POLICY.accountSupportPerPersonCents[market])} a person, tax and tip included. ${text}`;
  $("#market-hint").textContent = text;
  const b = (me.brand ?? []).find((x) => x.state === $("#d-state").value);
  const left = b?.loaded
    ? `${b.over ? `${formatMoney(-b.leftCents)} over` : `${formatMoney(b.leftCents)} left`} of ${formatMoney(b.amountCents)} this month. `
    : b
      ? `This month's budget is set once last month's sales are loaded. `
      : "";
  $("#brand-hint").textContent = `${left}For our brand poured in an account; meals with buyers are Account Support.`;
}

function readDetails() {
  const category = $("#category").value;
  const details = {};
  if (["lodging", "travel-meals", "account-support"].includes(category)) details.market = $("#d-market").value;
  if (category === "airfare") details.longFlight = $("#d-long").checked;
  if (category === "lodging") details.nights = Number($("#d-nights").value);
  if (category === "brand-pull") {
    details.state = $("#d-state").value;
    details.account = $("#d-account").value;
  }
  if (category === "account-support") {
    details.account = $("#d-account").value;
    details.attendees = $("#d-attendees").value;
    details.guests = Number($("#d-guests").value);
    details.objective = $("#d-objective").value;
    details.result = $("#d-result").value;
    details.nextAction = $("#d-next").value;
    details.followUpDate = $("#d-follow").value;
  }
  if ($("#d-approved").value) {
    details.approvedBy = $("#d-approved").value;
    details.approvalNote = $("#d-approval-note").value;
  }
  return details;
}

function openForm(claim, month = null) {
  editing = claim;
  form.reset();
  touched.clear();
  setScanNote("");
  clearFieldErrors(form);
  setAlert(alertBox, "");
  const d = claim?.details ?? {};
  // Brand pull-through is offered only to people with a state brand budget open to them.
  const brandStates = (me.brand ?? []).map((b) => [b.state, b.name]);
  if (claim && isBrandClaim(claim) && d.state && !brandStates.some(([code]) => code === d.state)) brandStates.push([d.state, stateName(d.state)]);
  const categories = CATEGORIES.filter((c) => !c.brand || brandStates.length);
  clear($("#category"), options(categories, { placeholder: "Choose…", selected: claim?.category }));
  clear($("#d-state"), options(brandStates, { placeholder: brandStates.length === 1 ? null : "Choose…", selected: d.state ?? (brandStates.length === 1 ? brandStates[0][0] : "") }));
  clear($("#d-objective"), options(OBJECTIVES, { placeholder: "Choose…", selected: d.objective }));
  clear($("#d-approved"), options(APPROVERS.map((name) => [name, name]), { placeholder: "No written approval", selected: d.approvedBy }));
  $("#date").max = me.today;
  $("#date").min = startDate();
  // "Add one" on an older report starts on that month's last day
  const monthEnd = month && month < monthOf(me.today) ? new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10) : null;
  $("#date").value = claim?.date ?? monthEnd ?? me.today;
  $("#amount").value = claim ? (claim.amountCents / 100).toFixed(2) : "";
  $("#merchant").value = claim?.merchant ?? "";
  $("#description").value = claim?.description ?? "";
  $("#d-market").value = d.market === "high" ? "high" : "standard";
  $("#d-nights").value = d.nights ?? 1;
  $("#d-long").checked = d.longFlight === true;
  $("#d-account").value = d.account ?? "";
  $("#d-attendees").value = d.attendees ?? "";
  $("#d-guests").value = d.guests ?? "";
  $("#d-result").value = d.result ?? "";
  $("#d-next").value = d.nextAction ?? "";
  $("#d-follow").value = d.followUpDate ?? "";
  $("#d-approval-note").value = d.approvalNote ?? "";
  receiptChanged = false;
  setReceipt(claim?.receipt ? { ...claim.receipt, url: `/api/receipts/${claim.receipt.id}` } : null, { changed: false });
  $("#claim-drawer-title").textContent = claim ? `Change ${claim.number}` : "Add expense";
  showCategoryFields();
  updateSubmitLabel();
  updateChecks();
  drawer.open();
  $("#amount").focus();
}

function updateSubmitLabel() {
  const month = monthOf($("#date").value || me.today);
  submitButton.textContent =
    editing?.status === "declined" ? "Resubmit for approval" : editing ? "Save changes" : `Add to ${monthLabel(month)} report`;
}

$("#new-claim").addEventListener("click", () => openForm(null));
$("#new-claim-fab").addEventListener("click", () => openForm(null));

/** Live checks: the policy's limits, and the budget left in this period. */
function updateChecks() {
  if (!me) return;
  const amount = parseMoney($("#amount").value);
  const date = $("#date").value;
  const category = $("#category").value;

  const policy = $("#policy-check");
  policy.hidden = true;
  if (amount && date && category) {
    const sameDayMealsCents =
      category === "travel-meals"
        ? me.claims.filter((c) => c.category === "travel-meals" && c.date === date && c.id !== editing?.id && c.status !== "declined").reduce((n, c) => n + c.amountCents, 0)
        : 0;
    const flags = policyFlags({ category, amountCents: amount, date, details: readDetails(), receipt: receipt ? {} : null }, { sameDayMealsCents });
    if (flags.length) {
      clear(policy, el("strong", { text: "Check the T&E policy: " }), flags.join(". "), ". You can still add it; the admin will see this.");
      policy.hidden = false;
    }
  }

  const box = $("#budget-warning");
  box.hidden = true;
  if (category === "brand-pull") {
    const b = (me.brand ?? []).find((x) => x.state === $("#d-state").value);
    if (!b?.loaded || !amount || !date) return;
    const { from, to } = periodRange("month", me.today);
    if (date < from || date > to) return;
    const before = editing && isBrandClaim(editing) && editing.details?.state === b.state && BUDGET_STATUSES.includes(editing.status) && editing.date >= from && editing.date <= to ? editing.amountCents : 0;
    const after = b.usedCents - before + amount;
    if (after <= b.amountCents) return;
    box.textContent = `This puts the ${b.name} brand budget ${formatMoney(after - b.amountCents)} over its ${formatMoney(b.amountCents)} this month. You can still add it; the admin will see that it's over.`;
    box.hidden = false;
    return;
  }
  const budget = me.budget;
  if (!budget || !amount || !date) return;
  const { from, to } = periodRange(budget.period, me.today);
  if (date < from || date > to) return;
  const before = editing && !isBrandClaim(editing) && BUDGET_STATUSES.includes(editing.status) && editing.date >= from && editing.date <= to ? editing.amountCents : 0;
  const after = budget.usedCents - before + amount;
  if (after <= budget.amountCents) return;
  box.textContent = `This puts you ${formatMoney(after - budget.amountCents)} over your ${formatMoney(budget.amountCents)} budget ${periodNoun(budget.period)}. You can still add it; the admin will see that it's over.`;
  box.hidden = false;
}

$("#category").addEventListener("change", () => {
  showCategoryFields();
  updateChecks();
});
$("#date").addEventListener("change", () => {
  updateMarketHint();
  updateSubmitLabel();
  updateChecks();
});
$("#d-market").addEventListener("change", updateMarketHint);
$("#d-state").addEventListener("change", updateMarketHint);
form.addEventListener("input", (event) => {
  if (event.isTrusted && event.target.name) touched.add(event.target.name);
  updateChecks();
});
form.addEventListener("change", (event) => {
  if (event.isTrusted && event.target.name) touched.add(event.target.name);
});
$("#amount").addEventListener("blur", () => {
  const cents = parseMoney($("#amount").value);
  if (cents !== null) $("#amount").value = (cents / 100).toFixed(2);
});

/* --------------------------------------------------------------- receipts */

const MAX_SIDE = 2000;

/** A photo, shrunk to at most MAX_SIDE px and re-encoded as JPEG; PDFs as they are. */
async function prepare(file) {
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) return file;
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    return file; // the server explains what it can't read (e.g. HEIC)
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 && file.size < 1_500_000 && ["image/jpeg", "image/png", "image/webp"].includes(file.type)) return file;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
  return blob ?? file;
}

async function upload(file) {
  let response;
  try {
    response = await fetch("/api/receipts", {
      method: "POST",
      headers: { "X-Requested-With": "fetch", "Content-Type": file.type || "application/octet-stream", Accept: "application/json" },
      credentials: "same-origin",
      body: file,
    });
  } catch {
    throw new ApiError("We couldn't upload the receipt. Check your connection and try again.", 0);
  }
  const data = await response.json().catch(() => null);
  if (response.status === 401) location.href = "/?next=/expenses";
  if (!response.ok || !data?.ok) throw new ApiError(data?.error || `The upload didn't work (${response.status}).`, response.status);
  return data.receipt;
}

async function pick(file) {
  if (!file) return;
  const ready = await prepare(file);
  const url = URL.createObjectURL(ready);
  const type = ready.type === "application/pdf" || /\.pdf$/i.test(file.name) ? "application/pdf" : ready.type;
  setReceipt({ id: null, type, url, uploading: true, note: `${Math.max(1, Math.round(ready.size / 1024))} KB` });
  submitButton.disabled = true;
  const job = (uploading = upload(ready));
  try {
    const saved = await job;
    if (uploading !== job) return;
    setReceipt({ ...saved, url, note: `${Math.max(1, Math.round(saved.size / 1024))} KB` });
    readReceipt(saved.id);
  } catch (error) {
    if (uploading !== job) return;
    URL.revokeObjectURL(url);
    receipt = null;
    setReceipt(null);
    toast(error.message, { tone: "error", timeout: 8000 });
  } finally {
    if (uploading === job) {
      uploading = null;
      submitButton.disabled = false;
    }
  }
}

for (const input of [$("#receipt-camera"), $("#receipt-file")]) {
  input.addEventListener("change", () => {
    pick(input.files?.[0]);
    input.value = "";
  });
}
$("#receipt-remove").addEventListener("click", () => {
  uploading = null;
  setScanNote("");
  submitButton.disabled = false;
  setReceipt(null);
});

const drop = $("#receipt-drop");
drop.addEventListener("dragover", (event) => {
  event.preventDefault();
  drop.classList.add("dragging");
});
drop.addEventListener("dragleave", () => drop.classList.remove("dragging"));
drop.addEventListener("drop", (event) => {
  event.preventDefault();
  drop.classList.remove("dragging");
  pick(event.dataTransfer?.files?.[0]);
});

/* ---------------------------------------------------------- receipt scan */

function setScanNote(text, tone = "") {
  const box = $("#scan-note");
  box.hidden = !text;
  box.className = `span-6 scan-note${tone ? ` ${tone}` : ""}`;
  box.textContent = text;
}

const FIELD_NAMES = { amount: "amount", date: "date", merchant: "where", category: "category", "details.nights": "nights", "details.market": "market" };

/** Claude reads the receipt; fill in what the person hasn't entered themselves. */
async function readReceipt(id) {
  if (!me?.scanOn) return;
  setScanNote("Reading the receipt…", "busy");
  let result;
  try {
    result = await teamApi(`/api/receipts/${id}/scan`, { method: "POST", body: {} });
  } catch (error) {
    if (receipt?.id === id) setScanNote(`${error.message}`, "warn");
    return;
  }
  if (receipt?.id !== id || !drawer.isOpen) return;
  const { fields = {}, notes = [] } = result;
  const filled = [];
  const put = (name, input, value) => {
    if (value === undefined || value === null || value === "" || touched.has(name)) return;
    if (input.value === String(value)) return;
    input.value = String(value);
    filled.push(FIELD_NAMES[name]);
  };
  put("amount", $("#amount"), fields.amount);
  put("date", $("#date"), fields.date && fields.date <= me.today ? fields.date : undefined);
  put("merchant", $("#merchant"), fields.merchant);
  put("category", $("#category"), fields.category);
  showCategoryFields();
  if ($("#category").value === "lodging") put("details.nights", $("#d-nights"), fields.nights);
  if (fields.market) put("details.market", $("#d-market"), fields.market);
  updateMarketHint();
  updateSubmitLabel();
  updateChecks();
  const said = filled.length
    ? `Filled in from the receipt: ${filled.join(", ")}. Check them before you add it.`
    : notes.length
      ? ""
      : "Read the receipt; nothing needed filling in.";
  setScanNote([said, ...notes].filter(Boolean).join(" "), notes.length && !filled.length ? "warn" : "");
}

/* ----------------------------------------------------------------- submit */

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearFieldErrors(form);
  setAlert(alertBox, "");
  if (uploading) return toast("Wait for the receipt to finish uploading.");

  const amountCents = parseMoney($("#amount").value);
  const category = $("#category").value;
  if (!receipt && (amountCents > POLICY.itemizedReceiptOverCents || category === "account-support")) {
    const go = await confirmDialog({
      title: "Add it without a receipt?",
      body: `${category === "account-support" ? "Account support always needs" : `Anything over ${formatMoney(POLICY.itemizedReceiptOverCents)} needs`} an itemized receipt, and it may be declined without one. Add a photo of the receipt if you have it.`,
      confirmLabel: "Add it anyway",
      cancelLabel: "Add a receipt",
    });
    if (!go) return;
  }

  const body = {
    date: $("#date").value,
    amount: $("#amount").value,
    merchant: $("#merchant").value,
    category,
    description: $("#description").value,
    details: readDetails(),
  };
  if (!editing || receiptChanged) body.receiptId = receipt?.id ?? null;

  submitButton.disabled = true;
  try {
    if (editing) {
      await teamApi(`/api/claims/${editing.id}`, { method: "PUT", body });
      toast(editing.status === "declined" ? `${editing.number} resubmitted for approval.` : `${editing.number} saved.`);
    } else {
      const { claim } = await teamApi("/api/claims", { method: "POST", body });
      toast(`${claim.number} added to your ${monthLabel(monthOf(claim.date))} report. Send the report when the month's done.`);
    }
    drawer.close();
    await load();
  } catch (error) {
    setAlert(alertBox, error.message);
    showFieldErrors(form, error.fieldErrors);
  } finally {
    submitButton.disabled = false;
  }
});

async function withdraw(claim) {
  const ok = await confirmDialog({
    title: `Remove ${claim.number}?`,
    body: `${formatMoney(claim.amountCents)} at ${claim.merchant} will be taken off your report, with its receipt.`,
    confirmLabel: "Remove it",
    danger: true,
  });
  if (!ok) return;
  try {
    await teamApi(`/api/claims/${claim.id}`, { method: "DELETE" });
    toast(`${claim.number} removed.`);
    await load();
  } catch (error) {
    toast(error.message, { tone: "error" });
  }
}

/* ------------------------------------------------------------------- init */

async function init() {
  try {
    const { user } = await teamApi("/api/session");
    wireHeader(user);
    await load();
    // The app's "New expense" shortcut opens straight into the form.
    if (new URLSearchParams(location.search).has("new")) {
      history.replaceState(null, "", "/expenses");
      openForm(null);
    }
  } catch (error) {
    if (error.status !== 401) clear($("#claims"), el("div", { class: "card empty" }, el("h2", { text: "We couldn't load your expenses" }), el("p", { class: "muted", text: error.message })));
  }
}

init();
