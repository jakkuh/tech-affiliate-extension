// AliExpress helpers: product-ID parsing, short-link resolution and the
// AliExpress Open Platform `aliexpress.affiliate.link.generate` call.
//
// Kept free of chrome.* APIs so it can be unit-tested under Node
// (see test/aliexpress.test.mjs). Only needs fetch + Web Crypto.
//
// API reference (verified against the official docs, Nov 2026):
//   - Request assembly + signing ("HTTP request sample"):
//     https://openservice.aliexpress.com/doc/doc.htm#/?docId=1385
//   - aliexpress.affiliate.link.generate:
//     https://openservice.aliexpress.com/doc/api.htm#/api?cid=21407&path=aliexpress.affiliate.link.generate&methodType=GET/POST
//
// Signing: sort every request parameter (including `method`, excluding
// `sign`) by name in ASCII order, concatenate name+value with no
// separators, HMAC-SHA256 the result keyed with the app secret, and
// upper-case the hex digest. The docs write this as "hex(sha256(...))",
// but only HMAC-SHA256 keyed with the secret reproduces their worked
// examples (asserted in the tests).

export const AE_API_ENDPOINT = "https://api-sg.aliexpress.com/sync";
export const AE_LINK_METHOD = "aliexpress.affiliate.link.generate";

// aliexpress.com / aliexpress.us plus any subdomain (www., m., es., fr.,
// de., pt., ja., ko., ru., it., nl., pl., he., ar., th., vi., tr., ...).
export const AE_HOST_RE = /^(?:[a-z0-9-]+\.)*aliexpress\.(?:com|us)$/i;

// Share/short-link hosts. They don't carry the product ID in the URL, so
// we follow their redirect to find it.
export const AE_SHORT_HOST_RE = /^(?:a|s\.click)\.aliexpress\.(?:com|us)$/i;

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

export function isAliExpressUrl(url) {
  return AE_HOST_RE.test(hostOf(url));
}

export function isShortLink(url) {
  return AE_SHORT_HOST_RE.test(hostOf(url));
}

