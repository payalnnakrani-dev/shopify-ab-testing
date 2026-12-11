import type { LoaderFunctionArgs } from "@remix-run/node";
import { verifyShopSig } from "../utils/preview-proxy.server";

/**
 * Storefront preview proxy for the Visual Editor.
 *
 * Shopify serves every storefront page with `X-Frame-Options: DENY` and
 * `content-security-policy: … frame-ancestors 'none' …`, so the storefront can
 * no longer be embedded directly in the editor's iframe ("refused to connect").
 *
 * This route fetches the storefront on the server (where those browser-enforced
 * framing headers don't apply), strips the framing restrictions, rewrites the
 * HTML so relative assets still resolve, re-serves it from our own origin, and
 * reroutes in-editor link clicks back through the proxy so navigation keeps
 * working. The theme app-embed inspector (convertlab.js) runs unchanged because
 * `cl_editor=1`/`cl_editor_mode` stay on the iframe URL.
 *
 * Resource route (loader only) — URL: /preview-proxy
 */

const SHOP_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function errorPage(message: string, status: number): Response {
  const html =
    `<!doctype html><html><head><meta charset="utf-8"></head>` +
    `<body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;padding:32px;color:#4b5563;line-height:1.5">` +
    `<div style="max-width:420px;margin:40px auto;text-align:center">` +
    `<div style="font-size:15px;font-weight:600;color:#111827;margin-bottom:8px">Couldn't load the storefront preview</div>` +
    `<div style="font-size:13px">${escapeHtml(message)}</div>` +
    `</div></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "frame-ancestors 'self' https://admin.shopify.com https://*.myshopify.com;",
    },
  });
}

// Element inspector injected into the proxied preview (editor mode only), so
// "Select" works even when the ConvertLab theme app-embed isn't enabled on the
// storefront. Mirrors the inspector in extensions/convertlab-theme/assets/
// convertlab.js: hover-highlight in select mode, click posts the element's
// selector/text/html to the admin, and it listens for set_mode toggles.
const INSPECTOR_SCRIPT = `
(function(){
  if (window.__CL_INSPECTOR_ACTIVE__) return; // don't double up with the app-embed
  window.__CL_INSPECTOR_ACTIVE__ = true;
  var CFG = window.__CL_PROXY__ || {};
  var currentMode = CFG.mode || "navigate";
  var HIGHLIGHT_STYLE = "outline: 2px solid #22c55e !important;outline-offset: 2px !important;cursor: pointer !important;";
  var SELECT_BORDER = "outline: 3px solid #22c55e !important;outline-offset: 2px !important;";
  var hovered = null, selected = null;
  function cssSelectorFor(el){
    if (!el || el === document.body) return "body";
    if (el.id) return "#" + CSS.escape(el.id);
    var parts = [], n = el;
    while (n && n.nodeType === 1 && n !== document.body && parts.length < 5) {
      var part = n.tagName.toLowerCase();
      if (n.classList && n.classList.length) {
        part += "." + Array.prototype.slice.call(n.classList).slice(0,2).map(CSS.escape).join(".");
      }
      var sib = n.parentNode ? Array.prototype.filter.call(n.parentNode.children, function(c){ return c.tagName === n.tagName; }) : [];
      if (sib.length > 1) part += ":nth-of-type(" + (sib.indexOf(n)+1) + ")";
      parts.unshift(part);
      n = n.parentNode;
    }
    return parts.join(" > ");
  }
  // Floating "Click to edit" hint that follows the hovered element.
  var tip = null;
  function ensureTip(){
    if (tip) return tip;
    tip = document.createElement("div");
    tip.setAttribute("data-cl-tip", "1");
    tip.style.cssText = "position:fixed;z-index:2147483647;background:#111827;color:#fff;" +
      "font:600 11px/1.4 -apple-system,Segoe UI,Roboto,sans-serif;padding:3px 8px;border-radius:6px;" +
      "pointer-events:none;box-shadow:0 2px 8px rgba(0,0,0,0.25);white-space:nowrap;display:none;";
    tip.textContent = "\\u270F\\uFE0F Click to edit";
    (document.body || document.documentElement).appendChild(tip);
    return tip;
  }
  function showTip(el){
    var tp = ensureTip();
    var r = el.getBoundingClientRect();
    tp.style.display = "block";
    var top = r.top - 24;
    if (top < 2) top = (r.top + 4);
    tp.style.top = top + "px";
    tp.style.left = Math.max(2, r.left) + "px";
  }
  function hideTip(){ if (tip) tip.style.display = "none"; }
  var hoveredSrc = null; // the actual event target (may be an overlay above the hovered element)
  function clearHover(){
    if (hovered && hovered !== selected) {
      hovered.style.cssText = hovered.getAttribute("data-cl-prev-style") || "";
      hovered.removeAttribute("data-cl-prev-style");
    }
    hovered = null;
    hoveredSrc = null;
    hideTip();
  }
  function onOver(e){
    if (currentMode !== "select") return;
    var t = pickTarget(e);
    if (!t || t === selected || t === hovered) return;
    clearHover();
    hovered = t;
    hoveredSrc = e.target;
    t.setAttribute("data-cl-prev-style", t.getAttribute("style") || "");
    t.style.cssText = (t.getAttribute("style") || "") + ";" + HIGHLIGHT_STYLE;
    showTip(t);
  }
  function onOut(e){ if (currentMode === "select" && e.target === hoveredSrc) clearHover(); }
  // The topmost element under the cursor can be an empty overlay (common on hero
  // banners). If it has no text, look through the stack at that point for the
  // first element that actually carries text, so edits target the real content.
  function pickTarget(e){
    var t = e.target;
    if (!t) return t;
    if ((t.textContent || "").trim()) return t;
    try {
      var stack = document.elementsFromPoint(e.clientX, e.clientY);
      for (var i = 0; i < stack.length; i++) {
        var el = stack[i];
        if (el === t) continue;
        if (el.getAttribute && el.getAttribute("data-cl-tip")) continue;
        if (el === document.documentElement || el === document.body) continue;
        if ((el.textContent || "").trim()) return el;
      }
    } catch(_e){}
    return t;
  }
  function onClick(e){
    if (currentMode !== "select") return;
    e.preventDefault(); e.stopPropagation();
    var t = pickTarget(e);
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
        // Collapse the HTML's indentation/newlines so the edit box shows clean text.
        text: (t.textContent || "").replace(/\\s+/g, " ").trim(),
        html: t.outerHTML || "",
      }, "*");
    } catch(_e) {}
  }
  function applyEdit(ed){
    if (!ed || !ed.selector) return;
    var nodes;
    try { nodes = document.querySelectorAll(ed.selector); } catch(_e){ return; }
    Array.prototype.forEach.call(nodes, function(el){
      if (ed.hide) { el.style.setProperty("display", "none", "important"); return; }
      el.style.removeProperty("display"); // un-hide if it was hidden
      if (ed.html != null && ed.mode === "html") {
        try { el.outerHTML = ed.html; } catch(_e){}
      } else if (ed.text != null) {
        el.textContent = ed.text;
      }
    });
  }
  document.addEventListener("mouseover", onOver, true);
  document.addEventListener("mouseout", onOut, true);
  document.addEventListener("click", onClick, true);
  window.addEventListener("message", function(e){
    var d = e && e.data;
    if (!d || d.source !== "convertlab-admin") return;
    if (d.type === "set_mode") {
      currentMode = String(d.mode || "navigate");
      if (currentMode !== "select") clearHover();
    } else if (d.type === "apply_edit") {
      applyEdit(d.edit);
    } else if (d.type === "apply_edits" && Array.isArray(d.edits)) {
      d.edits.forEach(applyEdit);
    }
  });
  // Tell the admin we're ready so it can replay this variant's saved edits.
  try { window.parent.postMessage({ source: "convertlab-editor", type: "ready" }, "*"); } catch(_e){}
})();
`;

// Injected into the proxied page so link clicks in "navigate" mode reload the
// iframe through the proxy instead of hitting the real (un-frameable) storefront.
const NAV_SCRIPT = `
(function(){
  var CFG = window.__CL_PROXY__;
  if (!CFG) return;
  var mode = CFG.mode || "navigate";
  // Real app origin — NOT affected by the injected <base>, unlike document.baseURI.
  // We must navigate with an absolute URL so "/preview-proxy" resolves to our
  // app and not to the storefront origin that <base> points at.
  var ORIGIN = location.origin;
  window.addEventListener("message", function(e){
    var d = e && e.data;
    if (d && d.source === "convertlab-admin" && d.type === "set_mode") {
      mode = String(d.mode || "navigate");
    }
  });
  function proxyUrl(pathAndSearch){
    return ORIGIN + CFG.base
      + "?shop=" + encodeURIComponent(CFG.shop)
      + "&sig=" + encodeURIComponent(CFG.sig)
      + (CFG.theme ? "&theme=" + encodeURIComponent(CFG.theme) : "")
      + "&cl_editor=1&cl_editor_mode=" + encodeURIComponent(mode)
      + "&path=" + encodeURIComponent(pathAndSearch);
  }
  document.addEventListener("click", function(e){
    if (mode === "select") return; // inspector (convertlab.js) owns clicks here
    var el = e.target;
    var a = el && el.closest ? el.closest("a[href]") : null;
    if (!a) return;
    var raw = a.getAttribute("href") || "";
    if (!raw || raw.charAt(0) === "#" || /^(mailto:|tel:|javascript:)/i.test(raw)) return;
    if (a.target && a.target !== "" && a.target !== "_self") return;
    var dest;
    try { dest = new URL(a.href, location.href); } catch(_e){ return; }
    if (dest.origin !== CFG.finalOrigin) return; // leave external links alone
    e.preventDefault();
    window.location.href = proxyUrl(dest.pathname + dest.search);
  }, true);
})();
`;

function rewriteHtml(
  html: string,
  opts: {
    finalOrigin: string;
    shop: string;
    theme: string;
    sig: string;
    editor: boolean;
    mode: string;
  },
): string {
  // Remove any meta-tag CSP / X-Frame-Options so they can't re-impose framing
  // limits after we've stripped the HTTP headers.
  html = html.replace(
    /<meta[^>]+http-equiv\s*=\s*["']?(content-security-policy|x-frame-options)["']?[^>]*>/gi,
    "",
  );

  // <base> first, so relative assets/links resolve against the real storefront.
  let inject = `<base href="${opts.finalOrigin}/">`;

  if (opts.editor) {
    const cfg = {
      base: "/preview-proxy",
      shop: opts.shop,
      sig: opts.sig,
      theme: opts.theme || "",
      mode: opts.mode,
      finalOrigin: opts.finalOrigin,
    };
    inject +=
      `<script>window.__CL_PROXY__=` +
      JSON.stringify(cfg).replace(/</g, "\\u003c") +
      `;</script>`;
    inject += `<script>${INSPECTOR_SCRIPT}</script>`;
    inject += `<script>${NAV_SCRIPT}</script>`;
  }

  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/(<head[^>]*>)/i, `$1${inject}`);
  }
  return inject + html;
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  const shop = (url.searchParams.get("shop") || "").toLowerCase();
  const sig = url.searchParams.get("sig") || "";
  const rawPath = url.searchParams.get("path") || "/";
  const theme = url.searchParams.get("theme") || "";
  const editor = url.searchParams.get("cl_editor") === "1";
  const mode = url.searchParams.get("cl_editor_mode") || "navigate";

  if (!SHOP_RE.test(shop)) return errorPage("Invalid shop.", 400);
  if (!verifyShopSig(shop, sig)) return errorPage("Preview link expired. Reopen the editor.", 403);

  // Pin the fetch to the shop host (SSRF guard): resolve the requested path
  // against the shop origin and reject anything that escapes it.
  let target: URL;
  try {
    target = new URL(rawPath, `https://${shop}`);
  } catch {
    return errorPage("Invalid path.", 400);
  }
  if (target.hostname !== shop) return errorPage("Invalid path.", 400);

  if (theme && /^\d+$/.test(theme)) target.searchParams.set("preview_theme_id", theme);
  target.searchParams.set("_fd", "0"); // don't force-redirect to primary domain
  target.searchParams.set("pb", "0"); // hide the storefront password preview bar

  let upstream: Response;
  try {
    upstream = await fetch(target.toString(), {
      redirect: "follow",
      headers: {
        "User-Agent":
          request.headers.get("user-agent") || "Mozilla/5.0 (ConvertLab Preview)",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": request.headers.get("accept-language") || "en-US,en;q=0.9",
      },
    });
  } catch (err) {
    return errorPage(err instanceof Error ? err.message : String(err), 502);
  }

  const ctype = upstream.headers.get("content-type") || "";

  // Non-HTML responses (assets reached via the <base>, JSON, redirects) are
  // passed straight through without rewriting.
  if (!ctype.includes("text/html")) {
    const buf = await upstream.arrayBuffer();
    return new Response(buf, {
      status: upstream.status,
      headers: {
        "Content-Type": ctype || "application/octet-stream",
        "Cache-Control": "no-store",
      },
    });
  }

  let html = await upstream.text();
  const finalOrigin = new URL(upstream.url).origin;

  html = rewriteHtml(html, { finalOrigin, shop, theme, sig, editor, mode });

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      // Intentionally no X-Frame-Options; allow framing by the admin editor.
      "Content-Security-Policy":
        "frame-ancestors 'self' https://admin.shopify.com https://*.myshopify.com;",
    },
  });
};
