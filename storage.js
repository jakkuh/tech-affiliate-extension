// Single source of truth for the storage schema. Keep this in sync with
// providers.js's `defaults` block and options.html's form fields.

import { PROVIDERS } from "./providers.js";

export const DEFAULTS = {
  shlinkBase: "",
  apiKey: "",
  findIfExists: true,
  extraTags: "",
  ...Object.fromEntries(PROVIDERS.map((p) => [p.id, { ...p.defaults }])),
};

export async function loadConfig() {
  const stored = await chrome.storage.sync.get(DEFAULTS);
  // chrome.storage.sync.get with defaults returns the defaults verbatim
  // for missing keys, but per-provider sub-objects need to be merged with
  // their own defaults so old installs pick up new fields gracefully.
  const merged = { ...DEFAULTS, ...stored };
  for (const p of PROVIDERS) {
    merged[p.id] = { ...p.defaults, ...(stored[p.id] ?? {}) };
  }
  return merged;
}

export async function saveConfig(patch) {
  await chrome.storage.sync.set(patch);
}
