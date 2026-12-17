/* Flash app embed mode: ?embed=flash, with the app's light/dark theme.
   Loaded first in <head> so the page never paints the site chrome or the
   wrong theme. Plain ES5, no dependencies. */
(function () {
  "use strict";

  var on = false;
  var theme = "";
  var params = null;
  var queryEmbed = null;
  var queryTheme = null;
  var stored = null;

  try {
    params = new URLSearchParams(window.location.search);
  } catch (e) {
    params = null;
  }
  if (params) {
    queryEmbed = params.get("embed");
    queryTheme = params.get("theme");
  }

  if (queryEmbed === "flash") {
    on = true;
    try {
      sessionStorage.setItem("fcEmbed", "flash");
    } catch (e) {}
  } else {
    try {
      if (sessionStorage.getItem("fcEmbed") === "flash") on = true;
    } catch (e) {}
  }

  if (queryTheme === "light" || queryTheme === "dark") {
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
})();