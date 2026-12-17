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

  /* Order 02 adds the app bridge functions to this object. */
  window.fcEmbed = { on: on, theme: theme };
})();