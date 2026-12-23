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
 * Before leaving, "go" is dropped from this page's own history entry, so going
 * back or reloading shows this page and does not bounce to the store again.
 *
 * Android opens the Play Store app through an intent link. That leaves this
 * page in the browser behind it, and a browser that can't open the app loads
 * this page instead. The plain Google Play link is not enough: when it loads
 * as a web page, Chrome skips this page on Back, because nobody tapped on it.
 * Web views inside other apps can't follow intent links, so they get the plain
 * link.
 *
 * With a plain link, a second history entry is added for the store to replace.
 * Otherwise the store would replace this page, because a redirect made while a
 * page is still loading adds no history entry of its own.
 */
(function () {
  "use strict";

  try {
    var params = new URLSearchParams(window.location.search);
    if (!params.has("go")) return;

    var os = document.documentElement.getAttribute("data-gx-os");
    var row = { ios: ".gx-row--ios", android: ".gx-row--and" }[os];
    var link = row && document.querySelector("#flash " + row + " a.gx-store");
    if (!link || link.protocol !== "https:") return;

    params.delete("go");
    var rest = params.toString();
    var here = window.location.pathname + (rest ? "?" + rest : "") + window.location.hash;
    window.history.replaceState(null, "", here);

    var app = os === "android" && !/; wv\)/.test(navigator.userAgent) &&
      new URL(link.href).searchParams.get("id");
    if (app) {
      window.location.href = "intent://details?id=" + encodeURIComponent(app) +
        "#Intent;scheme=market;package=com.android.vending;S.browser_fallback_url=" +
        encodeURIComponent(window.location.origin + here) + ";end";
      return;
    }

    window.history.pushState(null, "", here);
    window.location.replace(link.href);
  } catch (e) {
    /* Stay on the page: both store buttons are on it. */
  }
})();
