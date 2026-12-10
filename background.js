// Service worker entry point. Toolbar-button click is the only trigger.
//
// Flow:
//   1. Resolve a provider for the active tab URL (providers.js).
//   2. Provider builds the longUrl (Amazon -> wrapper URL, Ubiquiti -> URL
//      with a_aid injected, AliExpress -> s.click promotion link from the
//      Open Platform API, etc.).
//   3. POST to Shlink with the provider's tag (+ any extra user tags).
//   4. Copy the resulting shortUrl to the clipboard via offscreen doc.
//   5. Show a Chrome notification + transient action badge.

import { findProvider } from "./providers.js";
import { loadConfig } from "./storage.js";

const OFFSCREEN_PATH = "offscreen.html";

chrome.action.onClicked.addListener((tab) => {
  handleClick(tab).catch((err) => {
    console.error("[techaff] click handler failed:", err);
    notify("Error", String(err?.message ?? err), true);
  });
});

async function handleClick(tab) {
  if (!tab?.url) {
    notify("No active tab", "Couldn't read the current tab URL.", true);
    return;
  }

  const provider = findProvider(tab.url);
  if (!provider) {
    notify(
      "Unsupported site",
      "No affiliate provider matches this page. Supported: Amazon, Ubiquiti store, eBay, AliExpress.",
      true,
    );
    return;
  }

  const cfg = await loadConfig();

  if (cfg[provider.id]?.enabled === false) {
    notify(`${provider.label} disabled`, "Re-enable this provider in Options.", true);
    return;
  }

  const missing = ["shlinkBase", "apiKey"].filter((k) => !cfg[k]);
  if (missing.length) {
    notify(
      "Configure the extension first",
      `Missing: ${missing.join(", ")}. Right-click the icon -> Options.`,
      true,
    );
    chrome.runtime.openOptionsPage();
    return;
  }

  let longUrl;
  try {
    // await is a no-op for the synchronous builders (Amazon/Ubiquiti/eBay);
    // AliExpress mints its link via an API call here.
    longUrl = await provider.buildLongUrl(tab.url, cfg);
  } catch (err) {
    notify(err?.title || `${provider.label} not ready`, String(err?.message ?? err), true);
    // Config problems -> Options. Remote failures (ProviderError) -> just notify.
    if (err?.openOptions !== false) chrome.runtime.openOptionsPage();
    return;
  }

  const tags = collectTags(provider, cfg);
  const title = buildTitle(provider, tab.title);

  let shortUrl;
  try {
    shortUrl = await createShlink(cfg, longUrl, tags, provider, title);
  } catch (err) {
    notify("Shlink error", String(err?.message ?? err), true);
    return;
  }

  const copied = await copyToClipboard(shortUrl);

  // Optional provider hook (Amazon: pre-warm product matching on the wrapper).
  // Never blocks or fails link creation.
  let extra = null;
  try {
    extra = (await provider.afterCreate?.(tab.url, cfg)) ?? null;
  } catch (err) {
    extra = `post-create step failed: ${err?.message ?? err}`;
  }

  notify(
    copied ? `Copied (${provider.label})` : `Created (${provider.label}, copy failed)`,
    extra ? `${shortUrl}\n${extra}` : shortUrl,
    !copied,
  );

  flashBadge(tab.id, copied ? "ok" : "!", copied ? "#1b873b" : "#c0392b");
}

function collectTags(provider, cfg) {
  const out = new Set();
  const primary = provider.shlinkTag(cfg);
  if (primary) out.add(primary);
  const extras = String(cfg.extraTags ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const t of extras) out.add(t);
  return [...out];
}

// Shlink rejects very long titles in the dashboard UI; cap at a polite
// length and ellipsize. 200 keeps full eBay listing titles intact in
// almost every case while still bounded for absurd input.
const MAX_TITLE_LEN = 200;

