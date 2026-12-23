/* ConvertLab storefront runtime.
 *
 * Responsibilities:
 *   1. Mint a persistent visitorId (cookie, 1yr).
 *   2. Fetch the visitor's variant assignments from the app.
 *   3. Apply each variant's payload (product_page CSS/text tweaks,
 *      landing_page content swaps, cart messaging, etc.).
 *   4. Stamp the assignment into cart attributes so the orders/create
 *      webhook can attribute the purchase.
 *   5. Batch-send storefront events (page_view, add_to_cart, …).
 *
 * This script is intentionally dependency-free and small.
 *
 * Fail-safe: any error must fall back to the original storefront experience.
 */
(function () {
  "use strict";

  var cfgEl = document.getElementById("convertlab-config");
  if (!cfgEl) {
    console.warn("[ConvertLab] config <script> not found — the app embed is not enabled on this theme. Enable it in Online Store → Themes → Customize → App embeds → ConvertLab.");
    return;
  }
  var cfg;
  try { cfg = JSON.parse(cfgEl.textContent); } catch (_e) {
    console.warn("[ConvertLab] could not parse config JSON.");
    return;
  }
  if (!cfg || !cfg.shop || !cfg.endpoint) {
    console.warn("[ConvertLab] missing shop or endpoint in config. Set the API endpoint in the app embed settings.");
    return;
  }
  if (/REPLACE_WITH_APP_URL/.test(String(cfg.endpoint))) {
    console.warn("[ConvertLab] API endpoint is still the placeholder. Set it to your app URL in Online Store → Themes → Customize → App embeds → ConvertLab → 'ConvertLab API endpoint'.");
    return;
  }
  var API = String(cfg.endpoint).replace(/\/+$/, "");
  var SHOP = String(cfg.shop);
  // ngrok's free tunnel returns an HTML interstitial (with no CORS headers) for
  // browser requests unless this header is present. It's only needed for ngrok
  // dev tunnels; on a real deployed domain EXTRA_HEADERS stays empty so requests
  // remain "simple" (no CORS preflight) and nothing changes in production.
  var EXTRA_HEADERS = /\bngrok\b/i.test(API) ? { "ngrok-skip-browser-warning": "true" } : {};

  // -------- cookie & visitor id --------
  function getCookie(name) {
    var m = document.cookie.match(new RegExp("(^|; )" + name + "=([^;]+)"));
    return m ? decodeURIComponent(m[2]) : null;
  }
  function setCookie(name, value, days) {
    var d = new Date(); d.setTime(d.getTime() + days * 86400000);
    document.cookie = name + "=" + encodeURIComponent(value) + ";expires=" + d.toUTCString() + ";path=/;SameSite=Lax";
  }
  var visitorId = getCookie("_cl_v");
  var isNew = false;
  if (!visitorId) {
    isNew = true;
    visitorId = (crypto && crypto.randomUUID ? crypto.randomUUID() : (Date.now().toString(36) + Math.random().toString(36).slice(2)));
    setCookie("_cl_v", visitorId, 365);
  }
  var sessionId = sessionStorage.getItem("_cl_s");
  if (!sessionId) {
    sessionId = (crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36));
    try { sessionStorage.setItem("_cl_s", sessionId); } catch (_e) {}
  }

  // -------- device + utm --------
  function detectDevice() {
    var ua = navigator.userAgent || "";
    if (/iPad|Tablet/i.test(ua)) return "tablet";
    if (/Mobi|Android|iPhone/i.test(ua)) return "mobile";
    return "desktop";
  }
  var qs = new URLSearchParams(location.search);
  var utm = qs.get("utm_source") || "";
  var device = detectDevice();

  // -------- preview mode --------
  // When the merchant opens a preview link from the app, we persist the forced
  // variant in sessionStorage so navigation inside the preview keeps applying
  // it. Pass `cvt_preview_clear=1` to clear.
  //   ?cvt_preview_exp=<experimentId>&cvt_preview_var=<variantKey>  → force
  //   ?cvt_preview_clear=1                                          → clear
  function previewKey() { return "_cl_preview"; }
  if (qs.get("cvt_preview_clear") === "1") {
    try { sessionStorage.removeItem(previewKey()); } catch (_e) {}
  }
  var previewExp = qs.get("cvt_preview_exp");
  var previewVar = qs.get("cvt_preview_var");
  if (previewExp && previewVar) {
    try {
      sessionStorage.setItem(
        previewKey(),
        JSON.stringify({ exp: previewExp, variant: previewVar })
      );
    } catch (_e) {}
  }
  var previewForce = null;
  try {
    var raw = sessionStorage.getItem(previewKey());
    if (raw) previewForce = JSON.parse(raw);
  } catch (_e) {}

  // -------- assignment fetch --------
  var assignUrl = API + "/api/assign?shop=" + encodeURIComponent(SHOP) +
    "&v=" + encodeURIComponent(visitorId) +
    "&device=" + encodeURIComponent(device) +
    "&utm_source=" + encodeURIComponent(utm) +
    "&url=" + encodeURIComponent(location.href) +
    (isNew ? "&new=1" : "") +
    (previewForce ? "&preview_exp=" + encodeURIComponent(previewForce.exp) +
      "&preview_var=" + encodeURIComponent(previewForce.variant) : "");

  var assignments = [];
  window.__convertlab = window.__convertlab || {};
  window.__convertlab.visitorId = visitorId;

  // -------- apply variations --------
  // Each stacked test type (card id) has its own applier. A single variant can
  // have multiple of these configured — e.g. visual_editor + styles_js — and
  // all of them run for the same visitor, keyed off the same assignment.
  function applyVisualEditor(cfg) {
    if (!cfg) return;
    try {
      // New shape: an array of element edits captured in the Visual Editor,
      // each { selector, mode, text?, html?, hide? }.
      if (Array.isArray(cfg)) {
        cfg.forEach(function (ed) {
          if (!ed || !ed.selector) return;
          var nodes;
          try { nodes = document.querySelectorAll(ed.selector); } catch (_e) { return; }
          Array.prototype.forEach.call(nodes, function (el) {
            if (ed.hide) { el.style.setProperty("display", "none", "important"); return; }
            if (ed.html != null && ed.mode === "html") {
              try { el.outerHTML = ed.html; } catch (_e) {}
            } else if (ed.text != null) {
              el.textContent = ed.text;
            }
          });
        });
        return;
      }
      if (typeof cfg !== "object") return;
      // Legacy shape: headline/body/hideSelectors.
      if (cfg.headline != null && cfg.headlineSelector) {
        document.querySelectorAll(cfg.headlineSelector).forEach(function (el) {
          el.textContent = cfg.headline;
        });
      }
      if (cfg.body != null && cfg.bodySelector) {
        document.querySelectorAll(cfg.bodySelector).forEach(function (el) {
          el.textContent = cfg.body;
        });
      }
      if (cfg.hideSelectors && Array.isArray(cfg.hideSelectors)) {
        cfg.hideSelectors.forEach(function (sel) {
          document.querySelectorAll(sel).forEach(function (el) {
            el.style.display = "none";
          });
        });
      }
    } catch (_e) {}
  }
  function applyStylesJs(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    try {
      if (cfg.css) {
        var s = document.createElement("style");
        s.setAttribute("data-convertlab", "styles");
        s.textContent = String(cfg.css);
        document.head.appendChild(s);
      }
      if (cfg.js) {
        // Executed in a try/catch inside a fresh <script> so storefront keeps
        // rendering even if the snippet throws.
        var scr = document.createElement("script");
        scr.setAttribute("data-convertlab", "js");
        scr.textContent = "(function(){try{" + String(cfg.js) + "}catch(e){console.warn('[ConvertLab] variant JS error', e);}})();";
        document.head.appendChild(scr);
      }
    } catch (_e) {}
  }
  // Normalize a stored URL (absolute or relative) to something we can compare.
  function normalizeUrl(u) {
    if (!u) return "";
    try {
      var abs = /^https?:\/\//i.test(u) ? u : (location.origin + (u.charAt(0) === "/" ? "" : "/") + u);
      // Strip hash and the preview query params so matches are stable.
      var parsed = new URL(abs);
      parsed.searchParams.delete("cvt_preview_exp");
      parsed.searchParams.delete("cvt_preview_var");
      parsed.searchParams.delete("preview_theme_id");
      parsed.searchParams.delete("cvt_preview_clear");
      parsed.hash = "";
      return parsed.toString().replace(/\?$/, "");
    } catch (_e) {
      return u;
    }
  }

  function originMatches(rule, currentUrl) {
    var normOrigin = normalizeUrl(rule.origin || "");
    if (!normOrigin) return false;
    var mode = rule.matchMode || "exact";
    try {
      var curParsed = new URL(currentUrl);
      var curBare = curParsed.origin + curParsed.pathname;
      var origParsed = new URL(normOrigin);
      var origBare = origParsed.origin + origParsed.pathname;
      if (mode === "exact")    return curBare === origBare;
      if (mode === "contains") return curBare.indexOf(origBare) !== -1;
      if (mode === "ends")     return curBare.slice(-origBare.length) === origBare;
      if (mode === "regex") {
        try { return new RegExp(rule.origin).test(currentUrl); } catch (_e) { return false; }
      }
    } catch (_e) {}
    return false;
  }

  function applyUrlRedirect(cfg) {
    if (!cfg) return;
    // Accept either a single rule object or an array of rules.
    var rules = [];
    if (Array.isArray(cfg)) {
      rules = cfg;
    } else if (typeof cfg === "string") {
      // Legacy form — treat as a single always-apply redirect to this URL.
      rules = [{ origin: location.href, destination: cfg, matchMode: "exact", parameters: "every" }];
    } else if (typeof cfg === "object") {
      rules = [cfg];
    }
    if (!rules.length) return;

    for (var i = 0; i < rules.length; i++) {
      var rule = rules[i];
      if (!rule) continue;
      var dest = rule.destination || rule.url || "";
      if (!dest) continue;

      // Match the current URL against the rule's origin.
      if (!originMatches(rule, location.href)) continue;

      // "Redirect one time" — respect a per-visitor flag in localStorage.
      if (rule.parameters === "once") {
        var oncekey = "_cl_rdr_once_" + (rule.origin || "") + "->" + dest;
        try {
          if (localStorage.getItem(oncekey) === "1") continue;
          localStorage.setItem(oncekey, "1");
        } catch (_e) {}
      }

      try {
        var target;
        if (rule.redirectType === "replaceMatching" && !/^https?:\/\//i.test(dest)) {
          // Replace just the matching portion of the current URL with `dest`.
          var normOrigin = normalizeUrl(rule.origin);
          var curNorm = normalizeUrl(location.href);
          target = curNorm.replace(normOrigin, dest);
        } else {
          target = normalizeUrl(dest);
        }
        // Don't redirect-loop: only navigate if we're not already at the target.
        var curNoQs = location.href.replace(/[#?].*$/, "");
        var targetNoQs = target.replace(/[#?].*$/, "");
        if (curNoQs === targetNoQs) continue;
        // Second guard: sessionStorage per-session latch.
        if (sessionStorage.getItem("_cl_rdr") === target) continue;
        try { sessionStorage.setItem("_cl_rdr", target); } catch (_e) {}
        location.replace(target);
        return;
      } catch (_e) {}
    }
  }
  function applyTemplate(_cfg) {
    /* Handled in the <head> bootstrap (convertlab.liquid): it redirects the
       assigned variant to ?view=<suffix> before first paint so the alternate
       template renders without a flash. Nothing to do from the deferred
       script — in Preview/QA mode the app already builds the ?view URL. */
  }
  function hideShopifyPreviewBar() {
    // Shopify injects a bottom "Preview mode / Password protected / Hide bar"
    // bar whenever the URL carries ?preview_theme_id=. It's visible to staff
    // only, never to real shoppers, but during a theme test we don't want it
    // in screenshots or demos either. Inject CSS that hides every known
    // selector Shopify has used for the bar across versions.
    try {
      if (document.getElementById("cl-hide-preview-bar")) return;
      var css =
        "#preview-bar-iframe," +
        "#preview_bar_iframe," +
        "iframe[name='preview-bar-iframe']," +
        "iframe[id^='preview-bar-iframe']," +
        "iframe[src*='/preview-bar']," +
        "iframe[src*='preview_bar']," +
        "div.shopify-preview-bar," +
        "[data-shopify-pb]," +
        "[data-shopify-preview-bar]" +
        "{display:none!important;visibility:hidden!important;height:0!important;width:0!important;opacity:0!important;pointer-events:none!important;}";
      var style = document.createElement("style");
      style.id = "cl-hide-preview-bar";
      style.appendChild(document.createTextNode(css));
      (document.head || document.documentElement).appendChild(style);
    } catch (_e) {}
  }

  function writeThemeCookie(numeric) {
    // 24h cookie; read by the Liquid-rendered inline bootstrap on subsequent
    // page loads so the redirect fires BEFORE body renders — no flash.
    try {
      var exp = new Date(Date.now() + 24 * 60 * 60 * 1000).toUTCString();
      document.cookie =
        "_cl_theme=" + encodeURIComponent(numeric) +
        "; Path=/; Expires=" + exp + "; SameSite=Lax";
    } catch (_e) {}
  }

  function applyTheme(cfg) {
    // The themeId comes from the variant payload. It may be a plain numeric id,
    // or a Shopify GID like "gid://shopify/OnlineStoreTheme/139824824345".
    if (!cfg || !cfg.themeId) return false;
    var raw = String(cfg.themeId);
    var m = raw.match(/(\d+)$/);
    var numeric = m ? m[1] : "";
    if (!numeric) return false;
    try {
      // Hide the Shopify preview bar as soon as we know a theme test is live,
      // whether or not we need to navigate.
      hideShopifyPreviewBar();
      // Already on this theme? Nothing to do.
      var currentPreview = new URLSearchParams(location.search).get("preview_theme_id");
      if (currentPreview === numeric) {
        writeThemeCookie(numeric);
        return false;
      }
      // LOOP GUARD: if the Liquid bootstrap already detected that Shopify is
      // stripping preview_theme_id (non-staff visitor), don't try again this
      // session — we'd just ping-pong forever. Shopify platform doesn't allow
      // theme previews for real customers; we show the live theme instead.
      if (sessionStorage.getItem("_cl_strip_detected") === "1") {
        console.warn("[ConvertLab] preview_theme_id stripping detected — skipping theme redirect (Shopify limit for non-staff visitors)");
        return false;
      }
      // Cache the assignment in a cookie so the next page load can redirect
      // synchronously before the control theme paints.
      writeThemeCookie(numeric);
      var u = new URL(location.href);
      u.searchParams.set("preview_theme_id", numeric);
      console.log("[ConvertLab] applyTheme redirecting to:", u.toString());
      location.replace(u.toString());
      return true;
    } catch (e) {
      console.warn("[ConvertLab] applyTheme error:", e);
      return false;
    }
  }
  function applyPrice(_cfg)    { /* server-side only — price changes are enforced at checkout, not from JS */ }
  function applyShipping(_cfg) { /* server-side only — free-shipping thresholds are set via Shopify shipping config */ }

  var CARD_APPLIERS = {
    visual_editor: applyVisualEditor,
    styles_js: applyStylesJs,
    split_url: applyUrlRedirect,
    template_changes: applyTemplate,
    theme_change: applyTheme,
    price_test: applyPrice,
    shipping_rates: applyShipping,
  };

  // Legacy single-type payload — kept for experiments created before the
  // stacked model. New experiments store payload.testTypes.
  function applyLegacyPayload(payload) {
    if (!payload) return;
    if (payload.cssSelector && payload.textContent != null) {
      document.querySelectorAll(payload.cssSelector).forEach(function (el) {
        el.textContent = payload.textContent;
      });
    }
    if (payload.hideSelectors && Array.isArray(payload.hideSelectors)) {
      payload.hideSelectors.forEach(function (sel) {
        document.querySelectorAll(sel).forEach(function (el) {
          el.style.display = "none";
        });
      });
    }
    if (payload.css) {
      var s = document.createElement("style");
      s.textContent = String(payload.css);
      document.head.appendChild(s);
    }
  }

  // Resolve the themeId for the currently-assigned variant. The payload shape
  // depends on whether this visitor got the control variant (which receives
  // the full byGroup map) or a non-control variant (which receives just its
  // own slice).
  function resolveThemeConfig(themeChangeCfg, variantKey) {
    if (!themeChangeCfg) return null;
    if (themeChangeCfg.themeId) return { themeId: themeChangeCfg.themeId };
    if (themeChangeCfg.byGroup) {
      var slot = themeChangeCfg.byGroup[variantKey];
      if (slot && slot.themeId) return { themeId: slot.themeId };
    }
    return null;
  }

  function releaseHold() {
    // Reveal the page. The Liquid bootstrap added <html class="cl-hold"> on
    // first visit to prevent the control theme from flashing. We release the
    // hold once we've determined the page is safe to show (either no theme
    // test applies, or the theme redirect has fired and the new page is about
    // to replace this one — the browser will discard the current page anyway).
    try { document.documentElement.classList.remove("cl-hold"); } catch (_e) {}
  }

  function writeNoThemeCookie() {
    // Tell the Liquid bootstrap: "this visitor is NOT in a theme redirect
    // test — don't hold the page on the next visit, show live theme directly."
    // 24h TTL — matches the _cl_theme cookie TTL.
    try {
      var exp = new Date(Date.now() + 24 * 60 * 60 * 1000).toUTCString();
      document.cookie =
        "_cl_live=1; Path=/; Expires=" + exp + "; SameSite=Lax";
    } catch (_e) {}
  }

  function clearThemeCookie() {
    // If this visitor was previously in a theme variant but now isn't (test
    // ended, they moved to control, etc.), clear the stale cookie so the
    // bootstrap doesn't keep redirecting them.
    try {
      document.cookie =
        "_cl_theme=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax";
    } catch (_e) {}
  }

  function applyAll(list) {
    var hasThemeRedirect = false;  // are we about to navigate right now?
    var inThemeTest = false;        // is this visitor in a theme_change variant (non-control)?
    list.forEach(function (a) {
      var p = a && a.payload;
      if (p && typeof p === "object" && p.testTypes && typeof p.testTypes === "object") {
        // New stacked format: run every configured test type for this variant.
        // Redirects run LAST so the current page can still send its page_view
        // event before navigation (and so simultaneous CSS/JS tweaks apply
        // for the brief moment before redirect).
        var redirectCfg = null;
        Object.keys(p.testTypes).forEach(function (cardId) {
          var cfg = p.testTypes[cardId];
          if (cardId === "split_url") { redirectCfg = cfg; return; }
          if (cardId === "theme_change") {
            // CONTROL VARIANT NEVER REDIRECTS. The control group is, by
            // definition, the live theme — they're already looking at it.
            if (a.variantKey === "control") return;
            // This visitor IS in a theme test variant — remember that, so we
            // don't accidentally clear the cached cookie on pages where the
            // URL already has the right preview_theme_id.
            inThemeTest = true;
            // Figure out whether applyTheme will actually navigate. If it
            // will, we KEEP the body hidden so no flash sneaks in before the
            // redirect fires.
            var themeCfg = resolveThemeConfig(cfg, a.variantKey);
            if (themeCfg && themeCfg.themeId) {
              var raw = String(themeCfg.themeId);
              var m = raw.match(/(\d+)$/);
              var numeric = m ? m[1] : "";
              var currentPreview = new URLSearchParams(location.search).get("preview_theme_id");
              if (numeric && currentPreview !== numeric) {
                hasThemeRedirect = true;
              }
            }
            applyTheme(themeCfg);
            return;
          }
          var fn = CARD_APPLIERS[cardId];
          if (fn) fn(cfg);
        });
        if (redirectCfg != null) {
          // Defer so stamp + initial events get queued.
          setTimeout(function () { applyUrlRedirect(redirectCfg); }, 0);
        }
        return;
      }
      // Fall through: legacy single-type payload.
      applyLegacyPayload(p);
    });
    console.log("[ConvertLab] applyAll done. hasThemeRedirect=", hasThemeRedirect, "inThemeTest=", inThemeTest);
    if (hasThemeRedirect) {
      // A redirect is about to replace the page — keep the hold on; the new
      // page will come up already un-held. Safety net: if the redirect somehow
      // doesn't happen (blocked, error, etc.), release the hold after 800ms
      // so the visitor isn't stuck staring at a spinner forever.
      setTimeout(function () {
        if (document.documentElement.classList.contains("cl-hold")) {
          console.warn("[ConvertLab] redirect never fired — releasing hold as fallback");
          releaseHold();
        }
      }, 800);
      return;
    }
    if (inThemeTest) {
      // We're on the right theme already (URL matches). KEEP the cookie so
      // reloads can short-circuit via the synchronous bootstrap. Just reveal.
      console.log("[ConvertLab] on correct preview URL — releasing hold, keeping cookie");
      releaseHold();
      return;
    }
    // Visitor is not in a theme test (control, or no theme test at all).
    // Cache "safe to show live theme" so the next visit has no hold.
    console.log("[ConvertLab] no theme test for this visitor — clearing cookie, caching live");
    writeNoThemeCookie();
    clearThemeCookie();
    releaseHold();
  }

  // -------- cart attribution stamp --------
  function stampCart() {
    if (!assignments.length) return;
    var map = {};
    assignments.forEach(function (a) { map[a.experimentId] = a.variantId; });
    var payload = JSON.stringify({ visitorId: visitorId, assignments: map });
    fetch("/cart/update.js", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({ attributes: { _convertlab_a: payload } })
    }).catch(function () {});
  }

  // -------- event batching --------
  var queue = [];
  var flushTimer = null;
  function enqueue(kind, extra) {
    assignments.forEach(function (a) {
      queue.push(Object.assign({
        kind: kind,
        experimentId: a.experimentId,
        variantId: a.variantId
      }, extra || {}));
    });
    if (flushTimer) return;
    flushTimer = setTimeout(flush, 500);
  }
  function flush() {
    flushTimer = null;
    if (!queue.length) return;
    var batch = queue.splice(0, queue.length);
    var body = JSON.stringify({ shop: SHOP, visitorId: visitorId, sessionId: sessionId, events: batch });
    // Use fetch with keepalive (survives page unload like sendBeacon) and
    // credentials omitted. sendBeacon always sends cookies (credentials mode
    // "include"), which a wildcard CORS endpoint rejects cross-origin; fetch
    // lets us omit credentials and set the ngrok bypass header.
    fetch(API + "/api/event", {
      method: "POST",
      credentials: "omit",
      headers: Object.assign({ "Content-Type": "application/json" }, EXTRA_HEADERS),
      body: body,
      keepalive: true,
    }).catch(function () {});
  }
  window.addEventListener("pagehide", flush);
  window.addEventListener("beforeunload", flush);

  // -------- cart hooks (hijack Shopify cart ajax) --------
  function instrumentCart() {
    var origFetch = window.fetch;
    window.fetch = function (input, init) {
      try {
        var url = typeof input === "string" ? input : (input && input.url) || "";
        if (/\/cart\/add(\.js)?/.test(url)) {
          enqueue("add_to_cart", {});
        }
      } catch (_e) {}
      return origFetch.apply(this, arguments);
    };
  }

  // -------- page type detection --------
  function pageKind() {
    var p = location.pathname;
    if (/\/products\//.test(p)) return "product_view";
    if (/\/cart/.test(p)) return "cart_view";
    if (/\/checkout/.test(p)) return "checkout_start";
    return "page_view";
  }

  // -------- bootstrap --------
  // Reuse the assignment fetch started by the Liquid inline <head> script
  // (window.__clAssignPromise). It kicks off before HTML body parses, so by
  // the time we get here, it's usually already resolved — eliminating the
  // network wait between hold-start and applyTheme-redirect.
  var inflight = (typeof window !== "undefined" && window.__clAssignPromise)
    ? window.__clAssignPromise
    : fetch(assignUrl, { credentials: "omit", headers: EXTRA_HEADERS })
        .then(function (r) { return r.ok ? r.json() : { assignments: [] }; });
  inflight
    .then(function (data) {
      console.log("[ConvertLab] assignment response:", data);
      assignments = data.assignments || [];
      window.__convertlab.assignments = assignments;
      if (assignments.length) {
        console.log("[ConvertLab] applying assignments:", assignments);
        // Always apply the visual changes so the merchant can QA.
        applyAll(assignments);
        // In preview mode we must NOT stamp the cart or send events: the forced
        // variant is not a persisted assignment, so a merchant QA purchase (or
        // any preview activity) must never reach real experiment analytics.
        // Attribution is also guarded server-side, but this stops the stamp at
        // the source.
        if (!previewForce) {
          stampCart();
          instrumentCart();
          enqueue(pageKind(), {});
        }
      } else {
        // No assignments → visitor is not in any test. Cache the decision so
        // the next visit shows the live theme directly, without a loader.
        writeNoThemeCookie();
        clearThemeCookie();
        releaseHold();
      }
    })
    .catch(function (err) {
      console.warn("[ConvertLab] assignment fetch failed for", assignUrl, "—", (err && err.message) ? err.message : err, "— check the endpoint URL is correct and reachable (HTTPS, CORS, tunnel up).");
      // Never let a network failure blank the page.
      releaseHold();
    });
})();

/* ------------------------------------------------------------------
 * Visual Editor overlay.
 *
 * When the storefront is loaded inside the ConvertLab admin's Visual Editor
 * iframe, the parent appends ?cl_editor=1 to the URL (and optionally
 * &cl_editor_mode=select|navigate). This script:
 *   - highlights elements on hover in "select" mode
 *   - on click, posts the clicked element's selector + text + outerHTML
 *     back to the parent (admin) via postMessage so the sidebar can show
 *     the edit panel pre-filled with the real content
 *   - listens for set_mode messages so the toolbar can toggle without a reload
 * Self-contained, so it only runs when the URL param is present.
 * ------------------------------------------------------------------ */
(function () {
  try {
    var params = new URLSearchParams(location.search);
    if (params.get("cl_editor") !== "1") return;
    var currentMode = params.get("cl_editor_mode") || "navigate";

    var HIGHLIGHT_STYLE = (
      "outline: 2px solid #22c55e !important;" +
      "outline-offset: 2px !important;" +
      "cursor: pointer !important;"
    );
    var SELECT_BORDER = (
      "outline: 3px solid #22c55e !important;" +
      "outline-offset: 2px !important;"
    );
    var hovered = null;
    var selected = null;

    function cssSelectorFor(el) {
      if (!el || el === document.body) return "body";
      if (el.id) return "#" + CSS.escape(el.id);
      var parts = [];
      var n = el;
      while (n && n.nodeType === 1 && n !== document.body && parts.length < 5) {
        var part = n.tagName.toLowerCase();
        if (n.classList && n.classList.length) {
          part += "." + Array.prototype.slice.call(n.classList).slice(0, 2).map(CSS.escape).join(".");
        }
        var siblings = n.parentNode ? Array.prototype.filter.call(
          n.parentNode.children, function (c) { return c.tagName === n.tagName; }) : [];
        if (siblings.length > 1) {
          part += ":nth-of-type(" + (siblings.indexOf(n) + 1) + ")";
        }
        parts.unshift(part);
        n = n.parentNode;
      }
      return parts.join(" > ");
    }

    function clearHover() {
      if (hovered && hovered !== selected) {
        hovered.style.cssText = hovered.getAttribute("data-cl-prev-style") || "";
        hovered.removeAttribute("data-cl-prev-style");
      }
      hovered = null;
    }
    function onOver(e) {
      if (currentMode !== "select") return;
      var t = e.target;
      if (!t || t === selected) return;
      clearHover();
      hovered = t;
      t.setAttribute("data-cl-prev-style", t.getAttribute("style") || "");
      t.style.cssText = (t.getAttribute("style") || "") + ";" + HIGHLIGHT_STYLE;
    }
    function onOut(e) {
      if (currentMode !== "select") return;
      if (e.target === hovered) clearHover();
    }
    function onClick(e) {
      if (currentMode !== "select") return;
      e.preventDefault();
      e.stopPropagation();
      var t = e.target;
      if (selected && selected !== t) {
        selected.style.cssText = selected.getAttribute("data-cl-prev-style") || "";
        selected.removeAttribute("data-cl-prev-style");
      }
      selected = t;
      clearHover();
      t.setAttribute("data-cl-prev-style", t.getAttribute("style") || "");
      t.style.cssText = (t.getAttribute("style") || "") + ";" + SELECT_BORDER;
      try {
        window.parent.postMessage({
          source: "convertlab-editor",
          type: "element_selected",
          selector: cssSelectorFor(t),
          text: t.textContent || "",
          html: t.outerHTML || "",
        }, "*");
      } catch (_e) {}
    }

    document.addEventListener("mouseover", onOver, true);
    document.addEventListener("mouseout", onOut, true);
    document.addEventListener("click", onClick, true);

    window.addEventListener("message", function (e) {
      var d = e && e.data;
      if (!d || d.source !== "convertlab-admin") return;
      if (d.type === "set_mode") {
        currentMode = String(d.mode || "navigate");
        if (currentMode !== "select") clearHover();
      }
    });
  } catch (_e) {}
})();
