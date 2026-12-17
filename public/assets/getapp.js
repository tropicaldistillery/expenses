// The "Get the app" page: show the install steps for this device, and the
// one-tap install button where the browser offers one (Android, Chrome, Edge).
import { $, $$, installAvailable, isStandalone, onInstallChange, promptInstall } from "/assets/core.js";

const ua = navigator.userAgent;
const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const android = /Android/.test(ua);

function show() {
  let parts;
  if (isStandalone()) parts = ["installed"];
  else if (ios) parts = ["ios"];
  else if (android) parts = installAvailable() ? ["prompt"] : ["android"];
  else parts = installAvailable() ? ["prompt", "desktop"] : ["desktop"];
  for (const node of $$("[data-for]")) node.hidden = !parts.includes(node.dataset.for);
}

$("#install-now").addEventListener("click", async () => {
  const outcome = await promptInstall();
  if (outcome === "accepted") {
    $("#install-now").hidden = true;
    $("#install-done").hidden = false;
  }
});

onInstallChange(show);
show();
