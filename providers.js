// Provider registry. Each provider declares:
//   id            -> stable identifier; also used as the Shlink tag default.
//   label         -> human-readable, shown in notifications + options UI;
//                    also prefixes the Shlink title (e.g. "Amazon: ...").
//   matches(url)  -> true when this provider handles the given URL.
//   buildLongUrl(url, cfg) -> the URL we hand to Shlink as longUrl. Throws
//                             on missing config so the user gets a useful error.
//                             May be async (AliExpress calls its API here);
//                             throw ProviderError for non-config failures.
//   shlinkTag(cfg) -> tag applied to the Shlink record (defaults to id).
//   cleanTitle(rawTitle, url) -> (optional) strip site-suffix junk from
//                                the active tab's `<title>` so only the
//                                product name remains. Receives the raw
//                                tab title; returns the cleaned string
//                                (or empty string to skip).
//   shlinkOptions(cfg) -> (optional) extra fields merged into the Shlink
//                         POST body. Used by eBay to force a custom slug
//                         that ends in `-ebay`. Called fresh on every
//                         retry so collisions can be regenerated.
//   defaults      -> per-provider default config used by the options page.
//
// Add a new provider here, add its host pattern to manifest.json's
// host_permissions, and that's it -- background.js doesn't need to know.

import { suffixedSlug } from "./slug.js";
import {
  isAliExpressUrl,
  isShortLink as isAliExpressShortLink,
  extractProductId as aliexpressProductId,
  canonicalProductUrl as aliexpressCanonicalUrl,
  resolveShortLink as resolveAliExpressShortLink,
  generatePromotionLink as aliexpressPromotionLink,
} from "./aliexpress.js";

// Thrown by async buildLongUrl() when the provider is configured but the
// remote step failed (e.g. AliExpress says the product isn't in the
// affiliate program). background.js shows `title` and doesn't open the
// Options page, since there's nothing to fix there.
export class ProviderError extends Error {
  constructor(title, message) {
    super(message);
    this.title = title;
    this.openOptions = false;
  }
}

const AMAZON_HOST_RE =
  /^(?:[a-z0-9-]+\.)*amazon\.(?:com|co\.uk|de|fr|it|es|ca|co\.jp|in|com\.au|com\.br|com\.mx|com\.be|nl|se|pl|sg|ie|com\.tr|ae|sa|eg)$/i;

// Stores the geo wrapper has affiliate tags for (its `countries` config).
// Links minted from any other Amazon store would be rejected by the wrapper
// (HTTP 400), so we refuse them up front. Keep in sync with config.php.
const AMAZON_WRAPPER_TLDS = new Set([
  "com", "co.uk", "de", "fr", "it", "es", "ca", "co.jp", "se",
  "com.au", "sg", "com.be", "nl", "pl", "ie",
]);

function amazonTld(url) {
  const m = /amazon\.([a-z.]+)$/i.exec(hostOf(url));
  return m ? m[1].toLowerCase() : "";
}

const UBIQUITI_HOST_RE = /^(?:[a-z0-9-]+\.)?store\.ui\.com$/i;

// eBay Partner Network rotation IDs (`mkrid`) per regional storefront.
// Sourced from EPN's link generator; fall back to the US rotation when a
// locale isn't listed. Keep keys lowercase, longest-suffix order.
const EBAY_TLD_MKRID = {
  "ebay.com":     "711-53200-19255-0",
  "ebay.co.uk":   "710-53481-19255-0",
  "ebay.de":      "707-53477-19255-0",
  "ebay.fr":      "709-53476-19255-0",
  "ebay.it":      "724-53478-19255-0",
  "ebay.es":      "1185-53479-19255-0",
  "ebay.com.au":  "705-53470-19255-0",
  "ebay.ca":      "706-53473-19255-0",
  "ebay.at":      "5221-53469-19255-0",
  "ebay.be":      "1553-53471-19255-0",
  "ebay.ch":      "5222-53480-19255-0",
  "ebay.ie":      "5282-53468-19255-0",
  "ebay.nl":      "1346-53482-19255-0",
  "ebay.pl":      "4496-53469-19255-0",
};

