/* Flash app embed mode: ?embed=flash, with the app's light/dark theme.
   Loaded first in <head> so the page never paints the site chrome or the
   wrong theme. Plain ES5, no dependencies.
   Embed mode needs the app's WebView bridge (window.ReactNativeWebView with a
   postMessage function, which the WebView defines before any page script
   runs). In a normal browser the flag is ignored and nothing is stored, so
   the QR and Copy stay and a stranger's link cannot strand a buyer. */
(function () {
  "use strict";

  var on = false;
  var theme = "";
  var params = null;
  var queryEmbed = null;
  var queryTheme = null;
  var stored = null;
  var bridge = false;

  try {
    bridge = Boolean(window.ReactNativeWebView) &&
      typeof window.ReactNativeWebView.postMessage === "function";
  } catch (e) {
    bridge = false;
  }

  try {
    params = new URLSearchParams(window.location.search);
  } catch (e) {
    params = null;
  }
  if (params) {
    queryEmbed = params.get("embed");
    queryTheme = params.get("theme");
  }

  if (bridge && queryEmbed === "flash") {
    on = true;
    try {
      sessionStorage.setItem("fcEmbed", "flash");
    } catch (e) {}
  } else if (bridge) {
    try {
      if (sessionStorage.getItem("fcEmbed") === "flash") on = true;
    } catch (e) {}
  }

  if (!on) {
    theme = "";
  } else if (queryTheme === "light" || queryTheme === "dark") {
    theme = queryTheme;
    try {
      sessionStorage.setItem("fcEmbedTheme", theme);
    } catch (e) {}
  } else {
    try {
      stored = sessionStorage.getItem("fcEmbedTheme");
    } catch (e) {
      stored = null;
    }
    if (stored === "light" || stored === "dark") theme = stored;
  }

  if (on) {
    document.documentElement.classList.add("fc-embed");
    if (theme) document.documentElement.setAttribute("data-fc-theme", theme);
  }

  window.fcEmbed = { on: on, theme: theme };
  window.fcEmbed.post = function (msg) {
    if (!window.fcEmbed.on || !window.ReactNativeWebView || typeof window.ReactNativeWebView.postMessage !== "function") return;
    window.ReactNativeWebView.postMessage(JSON.stringify(Object.assign({ v: 1 }, msg)));
  };
  window.fcEmbed.onBack = null;
  window.fcEmbed.onPoll = null;
  window.fcEmbed.back = function () {
    if (typeof fcEmbed.onBack === "function") fcEmbed.onBack();
    else fcEmbed.post({ type: "close" });
  };
  window.fcEmbed.poll = function () {
    if (typeof fcEmbed.onPoll === "function") fcEmbed.onPoll();
  };
  // The app hands over what it already knows (the account's email, the phone's region) so the buyer
  // does not type it again. Only in embed mode; checkout.js checks each value and fills only empty fields.
  window.fcEmbed.prefillData = null;
  window.fcEmbed.onPrefill = null;
  window.fcEmbed.prefill = function (data) {
    if (!window.fcEmbed.on || !data || typeof data !== "object") return;
    window.fcEmbed.prefillData = data;
    if (typeof fcEmbed.onPrefill === "function") fcEmbed.onPrefill(data);
  };
})();