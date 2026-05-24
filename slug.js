// Random slug helpers used when a provider needs to control Shlink's
// short code (e.g. compliance-readable suffixes for eBay).
//
// `randomSlug(len)` returns a case-sensitive alphanumeric string drawn
// from the cryptographically secure RNG in the service worker.

const ALPHABET =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

export function randomSlug(len = 4) {
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += ALPHABET[buf[i] % ALPHABET.length];
  }
  return out;
}

export function suffixedSlug(suffix, len = 4) {
  return `${randomSlug(len)}-${suffix}`;
}