const EBAY_HOST_RE = new RegExp(
  "^(?:[a-z0-9-]+\\.)*ebay\\.(?:" +
    Object.keys(EBAY_TLD_MKRID)
      .map((d) => d.replace(/^ebay\./, "").replace(/\./g, "\\."))
      .join("|") +
    ")$",
  "i",
);

function ebayMkridFor(host) {
  host = host.toLowerCase();
  for (const tld of Object.keys(EBAY_TLD_MKRID)) {
    if (host === tld || host.endsWith("." + tld)) {
      return EBAY_TLD_MKRID[tld];
    }
  }
  return EBAY_TLD_MKRID["ebay.com"];
}

// Allowlist of query params we preserve from an eBay URL. Everything
// else (session tokens, encrypted tracking blobs, hashes, navigation
// breadcrumbs) gets dropped, then we re-inject our EPN params on top.
//
// The item itself is identified by the path (/itm/<itemId>), so the
// visitor still lands on the right product regardless of what we throw
// away here.
const EBAY_KEEP_PARAMS = new Set([
  "_nkw",    // search keyword (search results pages)
  "_skw",    // search keyword breadcrumb (item arrived via search)
  "_sacat",  // search category id
  "_pgn",    // pagination
  "var",     // selected variant for multi-variant listings
]);

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

