// Shared browser helpers. Every page builds its DOM through el(), which only
// ever sets text — never HTML — so names, notes and addresses typed by anyone
// cannot inject markup.

import { STATUSES, labelFor } from "./shared.js";

/* -------------------------------------------------------------------- DOM */

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === "value" && "value" in node) node.value = value;
    else if (key === "checked" || key === "selected" || key === "disabled") node[key] = Boolean(value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  append(node, children);
  return node;
}

function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export function clear(node, ...children) {
  node.replaceChildren();
  append(node, children);
  return node;
}

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

/* -------------------------------------------------------------------- API */

export class ApiError extends Error {
  constructor(message, status, fieldErrors = {}) {
    super(message);
    this.status = status;
    this.fieldErrors = fieldErrors;
  }
}

export async function api(path, { method = "GET", body } = {}) {
  const headers = { Accept: "application/json" };
  if (method !== "GET") headers["X-Requested-With"] = "fetch";
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let response;
  try {
    response = await fetch(path, {
      method,
      headers,
      credentials: "same-origin",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError("We couldn't reach the server. Check your connection and try again.", 0);
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    // fall through with null
  }
  if (!response.ok || !data?.ok) {
    throw new ApiError(data?.error || `Something went wrong (${response.status}).`, response.status, data?.fieldErrors || {});
  }
  return data;
}

export function goToSignIn() {
  location.href = `/?next=${encodeURIComponent(location.pathname + location.search)}`;
}

/** api() for team pages: an expired session sends you back to sign in. */
export async function teamApi(path, options) {
  try {
    return await api(path, options);
  } catch (error) {
    if (error.status === 401) goToSignIn();
    throw error;
  }
}

/* ----------------------------------------------------------------- header */

/** Fill in the static header: who is signed in, sign-out, change password. */
export function wireHeader(user) {
  for (const node of $$("[data-user-name]")) node.textContent = user.name;
  $("[data-sign-out]")?.addEventListener("click", async () => {
    try {
      await api("/api/session", { method: "DELETE" });
    } finally {
      location.href = "/";
    }
  });
  const changePassword = $("[data-change-password]");
  if (changePassword) {
    changePassword.hidden = false;
    changePassword.addEventListener("click", () => changePasswordDialog(user));
  }
}

function changePasswordDialog(user) {
  const secret = (id, name, label, autocomplete, hint) =>
    el(
      "div",
      { class: "field" },
      el("label", { for: id, text: label }),
      el("input", { id, name, type: "password", autocomplete, autocapitalize: "off", spellcheck: "false", maxlength: "128", required: true }),
      hint ? el("p", { class: "hint", text: hint }) : null
    );
  const alertBox = el("div", { class: "form-alert", role: "alert", hidden: true });
  const form = el(
    "form",
    { novalidate: true },
    el("h2", { id: "password-title", text: "Change your password" }),
    el("p", {
      class: "muted",
      text: "Choose a new password to sign in with. You'll stay signed in here; anywhere else you're signed in will ask for the new one.",
    }),
    alertBox,
    // For password managers, so they save the new password against the right email.
    el("input", { type: "email", name: "username", autocomplete: "username", value: user.email, readonly: true, hidden: true }),
    secret("pw-current", "current", "Current password or code", "current-password"),
    secret("pw-new", "password", "New password", "new-password", "At least 8 characters. A short phrase is easy to remember and hard to guess."),
    secret("pw-confirm", "confirm", "New password again", "new-password"),
    el(
      "label",
      { class: "check show-secret" },
      el("input", {
        type: "checkbox",
        onchange: (event) => {
          for (const input of form.querySelectorAll("input[autocomplete$='password']")) input.type = event.target.checked ? "text" : "password";
        },
      }),
      " Show passwords"
    ),
    el(
      "div",
      { class: "dialog-actions" },
      el("button", { type: "button", class: "btn btn-secondary", text: "Cancel", onclick: () => dialog.close() }),
      el("button", { type: "submit", class: "btn", text: "Save new password" })
    )
  );
  const dialog = el("dialog", { class: "confirm password-dialog", "aria-labelledby": "password-title" }, form);

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    clearFieldErrors(form);
    setAlert(alertBox, "");
    const value = (name) => form.elements.namedItem(name).value;
    if (value("password") !== value("confirm")) {
      showFieldErrors(form, { confirm: "The two new passwords don't match." });
      return;
    }
    const submit = form.querySelector("button[type=submit]");
    submit.disabled = true;
    try {
      await api("/api/me/password", { method: "POST", body: { current: value("current"), password: value("password") } });
      dialog.close();
      toast("Password changed. Use it with your email next time you sign in.");
    } catch (error) {
      if (error.status === 401) return goToSignIn();
      setAlert(alertBox, error.message);
      showFieldErrors(form, error.fieldErrors);
    } finally {
      submit.disabled = false;
    }
  });
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  form.elements.namedItem("current").focus();
}

