// An employee's own expenses: their budget, their claims, and the form to
// submit or fix one. Receipt photos are shrunk in the browser before upload.

import {
  $,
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
  CATEGORIES,
  COUNTED_STATUSES,
  RECEIPT_REQUIRED_OVER_CENTS,
  STATUSES,
  formatMoney,
  labelFor,
  parseMoney,
  periodNoun,
  periodRange,
} from "./shared.js";

const drawer = createDrawer($("#claim-drawer"));
const form = $("#claim-form");
const alertBox = $(".form-alert", form);
const submitButton = $("#claim-submit");

let me = null; // { user, today, budget, claims }
let filter = "all";
let editing = null; // the claim being changed, or null for a new one
// The receipt on the form: { id, type, url } once uploaded, or null.
let receipt = null;
let receiptChanged = false;
let uploading = null;

/* ---------------------------------------------------------------- loading */

async function load() {
  me = await teamApi("/api/me");
  render();
}

function render() {
  renderSummary();
  renderFilters();
  renderClaims();
}

function sum(list) {
  return list.reduce((n, c) => n + c.amountCents, 0);
}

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
  const { budget, claims, today } = me;
  const year = today.slice(0, 4);
  const kpi = (label, value, sub) =>
    el("div", { class: "card kpi" }, el("div", { class: "kpi-label", text: label }), el("div", { class: "kpi-value money", text: value }), sub ? el("div", { class: "kpi-sub", text: sub }) : null);

  const budgetCard = budget
    ? el(
        "div",
        { class: "card budget-card" },
        el("div", { class: "kpi-label", text: `Budget left ${periodNoun(budget.period)}` }),
        el("div", { class: `budget-left${budget.over ? " over" : ""}`, text: budget.over ? `${formatMoney(-budget.leftCents)} over` : formatMoney(budget.leftCents) }),
        meter(budget),
        el(
          "div",
          { class: "meter-legend" },
          el("span", { text: `${formatMoney(budget.usedCents)} of ${formatMoney(budget.amountCents)} used` }),
          budget.pendingCents ? el("span", { text: `${formatMoney(budget.pendingCents)} still waiting` }) : null
        )
      )
    : el("div", { class: "card kpi" }, el("div", { class: "kpi-label", text: "Budget" }), el("div", { class: "kpi-value money", text: "—" }), el("div", { class: "kpi-sub", text: "No budget set for you." }));

  const waiting = claims.filter((c) => c.status === "submitted");
  const approved = claims.filter((c) => c.status === "approved");
  const paidThisYear = claims.filter((c) => c.status === "paid" && (c.payment?.at ?? "").startsWith(year));
  clear(
    $("#summary"),
    budgetCard,
    kpi("Waiting for approval", formatMoney(sum(waiting)), `${waiting.length} claim${waiting.length === 1 ? "" : "s"}`),
    kpi("Approved, to be paid", formatMoney(sum(approved)), `${approved.length} claim${approved.length === 1 ? "" : "s"}`),
    kpi(`Paid back in ${year}`, formatMoney(sum(paidThisYear)), `${paidThisYear.length} claim${paidThisYear.length === 1 ? "" : "s"}`)
  );
}