// Path shapes that carry a product ID:
//   /item/1005006123456789.html            (desktop, every regional site)
//   /item/1005006123456789                 (rare, no .html)
//   /i/1005006123456789.html               (m.aliexpress.*)
//   /store/product/<slug>/<storeId>_<productId>.html   (legacy store URLs)
const PATH_PATTERNS = [
  /\/item\/(?:[^/]+\/)?(\d{6,})(?:\.html?)?(?:[/?#]|$)/i,
  /\/i\/(\d{6,})(?:\.html?)?(?:[/?#]|$)/i,
  /\/store\/product\/[^/]+\/\d+_(\d{6,})\.html?/i,
];

// Query params some mobile / app-share pages use instead of the path.
const ID_PARAMS = ["productId", "productIds", "itemId", "item_id", "objectId"];

// Params on redirect/share pages whose value is itself a product URL.
const NESTED_URL_PARAMS = ["redirectUrl", "url", "dl_target_url", "targetUrl", "target_url", "link"];

// Returns the numeric product ID as a string, or null.
// Only looks inside AliExpress URLs (so a random site with /item/123.html
// in a nested param doesn't count). Recurses into share-page redirect
// params, at most two levels deep.
export function extractProductId(url, depth = 0) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!AE_HOST_RE.test(u.hostname)) return null;

  for (const re of PATH_PATTERNS) {
    const m = re.exec(u.pathname);
    if (m) return m[1];
  }
  for (const k of ID_PARAMS) {
    const v = u.searchParams.get(k);
    const m = v && /^(\d{6,})(?:,|$)/.exec(v);
    if (m) return m[1];
  }
  if (depth < 2) {
    for (const k of NESTED_URL_PARAMS) {
      const v = u.searchParams.get(k);
      if (v && /^https?:/i.test(v)) {
        const id = extractProductId(v, depth + 1);
        if (id) return id;
      }
    }
  }
  return null;
}

export function canonicalProductUrl(productId) {
  return `https://www.aliexpress.com/item/${productId}.html`;
}

// Follow an a.aliexpress.com / s.click.aliexpress.com link's HTTP
// redirects and pull the product ID out of wherever it lands. If the
// chain ends on a JS-only interstitial we can't see through, return null
// and let the caller show a clear error.
export async function resolveShortLink(url, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(url, {
      redirect: "follow",
      credentials: "omit",
      signal: ctrl.signal,
    });
    return extractProductId(resp.url || "");
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---- signing ---------------------------------------------------------

export function signingString(params) {
  // ASCII order == UTF-16 code unit order for these (ASCII) names, which is
  // what the default Array#sort comparator does. Don't use localeCompare.
  return Object.keys(params)
    .filter((k) => k !== "sign" && params[k] != null)
    .sort()
    .map((k) => k + String(params[k]))
    .join("");
}

export async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

export async function signParams(params, appSecret) {
  return hmacSha256Hex(appSecret, signingString(params));
}

// Build the full, signed request for link.generate. `timestamp` is
// injectable for tests; the API rejects values >7200s from UTC "now".
export async function buildLinkGenerateRequest(
  { appKey, appSecret, trackingId, sourceUrl, timestamp = Date.now() },
) {
  const params = {
    method: AE_LINK_METHOD,
    app_key: appKey,
    timestamp: String(timestamp),
    sign_method: "sha256",
    promotion_link_type: "0", // 0 = normal link, standard commission
    source_values: sourceUrl,
    tracking_id: trackingId,
  };
  params.sign = await signParams(params, appSecret);
  return { endpoint: AE_API_ENDPOINT, body: new URLSearchParams(params) };
}

// ---- response parsing -------------------------------------------------

export class AliExpressApiError extends Error {}

// Extracts the promotion link or throws AliExpressApiError with the most
// specific message the API gave us.
//
// Success envelope (resp_result fields per the official API doc; the
// top-level key per the TOP gateway convention, also used by ae_sdk):
//   { aliexpress_affiliate_link_generate_response: { resp_result: {
//       resp_code: 200, resp_msg: "success",
//       result: { promotion_links: { promotion_link: [ { promotion_link,
//         source_value, message } ] }, total_result_count, tracking_id } } } }
// `promotion_links` may also be a bare array (simplified format).
// Gateway errors (bad sign, bad app key, expired timestamp, ...):
//   { error_response: { code, msg, sub_code, sub_msg, request_id } }
export function parseLinkGenerateResponse(data) {
  if (!data || typeof data !== "object") {
    throw new AliExpressApiError("AliExpress API returned an empty or non-JSON response.");
  }
  if (data.error_response) {
    const e = data.error_response;
    const detail = [e.code, e.msg, e.sub_code, e.sub_msg].filter(Boolean).join(" / ");
    throw new AliExpressApiError(`AliExpress API error: ${detail || "unknown error"}`);
  }

  const rr =
    data.aliexpress_affiliate_link_generate_response?.resp_result ?? data.resp_result;
  if (!rr) {
    throw new AliExpressApiError("AliExpress API response missing resp_result.");
  }
  if (rr.resp_code != null && Number(rr.resp_code) !== 200) {
    throw new AliExpressApiError(
      `AliExpress API: ${rr.resp_msg || "error"} (code ${rr.resp_code})`,
    );
  }

  let links = rr.result?.promotion_links;
  if (links && !Array.isArray(links)) links = links.promotion_link;
  if (links && !Array.isArray(links)) links = [links];
  const first = links?.[0];
  const link = first?.promotion_link;

  if (!link) {
    const why = first?.message || rr.resp_msg;
    throw new AliExpressApiError(
      "AliExpress didn't return an affiliate link for this product" +
        (why ? `: ${why}` : " (it may not be in the affiliate program)."),
    );
  }

  let parsed;
  try {
    parsed = new URL(link);
  } catch {
    throw new AliExpressApiError(`AliExpress returned an invalid link: ${link}`);
  }
  if (parsed.protocol !== "https:" || !/(?:^|\.)aliexpress\.(?:com|us)$/i.test(parsed.hostname)) {
    throw new AliExpressApiError(`AliExpress returned an unexpected link: ${link}`);
  }
  return link;
}

export async function generatePromotionLink(
  { appKey, appSecret, trackingId, sourceUrl },
  { fetchImpl = fetch, timeoutMs = 10000 } = {},
) {
  const { endpoint, body } = await buildLinkGenerateRequest({
    appKey,
    appSecret,
    trackingId,
    sourceUrl,
  });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let resp;
  try {
    resp = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body,
      credentials: "omit",
      signal: ctrl.signal,
    });
  } catch (err) {
    throw new AliExpressApiError(
      `AliExpress API request failed (${err?.name === "AbortError" ? "timeout" : err?.message || err}).`,
    );
  } finally {
    clearTimeout(timer);
  }
  const data = await resp.json().catch(() => null);
  if (!resp.ok && !data) {
    throw new AliExpressApiError(`AliExpress API HTTP ${resp.status}.`);
  }
  return parseLinkGenerateResponse(data);
}