/* ---------------------------------------------------------------- toasts */

export function toast(message, { tone = "info", action = null, timeout = 5000 } = {}) {
  let region = $("#toasts");
  if (!region) {
    region = el("div", { id: "toasts", class: "toasts", "aria-live": "polite" });
    document.body.append(region);
  }
  const node = el(
    "div",
    { class: `toast${tone === "error" ? " error" : ""}`, role: tone === "error" ? "alert" : "status" },
    el("span", { text: message }),
    action ? el("button", { type: "button", text: action.label, onclick: () => { node.remove(); action.onClick(); } }) : null
  );
  region.append(node);
  while (region.children.length > 3) region.firstElementChild.remove();
  setTimeout(() => node.remove(), timeout);
}

/* ---------------------------------------------------------------- dialogs */

export function confirmDialog({ title, body, confirmLabel = "Confirm", cancelLabel = "Keep it", danger = false }) {
  return new Promise((resolve) => {
    const dialog = el(
      "dialog",
      { class: "confirm", "aria-labelledby": "confirm-title" },
      el("h2", { id: "confirm-title", text: title }),
      el("p", { class: "muted", text: body }),
      el(
        "div",
        { class: "dialog-actions" },
        el("button", { type: "button", class: "btn btn-secondary", text: cancelLabel, onclick: () => dialog.close("cancel") }),
        el("button", {
          type: "button",
          class: danger ? "btn btn-danger solid" : "btn",
          text: confirmLabel,
          onclick: () => dialog.close("confirm"),
        })
      )
    );
    dialog.addEventListener("close", () => {
      resolve(dialog.returnValue === "confirm");
      dialog.remove();
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

/**
 * A side drawer with a scrim. Escape and the scrim close it; focus moves in
 * on open and back to whatever opened it on close.
 */
export function createDrawer(drawer) {
  const scrim = el("div", { class: "scrim", hidden: true });
  drawer.before(scrim);
  let opener = null;

  function close() {
    if (drawer.hidden) return;
    drawer.hidden = true;
    scrim.hidden = true;
    document.body.style.overflow = "";
    opener?.focus?.();
  }

  function open() {
    opener = document.activeElement;
    drawer.hidden = false;
    scrim.hidden = false;
    document.body.style.overflow = "hidden";
    (drawer.querySelector("[autofocus]") || drawer.querySelector("[data-close]"))?.focus();
  }

  scrim.addEventListener("click", close);
  drawer.addEventListener("click", (event) => {
    if (event.target.closest("[data-close]")) close();
  });
  // On the document, not the drawer: re-rendering the drawer's contents can
  // drop focus to <body>, and Escape must still close it.
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !drawer.hidden && !document.querySelector("dialog[open]")) close();
  });
  drawer.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    const focusable = $$("a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])", drawer)
      .filter((n) => n.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  return { open, close, get isOpen() { return !drawer.hidden; } };
}

/* ------------------------------------------------------------------ forms */

/** Show server field errors next to the inputs named after them. */
export function showFieldErrors(form, fieldErrors = {}) {
  clearFieldErrors(form);
  let first = null;
  for (const [name, message] of Object.entries(fieldErrors)) {
    const input = form.querySelector(`[name="${CSS.escape(name)}"]`);
    if (!input) continue;
    const field = input.closest(".field") || input.closest("fieldset") || input.parentElement;
    const id = `err-${name.replace(/[^\w-]/g, "-")}`;
    field.append(el("p", { class: "field-error", id, text: message }));
    const targets = [...form.querySelectorAll(`[name="${CSS.escape(name)}"]`)];
    for (const target of targets) {
      target.setAttribute("aria-invalid", "true");
      target.setAttribute("aria-describedby", id);
    }
    // Clear the message as soon as the field is edited.
    const resolve = () => {
      document.getElementById(id)?.remove();
      for (const target of targets) {
        target.removeAttribute("aria-invalid");
        target.removeAttribute("aria-describedby");
      }
    };
    for (const target of targets) {
      target.addEventListener("input", resolve, { once: true });
      target.addEventListener("change", resolve, { once: true });
    }
    first ??= input;
  }
  first?.focus();
  return first;
}

export function clearFieldErrors(form) {
  $$(".field-error", form).forEach((n) => n.remove());
  $$("[aria-invalid]", form).forEach((n) => {
    n.removeAttribute("aria-invalid");
    n.removeAttribute("aria-describedby");
  });
}

export function setAlert(node, message, { ok = false } = {}) {
  if (!node) return;
  node.textContent = message || "";
  node.hidden = !message;
  node.classList.toggle("ok", ok);
}

export function options(list, { selected, placeholder } = {}) {
  const out = [];
  if (placeholder) out.push(el("option", { value: "", text: placeholder }));
  for (const entry of list) {
    const [value, label] = Array.isArray(entry) ? entry : [entry.id ?? entry, entry.label ?? entry];
    out.push(el("option", { value, text: label, selected: value === selected }));
  }
  return out;
}

/* --------------------------------------------------------------- display */

export function statusBadge(status) {
  return el("span", { class: `badge status-${status}`, text: labelFor(STATUSES, status) });
}

export function formatDateTime(iso) {
  if (!iso) return "";
  return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

export function formatDate(iso) {
  if (!iso) return "";
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// "YYYY-MM-DD" is a calendar date, not an instant: build it in local time so
// it never shows as the day before west of UTC.
export function formatCalendarDate(value) {
  if (!value) return "";
  const [y, m, d] = value.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

export function localToday() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}


/* -------------------------------------------------------------- the app */

// The site installs as an app on phones and computers. The service worker
// only shows an offline page when there's no connection; see /sw.js.
if ("serviceWorker" in navigator && window.isSecureContext) {
  window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
}

const INSTALL_TIP_KEY = "tdexp:install-tip";
const standalone = () => window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
if (standalone()) document.documentElement.classList.add("is-app");

let installPrompt = null;
const installListeners = new Set();
const installChanged = () => installListeners.forEach((fn) => fn());

/** Whether the app is open from the home screen (installed), not in a browser tab. */
export const isStandalone = standalone;
/** Whether this browser can install the app with one tap right now. */
export const installAvailable = () => Boolean(installPrompt);
/** Run `fn` when one-tap install becomes available, or the app is installed. */
export const onInstallChange = (fn) => installListeners.add(fn);
/** Show the browser's install box; resolves to "accepted", "dismissed" or "unavailable". */
export async function promptInstall() {
  if (!installPrompt) return "unavailable";
  const prompt = installPrompt;
  installPrompt = null;
  prompt.prompt();
  const { outcome } = await prompt.userChoice;
  installChanged();
  return outcome;
}

window.addEventListener("beforeinstallprompt", (event) => {
  // Chrome, Edge and Android: show our own button instead of the mini bar.
  event.preventDefault();
  installPrompt = event;
  showInstallButton();
  installChanged();
});
window.addEventListener("appinstalled", () => {
  installPrompt = null;
  installChanged();
  for (const node of document.querySelectorAll("[data-install]")) node.hidden = true;
  toast("Installed. Open Expenses from your home screen or apps.");
});

function showInstallButton() {
  const slot = document.querySelector(".header-actions");
  if (!slot || document.querySelector("[data-install]")) return;
  const button = el("button", {
    type: "button",
    class: "btn btn-secondary btn-sm install-button",
    dataset: { install: "" },
    text: "Install app",
    onclick: async () => {
      if (!installPrompt) return;
      installPrompt.prompt();
      const { outcome } = await installPrompt.userChoice;
      if (outcome === "accepted") button.hidden = true;
      installPrompt = null;
    },
  });
  slot.prepend(button);
}

// iPhone and iPad Safari have no install prompt to trigger, so once, explain
// how to add it to the home screen.
function maybeShowIosTip() {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const safari = /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua);
  if (!ios || !safari || standalone() || document.body.dataset.page === "get-app") return;
  try {
    if (localStorage.getItem(INSTALL_TIP_KEY)) return;
  } catch {
    return;
  }
  const main = document.querySelector("main");
  if (!main) return;
  const tip = el(
    "aside",
    { class: "install-tip", "aria-label": "Add to Home Screen" },
    el("img", { src: "/assets/app/icon-192.png", alt: "", width: "44", height: "44" }),
    el(
      "p",
      {},
      el("strong", { text: "Get the app. " }),
      "Tap the Share button ",
      el("span", { class: "share-glyph", "aria-hidden": "true", text: "⬆︎" }),
      " then ",
      el("strong", { text: "Add to Home Screen" }),
      "."
    ),
    el("button", {
      type: "button",
      class: "link-button",
      text: "Not now",
      onclick: () => {
        tip.hidden = true;
        try {
          localStorage.setItem(INSTALL_TIP_KEY, "1");
        } catch {
          // private browsing: it just shows again next time
        }
      },
    })
  );
  main.prepend(tip);
}
window.addEventListener("load", maybeShowIosTip);