function renderFilters() {
  const counts = Object.fromEntries(STATUSES.map((s) => [s.id, me.claims.filter((c) => c.status === s.id).length]));
  const chip = (id, label, count) =>
    el("button", { type: "button", class: "chip", "aria-pressed": String(filter === id), onclick: () => { filter = id; render(); } }, label, el("span", { class: "chip-count", text: String(count) }));
  clear($("#filters"), chip("all", "All", me.claims.length), STATUSES.filter((s) => counts[s.id]).map((s) => chip(s.id, s.label, counts[s.id])));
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

function renderClaims() {
  const list = $("#claims");
  const shown = me.claims.filter((c) => filter === "all" || c.status === filter);
  if (!me.claims.length) {
    return clear(
      list,
      el(
        "div",
        { class: "card empty" },
        el("h2", { text: "No expenses yet" }),
        el("p", { class: "muted", text: "Spent money for work? Submit it here with a photo of the receipt." }),
        el("button", { type: "button", class: "btn", text: "New expense", onclick: () => openForm(null) })
      )
    );
  }
  clear(
    list,
    shown.map((claim) => {
      const editable = claim.status === "submitted" || claim.status === "declined";
      return el(
        "article",
        { class: "card claim" },
        thumb(claim),
        el(
          "div",
          {},
          el("div", { class: "claim-title", text: claim.merchant }),
          el("div", { class: "claim-meta", text: `${claim.number} · ${formatCalendarDate(claim.date)} · ${labelFor(CATEGORIES, claim.category)}` }),
          el("div", { class: "claim-desc", text: claim.description }),
          claim.status === "declined"
            ? el("div", { class: "claim-note declined", text: `Not approved${claim.decision?.by ? ` by ${claim.decision.by}` : ""}: ${claim.decision?.note || "no reason given"}. Fix it and resubmit, or withdraw it.` })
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
          editable
            ? el(
                "div",
                { class: "claim-actions" },
                el("button", { type: "button", class: "btn btn-secondary btn-sm", text: claim.status === "declined" ? "Fix & resubmit" : "Change", onclick: () => openForm(claim) }),
                el("button", { type: "button", class: "btn btn-danger btn-sm", text: "Withdraw", onclick: () => withdraw(claim) })
              )
            : null
        )
      );
    }),
    shown.length ? null : el("p", { class: "muted", text: "Nothing here." })
  );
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
  if (!receipt) return clear(preview);
  clear(
    preview,
    receipt.type === "application/pdf" ? el("div", { class: "pdf", text: "PDF" }) : el("img", { src: receipt.url, alt: "Receipt" }),
    el("div", {}, el("strong", { text: receipt.uploading ? "Uploading…" : "Receipt added" }), el("div", { class: "fine", text: receipt.note || "" }))
  );
}

function openForm(claim) {
  editing = claim;
  form.reset();
  clearFieldErrors(form);
  setAlert(alertBox, "");
  clear($("#category"), options(CATEGORIES, { placeholder: "Choose…", selected: claim?.category }));
  $("#date").max = me.today;
  $("#date").value = claim?.date ?? me.today;
  $("#amount").value = claim ? (claim.amountCents / 100).toFixed(2) : "";
  $("#merchant").value = claim?.merchant ?? "";
  $("#description").value = claim?.description ?? "";
  receiptChanged = false;
  setReceipt(claim?.receipt ? { ...claim.receipt, url: `/api/receipts/${claim.receipt.id}` } : null, { changed: false });
  $("#claim-drawer-title").textContent = claim ? `Change ${claim.number}` : "New expense";
  submitButton.textContent = claim?.status === "declined" ? "Resubmit for approval" : claim ? "Save changes" : "Submit for approval";
  updateBudgetWarning();
  drawer.open();
  (claim ? $("#amount") : $("#amount")).focus();
}

$("#new-claim").addEventListener("click", () => openForm(null));
$("#new-claim-fab").addEventListener("click", () => openForm(null));

/** Budget left in the period of this claim's date, if it's the current one. */
function updateBudgetWarning() {
  const box = $("#budget-warning");
  const budget = me?.budget;
  const amount = parseMoney($("#amount").value);
  const date = $("#date").value;
  box.hidden = true;
  if (!budget || !amount || !date) return;
  const { from, to } = periodRange(budget.period, me.today);
  if (date < from || date > to) return;
  const before = editing && COUNTED_STATUSES.includes(editing.status) && editing.date >= from && editing.date <= to ? editing.amountCents : 0;
  const after = budget.usedCents - before + amount;
  if (after <= budget.amountCents) return;
  box.textContent = `This puts you ${formatMoney(after - budget.amountCents)} over your ${formatMoney(budget.amountCents)} budget ${periodNoun(budget.period)}. You can still submit it; your manager will see that it's over.`;
  box.hidden = false;
}

$("#amount").addEventListener("input", updateBudgetWarning);
$("#date").addEventListener("change", updateBudgetWarning);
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

/* ----------------------------------------------------------------- submit */

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearFieldErrors(form);
  setAlert(alertBox, "");
  if (uploading) return toast("Wait for the receipt to finish uploading.");

  const amountCents = parseMoney($("#amount").value);
  if (!receipt && amountCents > RECEIPT_REQUIRED_OVER_CENTS) {
    const go = await confirmDialog({
      title: "Submit without a receipt?",
      body: `Anything over ${formatMoney(RECEIPT_REQUIRED_OVER_CENTS)} needs a receipt, and your manager may decline it without one. Add a photo of the receipt if you have it.`,
      confirmLabel: "Submit anyway",
      cancelLabel: "Add a receipt",
    });
    if (!go) return;
  }

  const body = {
    date: $("#date").value,
    amount: $("#amount").value,
    merchant: $("#merchant").value,
    category: $("#category").value,
    description: $("#description").value,
  };
  if (!editing || receiptChanged) body.receiptId = receipt?.id ?? null;

  submitButton.disabled = true;
  try {
    if (editing) {
      await teamApi(`/api/claims/${editing.id}`, { method: "PUT", body });
      toast(editing.status === "declined" ? `${editing.number} resubmitted for approval.` : `${editing.number} saved.`);
    } else {
      const { claim } = await teamApi("/api/claims", { method: "POST", body });
      toast(`${claim.number} submitted for approval.`);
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
    title: `Withdraw ${claim.number}?`,
    body: `${formatMoney(claim.amountCents)} at ${claim.merchant} will be taken off your expenses, with its receipt.`,
    confirmLabel: "Withdraw it",
    danger: true,
  });
  if (!ok) return;
  try {
    await teamApi(`/api/claims/${claim.id}`, { method: "DELETE" });
    toast(`${claim.number} withdrawn.`);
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