export const PROVIDERS = [
  {
    id: "amazon",
    label: "Amazon",
    defaults: {
      enabled: true,
      wrapperBase: "",
      shlinkTag: "amazon",
      warmToken: "",
    },
    matches(url) {
      return AMAZON_HOST_RE.test(hostOf(url));
    },
    buildLongUrl(url, cfg) {
      const p = cfg.amazon ?? {};
      if (!p.wrapperBase) {
        throw new Error("Amazon wrapper base URL is not configured (Options).");
      }
      const tld = amazonTld(url);
      if (!AMAZON_WRAPPER_TLDS.has(tld)) {
        throw new Error(
          `amazon.${tld} isn't supported by the geo wrapper (no affiliate tag there). ` +
            "Open the product on amazon.com and create the link from there.",
        );
      }
      const sep = p.wrapperBase.includes("?") ? "&" : "?";
      // The wrapper handles geo lookup + tag injection itself. We just
      // pass the original Amazon URL through.
      return `${p.wrapperBase}${sep}u=${encodeURIComponent(url)}`;
    },
    shlinkTag(cfg) {
      return cfg.amazon?.shlinkTag || "amazon";
    },
    // Ask the wrapper to pre-resolve this product in every marketplace now,
    // so the very first click on the new short link is already matched.
    // Returns a short status string for the notification, or null if skipped.
    async afterCreate(url, cfg) {
      const p = cfg.amazon ?? {};
      if (!p.wrapperBase || !p.warmToken) return null;
      const endpoint = new URL("/warm", p.wrapperBase).toString();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      try {
        // Form-encoded POST = CORS "simple request" (no preflight).
        const resp = await fetch(endpoint, {
          method: "POST",
          body: new URLSearchParams({ token: p.warmToken, u: url }),
          signal: ctrl.signal,
        });
        const data = await resp.json().catch(() => null);
        if (!resp.ok) return `warm failed (${data?.error || resp.status})`;
        return data?.queued ? "matching queued" : `not warmed: ${data?.reason || "unknown"}`;
      } catch (err) {
        return `warm failed (${err?.name === "AbortError" ? "timeout" : err?.message || err})`;
      } finally {
        clearTimeout(timer);
      }
    },
    cleanTitle(raw) {
      // Amazon page titles vary by locale:
      //   US:  "Amazon.com: Brand Product Description : Department"
      //   DE:  "Brand Product Description : Amazon.de: Department"
      //   UK:  "Amazon.co.uk: Brand Product Description"
      // The product name is always the longest segment that doesn't
      // start with "Amazon.".
      if (!raw) return "";
      const segments = String(raw)
        .split(/\s*:\s*/)
        .map((s) => s.trim())
        .filter((s) => s && !/^Amazon\.[a-z.]+/i.test(s));
      if (segments.length === 0) return String(raw).trim();
      // Longest non-Amazon segment is almost always the product name.
      segments.sort((a, b) => b.length - a.length);
      return segments[0];
    },
  },

  {
    id: "ubiquiti",
    label: "Ubiquiti",
    defaults: {
      enabled: true,
      affiliateId: "",
      shlinkTag: "ubiquiti",
    },
    matches(url) {
      return UBIQUITI_HOST_RE.test(hostOf(url));
    },
    buildLongUrl(url, cfg) {
      const p = cfg.ubiquiti ?? {};
      if (!p.affiliateId) {
        throw new Error("Ubiquiti affiliate ID is not configured (Options).");
      }
      // No wrapper needed -- Ubiquiti's a_aid query parameter is the whole
      // affiliate mechanism. We just normalise the URL and ensure a_aid is
      // set to our value (overwriting any existing one).
      const u = new URL(url);
      u.searchParams.set("a_aid", p.affiliateId);
      // Drop the noisy session/tracking params that some pages carry.
      for (const k of ["_gl", "_ga", "fbclid", "gclid", "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"]) {
        u.searchParams.delete(k);
      }
      return u.toString();
    },
    shlinkTag(cfg) {
      return cfg.ubiquiti?.shlinkTag || "ubiquiti";
    },
    cleanTitle(raw) {
      // Examples:
      //   "Access Point E7 Campus - Ubiquiti Store"
      //   "Console - Ubiquiti Store"
      //   "Cloud Gateways | Ubiquiti Store"
      if (!raw) return "";
      return String(raw)
        .replace(/\s*[-|–—]\s*Ubiquiti(?:\s+Store)?\s*$/i, "")
        .replace(/\s*[-|–—]\s*UI\.com\s*$/i, "")
        .trim();
    },
  },

  {
    id: "ebay",
    label: "eBay",
    defaults: {
      enabled: true,
      campId: "",
      customId: "",
      shlinkTag: "ebay",
      slugSuffix: "ebay",
      slugLength: 4,
    },
    matches(url) {
      return EBAY_HOST_RE.test(hostOf(url));
    },
    buildLongUrl(url, cfg) {
      const p = cfg.ebay ?? {};
      if (!p.campId) {
        throw new Error("eBay Partner Network campaign ID is not configured (Options).");
      }
      const src = new URL(url);

      // Rebuild from origin + path so the URL fragment (sometimes used
      // for tracking) and every existing query param are dropped by
      // default. Only allowlisted params are carried over.
      const out = new URL(src.origin + src.pathname);
      for (const [k, v] of src.searchParams) {
        if (EBAY_KEEP_PARAMS.has(k)) {
          out.searchParams.set(k, v);
        }
      }

      out.searchParams.set("mkcid", "1");
      out.searchParams.set("mkrid", ebayMkridFor(src.hostname));
      out.searchParams.set("siteid", "0");
      out.searchParams.set("campid", p.campId);
      out.searchParams.set("toolid", "10001");
      out.searchParams.set("mkevt", "1");
      if (p.customId) {
        out.searchParams.set("customid", p.customId);
      }

      return out.toString();
    },
    shlinkTag(cfg) {
      return cfg.ebay?.shlinkTag || "ebay";
    },
    cleanTitle(raw) {
      // Examples:
      //   "Some Product Name | eBay"
      //   "Some Product Name  for sale online | eBay"
      //   "search-term for sale | eBay"
      //   "search-term | eBay Stores"
      //   "search-term - Search Results | eBay"
      if (!raw) return "";
      let t = String(raw);
      // Drop everything from the last " | " onward (eBay always suffixes).
      const pipe = t.lastIndexOf(" | ");
      if (pipe !== -1) t = t.slice(0, pipe);
      // Strip "for sale online" / "for sale" tail copy that eBay
      // sometimes appends to listing titles.
      t = t.replace(/\s+for sale(?:\s+online)?\s*$/i, "");
      // Drop "- Search Results" tail on search pages.
      t = t.replace(/\s*[-|–—]\s*Search Results\s*$/i, "");
      // Drop trailing dangling separators left over from previous strips.
      t = t.replace(/\s*[-|–—]\s*$/, "");
      return t.trim();
    },
    shlinkOptions(cfg) {
      const p = cfg.ebay ?? {};
      const len = Math.max(2, Math.min(10, Number(p.slugLength) || 4));
      const suffix = (p.slugSuffix || "ebay").trim();
      // findIfExists: false because we want the deterministic `-ebay`
      // suffix even if a non-suffixed short URL already exists for this
      // long URL. Each click mints a fresh compliance-tagged slug.
      return {
        customSlug: suffixedSlug(suffix, len),
        findIfExists: false,
      };
    },
  },

  {
    id: "aliexpress",
    label: "AliExpress",
    defaults: {
      enabled: true,
      appKey: "",
      appSecret: "",
      trackingId: "",
      shlinkTag: "aliexpress",
    },
    matches(url) {
      return isAliExpressUrl(url);
    },
    // Async: the affiliate link has to be minted by the AliExpress Open
    // Platform API (aliexpress.affiliate.link.generate). There's no
    // documented URL-parameter scheme for building a tracked link by hand,
    // so without API keys we refuse rather than shorten an untracked URL.
    async buildLongUrl(url, cfg) {
      const p = cfg.aliexpress ?? {};
      const missing = [
        ["appKey", "App Key"],
        ["appSecret", "App Secret"],
        ["trackingId", "Tracking ID"],
      ].filter(([k]) => !p[k]).map(([, label]) => label);
      if (missing.length) {
        throw new Error(
          `AliExpress API keys are not configured (missing ${missing.join(", ")}). ` +
            "Add them in Options.",
        );
      }

      let productId = aliexpressProductId(url);
      if (!productId && isAliExpressShortLink(url)) {
        productId = await resolveAliExpressShortLink(url);
        if (!productId) {
          throw new ProviderError(
            "AliExpress short link",
            "Couldn't resolve this short link to a product. Open it in the browser " +
              "and click the button again on the product page.",
          );
        }
      }
      if (!productId) {
        throw new ProviderError(
          "Not an AliExpress product page",
          "Couldn't find a product ID in this URL. Open a product page (/item/<id>.html) and try again.",
        );
      }

      try {
        return await aliexpressPromotionLink({
          appKey: p.appKey,
          appSecret: p.appSecret,
          trackingId: p.trackingId,
          sourceUrl: aliexpressCanonicalUrl(productId),
        });
      } catch (err) {
        throw new ProviderError("AliExpress error", String(err?.message ?? err));
      }
    },
    shlinkTag(cfg) {
      return cfg.aliexpress?.shlinkTag || "aliexpress";
    },
    cleanTitle(raw) {
      // Examples:
      //   "Some Product Name - AliExpress 44"
      //   "Some Product Name - AliExpress"
      //   "Some Product Name | AliExpress"
      //   "Aliexpress.com : Buy Some Product Name on AliExpress"
      if (!raw) return "";
      return String(raw)
        .replace(/^\s*Ali[Ee]xpress\.[a-z]+\s*:\s*/i, "")
        .replace(/^Buy\s+/i, "")
        .replace(/\s+(?:on|from)\s+Ali[Ee]xpress\s*$/i, "")
        .replace(/\s*[-|–—]\s*Ali[Ee]xpress(?:\s+\d+)?\s*$/i, "")
        .trim();
    },
  },
];

export function findProvider(url) {
  return PROVIDERS.find((p) => p.matches(url)) ?? null;
}

export function providerById(id) {
  return PROVIDERS.find((p) => p.id === id) ?? null;
}
