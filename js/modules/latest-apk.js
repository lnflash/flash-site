/*
 * Keeps the "Android file" link on /app/ pointing at the newest Android
 * release on GitHub, so a new app release needs no edit to this page.
 *
 * The link in the HTML is the fallback: if GitHub can't be reached, rate
 * limits us (60 unauthenticated requests per hour per IP), or returns
 * nothing usable, the hard-coded release stays in place.
 */
(function () {
  "use strict";

  var REPO = "lnflash/flash-mobile";
  var ASSET = "app-universal-release.apk";
  var DOWNLOAD_PREFIX = "https://github.com/" + REPO + "/releases/download/android/v";
  var CACHE_KEY = "flash-latest-apk-v1";
  var CACHE_MS = 60 * 60 * 1000;

  function versionParts(tag) {
    var m = /^android\/v(\d+)\.(\d+)\.(\d+)$/.exec(tag || "");
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  }

  function newer(a, b) {
    for (var i = 0; i < 3; i++) {
      if (a[i] !== b[i]) return a[i] > b[i];
    }
    return false;
  }

  // Newest published (not draft, not pre-release) android/vX.Y.Z release that
  // carries the universal APK. Only a download URL on this repo's releases is
  // accepted, so the API response can never point the link anywhere else.
  function pickLatest(releases) {
    var best = null;
    (releases || []).forEach(function (r) {
      if (!r || r.draft || r.prerelease) return;
      var parts = versionParts(r.tag_name);
      if (!parts) return;
      var asset = (r.assets || []).filter(function (a) {
        return a && a.name === ASSET;
      })[0];
      if (!asset || typeof asset.browser_download_url !== "string") return;
      var version = parts.join(".");
      if (asset.browser_download_url !== DOWNLOAD_PREFIX + version + "/" + ASSET) return;
      if (!best || newer(parts, best.parts)) {
        best = { parts: parts, version: version, url: asset.browser_download_url };
      }
    });
    return best && { version: best.version, url: best.url };
  }

  function apply(link, latest) {
    if (!latest) return;
    var m = /\/releases\/download\/(android\/v\d+\.\d+\.\d+)\//.exec(link.getAttribute("href") || "");
    var current = m ? versionParts(m[1]) : null;
    var next = versionParts("android/v" + latest.version);
    // Never move the link backwards (a stale cache or an odd API answer).
    if (current && next && !newer(next, current)) return;
    link.setAttribute("href", latest.url);
    var label = link.querySelector("[data-latest-apk-version]");
    if (label) label.textContent = "Version " + latest.version + ", straight from us";
  }

  function readCache() {
    try {
      var c = JSON.parse(sessionStorage.getItem(CACHE_KEY) || "null");
      if (c && Date.now() - c.at < CACHE_MS && c.latest) return c.latest;
    } catch (e) {}
    return null;
  }

  function writeCache(latest) {
    try {
      sessionStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), latest: latest }));
    } catch (e) {}
  }

  function run() {
    var link = document.querySelector("a[data-latest-apk]");
    if (!link || typeof fetch !== "function") return;
    var cached = readCache();
    if (cached) return apply(link, cached);
    fetch("https://api.github.com/repos/" + REPO + "/releases?per_page=30", {
      headers: { Accept: "application/vnd.github+json" },
    })
      .then(function (res) {
        return res.ok ? res.json() : null;
      })
      .then(function (releases) {
        var latest = pickLatest(releases);
        if (latest) {
          writeCache(latest);
          apply(link, latest);
        }
      })
      .catch(function () {});
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { pickLatest: pickLatest, versionParts: versionParts, newer: newer };
    return;
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", run);
  } else {
    run();
  }
})();
