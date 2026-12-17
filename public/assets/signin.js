// Sign in with your email and the password you created from your invite
// (or the personal code the admin gave you).

import { $, api, clearFieldErrors, setAlert, showFieldErrors } from "./core.js";

const form = $("#signin-form");
const emailInput = $("#email");
const codeInput = $("#code");
const alertBox = $(".form-alert", form);
const params = new URLSearchParams(location.search);

// Resolve against this site and keep only the path, so nothing in `next`
// can leave the site.
function nextPath() {
  try {
    const url = new URL(params.get("next") || "/expenses", location.origin);
    if (url.origin === location.origin && url.pathname !== "/") return url.pathname + url.search;
  } catch {
    // fall through
  }
  return "/expenses";
}

$("#code-show").addEventListener("change", (event) => {
  codeInput.type = event.target.checked ? "text" : "password";
});

// Remember who signed in last on this device, never the password.
try {
  const last = JSON.parse(localStorage.getItem("tdexp:last-user") || "null");
  if (last?.email) emailInput.value = last.email;
} catch {
  // ignore
}

async function init() {
  try {
    await api("/api/session");
    location.replace(nextPath());
    return;
  } catch {
    // not signed in — stay here
  }
  try {
    const config = await api("/api/config");
    if (!config.teamSignIn) {
      setAlert(alertBox, "Nobody has been added yet. Ask the expenses admin to add you and send you an invite.");
      form.querySelector("button[type=submit]").disabled = true;
    }
  } catch {
    // The form still works; the server enforces everything.
  }
  (emailInput.value ? codeInput : emailInput).focus();
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearFieldErrors(form);
  setAlert(alertBox, "");
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  button.textContent = "Signing in…";
  try {
    const { user } = await api("/api/session", { method: "POST", body: { email: emailInput.value, code: codeInput.value } });
    try {
      localStorage.setItem("tdexp:last-user", JSON.stringify({ email: user.email }));
    } catch {
      // ignore
    }
    location.replace(nextPath());
  } catch (error) {
    setAlert(alertBox, error.message);
    showFieldErrors(form, error.fieldErrors);
    if (error.fieldErrors?.code) codeInput.select();
    button.disabled = false;
    button.textContent = "Sign in";
  }
});

init();