function buildTitle(provider, rawTabTitle) {
  let cleaned = "";
  try {
    cleaned = (provider.cleanTitle?.(rawTabTitle) ?? rawTabTitle ?? "").trim();
  } catch {
    cleaned = String(rawTabTitle ?? "").trim();
  }
  // If cleaning leaves nothing useful, just stamp the provider label.
  const composed = cleaned ? `${provider.label}: ${cleaned}` : provider.label;
  if (composed.length <= MAX_TITLE_LEN) return composed;
  return composed.slice(0, MAX_TITLE_LEN - 1).trimEnd() + "\u2026";
}

// Tries up to MAX_SLUG_ATTEMPTS times when the provider supplies a
// `customSlug` and Shlink rejects it as already taken. Each retry calls
// provider.shlinkOptions(cfg) again so a fresh random slug is rolled.
const MAX_SLUG_ATTEMPTS = 4;

async function createShlink(cfg, longUrl, tags, provider, title) {
  const endpoint = `${cfg.shlinkBase.replace(/\/$/, "")}/rest/v3/short-urls`;
  const usesCustomSlug = typeof provider?.shlinkOptions === "function";

  let lastError = null;
  const attempts = usesCustomSlug ? MAX_SLUG_ATTEMPTS : 1;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const body = {
      longUrl,
      findIfExists: !!cfg.findIfExists,
      tags,
      crawlable: false,
      forwardQuery: true,
      ...(title ? { title } : {}),
      ...(usesCustomSlug ? provider.shlinkOptions(cfg) : {}),
    };

    const resp = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Api-Key": cfg.apiKey,
        Accept: "application/json",
      },
      body: JSON.stringify(body),
    });

    let payload = null;
    try {
      payload = await resp.json();
    } catch {
      /* may legitimately be empty */
    }

    if (resp.ok) {
      if (!payload?.shortUrl) {
        throw new Error("Shlink response missing shortUrl");
      }
      return payload.shortUrl;
    }

    if (usesCustomSlug && isSlugTakenError(resp.status, payload) && attempt < attempts) {
      console.warn(
        `[techaff] slug ${body.customSlug} already taken, retrying (${attempt}/${attempts - 1})`,
      );
      continue;
    }

    const msg =
      payload?.detail ||
      payload?.title ||
      payload?.error ||
      `HTTP ${resp.status} ${resp.statusText}`;
    lastError = new Error(msg);
    break;
  }

  throw lastError ?? new Error("Shlink request failed");
}

function isSlugTakenError(status, payload) {
  if (status !== 400 && status !== 409) return false;
  const type = String(payload?.type ?? "");
  if (type.endsWith("INVALID_SLUG") || type === "INVALID_SLUG") return true;
  return /already in use|already exists/i.test(String(payload?.detail ?? ""));
}

async function copyToClipboard(text) {
  try {
    await ensureOffscreen();
    const reply = await chrome.runtime.sendMessage({
      target: "offscreen",
      type: "copy",
      text,
    });
    return !!reply?.ok;
  } catch (err) {
    console.error("[techaff] clipboard copy failed:", err);
    return false;
  }
}

async function ensureOffscreen() {
  if (chrome.offscreen.hasDocument && (await chrome.offscreen.hasDocument())) {
    return;
  }
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: ["CLIPBOARD"],
      justification: "Copy generated short URL to the clipboard from the toolbar action.",
    });
  } catch (err) {
    if (!String(err).includes("Only a single offscreen")) {
      throw err;
    }
  }
}

function flashBadge(tabId, text, color) {
  if (tabId == null) return;
  Promise.resolve()
    .then(() => chrome.action.setBadgeText({ text, tabId }))
    .then(() => chrome.action.setBadgeBackgroundColor({ color, tabId }))
    .catch(() => {});
  setTimeout(() => {
    chrome.action.setBadgeText({ text: "", tabId }).catch(() => {});
  }, 1500);
}

function notify(title, message, isError = false) {
  const id = `techaff-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  chrome.notifications.create(id, {
    type: "basic",
    iconUrl: "icons/icon-128.png",
    title,
    message,
    priority: isError ? 2 : 0,
  });
  setTimeout(() => chrome.notifications.clear(id), isError ? 8000 : 4000);
}
