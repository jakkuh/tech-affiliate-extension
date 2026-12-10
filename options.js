import { loadConfig, saveConfig } from "./storage.js";

function $(id) {
  return document.getElementById(id);
}

function setStatus(msg, kind = "ok") {
  const el = $("status");
  el.textContent = msg;
  el.dataset.kind = kind;
  if (msg) {
    setTimeout(() => {
      if (el.textContent === msg) {
        el.textContent = "";
        delete el.dataset.kind;
      }
    }, 2500);
  }
}

async function load() {
  const cfg = await loadConfig();

  $("shlinkBase").value = (cfg.shlinkBase || "").replace(/\/$/, "");
  $("apiKey").value = cfg.apiKey || "";
  $("extraTags").value = cfg.extraTags || "";
  $("findIfExists").checked = !!cfg.findIfExists;

  $("amazon_enabled").checked = cfg.amazon.enabled !== false;
  $("amazon_wrapperBase").value = cfg.amazon.wrapperBase || "";
  $("amazon_shlinkTag").value = cfg.amazon.shlinkTag || "amazon";
  $("amazon_warmToken").value = cfg.amazon.warmToken || "";

  $("ubiquiti_enabled").checked = cfg.ubiquiti.enabled !== false;
  $("ubiquiti_affiliateId").value = cfg.ubiquiti.affiliateId || "";
  $("ubiquiti_shlinkTag").value = cfg.ubiquiti.shlinkTag || "ubiquiti";

  $("ebay_enabled").checked = cfg.ebay.enabled !== false;
  $("ebay_campId").value = cfg.ebay.campId || "";
  $("ebay_customId").value = cfg.ebay.customId || "";
  $("ebay_shlinkTag").value = cfg.ebay.shlinkTag || "ebay";
  $("ebay_slugSuffix").value = cfg.ebay.slugSuffix || "ebay";
  $("ebay_slugLength").value = cfg.ebay.slugLength || 4;

  $("aliexpress_enabled").checked = cfg.aliexpress.enabled !== false;
  $("aliexpress_appKey").value = cfg.aliexpress.appKey || "";
  $("aliexpress_appSecret").value = cfg.aliexpress.appSecret || "";
  $("aliexpress_trackingId").value = cfg.aliexpress.trackingId || "";
  $("aliexpress_shlinkTag").value = cfg.aliexpress.shlinkTag || "aliexpress";
}

async function save(event) {
  event.preventDefault();

  const shlinkBase = $("shlinkBase").value.trim().replace(/\/$/, "");
  const apiKey = $("apiKey").value.trim();
  const extraTags = $("extraTags").value.trim();
  const findIfExists = $("findIfExists").checked;

  const amazon = {
    enabled: $("amazon_enabled").checked,
    wrapperBase: $("amazon_wrapperBase").value.trim(),
    shlinkTag: $("amazon_shlinkTag").value.trim() || "amazon",
    warmToken: $("amazon_warmToken").value.trim(),
  };

  const ubiquiti = {
    enabled: $("ubiquiti_enabled").checked,
    affiliateId: $("ubiquiti_affiliateId").value.trim(),
    shlinkTag: $("ubiquiti_shlinkTag").value.trim() || "ubiquiti",
  };

  const slugLengthRaw = parseInt($("ebay_slugLength").value, 10);
  const ebay = {
    enabled: $("ebay_enabled").checked,
    campId: $("ebay_campId").value.trim(),
    customId: $("ebay_customId").value.trim(),
    shlinkTag: $("ebay_shlinkTag").value.trim() || "ebay",
    slugSuffix: ($("ebay_slugSuffix").value.trim() || "ebay").replace(/^-+|-+$/g, ""),
    slugLength: Number.isFinite(slugLengthRaw)
      ? Math.max(2, Math.min(10, slugLengthRaw))
      : 4,
  };

  const aliexpress = {
    enabled: $("aliexpress_enabled").checked,
    appKey: $("aliexpress_appKey").value.trim(),
    appSecret: $("aliexpress_appSecret").value.trim(),
    trackingId: $("aliexpress_trackingId").value.trim(),
    shlinkTag: $("aliexpress_shlinkTag").value.trim() || "aliexpress",
  };

  if (!/^[A-Za-z0-9_-]+$/.test(ebay.slugSuffix)) {
    setStatus("eBay slug suffix can only contain letters, numbers, _ or -", "err");
    return;
  }

  if (!/^https?:\/\//i.test(shlinkBase)) {
    setStatus("Shlink base URL must start with http(s)://", "err");
    return;
  }
  if (!apiKey) {
    setStatus("Shlink API key is required", "err");
    return;
  }
  if (amazon.enabled && amazon.wrapperBase && !/^https?:\/\//i.test(amazon.wrapperBase)) {
    setStatus("Amazon wrapper URL must start with http(s)://", "err");
    return;
  }

  await saveConfig({
    shlinkBase,
    apiKey,
    extraTags,
    findIfExists,
    amazon,
    ubiquiti,
    ebay,
    aliexpress,
  });
  setStatus("Saved.");
}

document.addEventListener("DOMContentLoaded", () => {
  load().catch((e) => setStatus(e.message, "err"));
  $("settings").addEventListener("submit", save);
});
