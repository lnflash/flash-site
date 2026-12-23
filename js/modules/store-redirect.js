/*
 * /app/?go sends a phone straight to its app store. The address is printed as
 * a QR code on Flash Cards and written to their NFC chips, so it must keep
 * working: do not rename the "go" parameter.
 *
 * iPhone and iPad go to the App Store, Android to Google Play, using the same
 * links as the buttons on this page. Anything else, and any error, leaves the
 * visitor on this page, where both buttons are. /app/ without "go" never
 * redirects.
 *
 * Before leaving, "go" is dropped from this page's own history entry and a
 * second entry is added for the store to replace. Going back or reloading
 * then shows this page and does not bounce to the store again. Without the
 * second entry the browser would replace this page, because a redirect made
 * while a page is still loading adds no history entry of its own.
 */
(function () {
  "use strict";

  try {
    var params = new URLSearchParams(window.location.search);
    if (!params.has("go")) return;

    var row = { ios: ".gx-row--ios", android: ".gx-row--and" }[
      document.documentElement.getAttribute("data-gx-os")
    ];
    var link = row && document.querySelector("#flash " + row + " a.gx-store");
    if (!link || link.protocol !== "https:") return;

    params.delete("go");
    var rest = params.toString();
    var here = window.location.pathname + (rest ? "?" + rest : "") + window.location.hash;
    window.history.replaceState(null, "", here);
    window.history.pushState(null, "", here);
    window.location.replace(link.href);
  } catch (e) {
    /* Stay on the page: both store buttons are on it. */
  }
})();
