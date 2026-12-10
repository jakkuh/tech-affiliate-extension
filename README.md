# Tech Affiliate Shortener

Chrome (MV3) extension that, on a single toolbar click on a supported
product page, mints a [Shlink](https://shlink.io/) short URL with the
right affiliate strategy for the site you're on, copies it to the
clipboard, and tags the Shlink record so you can find your links later.

| Site | Strategy | Shlink tag (default) | Slug |
|---|---|---|---|
| `*.amazon.<tld>` | Wraps the URL with [`amazon-affiliate-geo-locate`](../amazon-affiliate-geo-locate/) so visitors are geo-redirected to the right country store with the matching tag. | `amazon` | Shlink default (random 5 chars) |
| `store.ui.com` | Sets the `a_aid` query parameter to your Ubiquiti Partner Program ID directly (no wrapper). | `ubiquiti` | Shlink default |
| `*.ebay.<tld>` | Strips eBay's session/tracking junk (`itmmeta`, `hash`, `itmprp`, `_trksid`, `epid`, ...) by allowlisting only useful params (`_nkw`, `_skw`, `_sacat`, `_pgn`, `var`), then sets the EPN params (`campid`, `customid`, `mkcid`, `mkrid`, `toolid`, `mkevt`, `siteid`). Regional `mkrid` is selected from the eBay TLD. | `ebay` | **Custom**: 4 random alnum + `-ebay` (e.g. `aB3x-ebay`) |

Adding more providers is a one-file change -- see
[Adding a provider](#adding-a-provider) below.

## Install (unpacked)

1. Visit `chrome://extensions`, enable **Developer mode**.
2. Click **Load unpacked** and select this directory.
3. Right-click the new extension's icon -> **Options** and fill in:

   **Shlink (shared)**
   - **Shlink base URL** -- e.g. `https://s.example.com`
   - **Shlink API key** -- created under *Manage API keys* in Shlink
     (needs the *Create short URLs* role)
   - **Extra Shlink tags** -- optional, applied on top of the per-provider
     tag

   **Amazon**
   - **Wrapper base URL** -- e.g. `https://geo.example.com/r`
     (the public endpoint of your `amazon-affiliate-geo-locate` install)

   **Ubiquiti**
   - **Affiliate ID** -- the value Ubiquiti gave you, the `a_aid` you see
     on the official referral URL (the `?a_aid=...` portion).

   **eBay**
   - **Campaign ID (`campid`)** -- your EPN campaign ID
     (Dashboard -> Tools -> Campaigns).
   - **Custom ID (`customid`)** -- optional, for sub-tracking in EPN
     reports.
   - **Slug suffix** -- defaults to `ebay`. Every short URL Shlink mints
     for an eBay link will end in `-<suffix>`.
   - **Random prefix length** -- defaults to 4 (62^4 ~= 14.7M
     combinations). The extension retries up to 3 times if Shlink reports
     the slug is already taken.

   You can disable a provider's checkbox if you don't have an account for
   that program -- the toolbar will then refuse to mint a link there.

## AliExpress

Works on `aliexpress.com`, `aliexpress.us` and every subdomain (`www.`,
`m.`, `es.`, `fr.`, `de.`, `ja.`, ...). The product ID is taken from
`/item/<id>.html` (also `/i/<id>.html`, legacy `/store/product/...` and
`?productId=`), and the clean URL `https://www.aliexpress.com/item/<id>.html`
is sent to the AliExpress Open Platform API
(`aliexpress.affiliate.link.generate` on `https://api-sg.aliexpress.com/sync`,
HMAC-SHA256 signed in the service worker). The `s.click.aliexpress.com/e/...`
promotion link it returns is what gets shortened, tagged `aliexpress`.
`a.aliexpress.com/_...` and `s.click.aliexpress.com` short links are resolved
by following their redirect. If that doesn't reveal a product, you get an
error asking you to open the product page.

There is no manual mode. AliExpress has no documented URL parameter for a
tracked link, so without API keys the extension shows an error rather than
shortening an untracked link. If the API declines a product (not in the
affiliate program, etc.), its message is shown and nothing is shortened.

Getting credentials:

1. Join AliExpress Portals at <https://portals.aliexpress.com> and create a
   **Tracking ID** (Account -> Tracking ID).
2. Register as a developer at <https://openservice.aliexpress.com>, create an
   app in the *Affiliates* category (approval can take a few days) and copy
   its **App Key** and **App Secret** from the App Console.
3. In Options -> AliExpress fill in:
   - **App Key** -- identifies your Open Platform app.
   - **App Secret** -- used only locally to sign each API request; never
     sent over the wire.
   - **Tracking ID** -- the Portals tracking ID that commission is credited
     to.
   - **Shlink tag** -- defaults to `aliexpress`.

Run `node --test` to unit-check the URL parsing, the signature (against the
worked examples in the official docs) and the response handling.

## Use

1. Open any supported product page (Amazon storefront, or
   `store.ui.com`).
2. Click the toolbar icon.
3. The freshly-minted short URL is on your clipboard. Notification +
   green `ok` badge confirm.

If the active tab isn't on a supported site, you'll get a notification
explaining why nothing happened.

## Shlink dashboard titles

Each short URL is created with a `title` set to `<Provider>: <cleaned page title>`,
so the Shlink web UI shows readable labels instead of just the slug. Examples
of what lands in the dashboard:

| Page title in browser | Shlink title |
|---|---|
| `Amazon.com: Sony WH-1000XM5 Headphones : Electronics` | `Amazon: Sony WH-1000XM5 Headphones` |
| `Some Product Name \| eBay` | `eBay: Some Product Name` |
| `Access Point E7 Campus - Ubiquiti Store` | `Ubiquiti: Access Point E7 Campus` |

Each provider has a `cleanTitle(rawTitle)` hook in [providers.js](providers.js)
that strips the site's standard suffix/prefix junk. Titles are capped at
200 chars (ellipsised) so the dashboard stays readable.

> Caveat: Shlink only sets the title on **creation**. If a short URL
> already exists for the same long URL and `findIfExists: true` returns
> it, its existing title is kept. eBay always creates new short URLs
> (`findIfExists: false`) so its titles always reflect the latest page.

## How it works

```
                                         click toolbar
            you on a product page  ───────────────────►  background.js
                                                            │
                                       providers.findProvider(tabUrl)
                                                            │
                            ┌───────────────────────────────┴───────────────────────────────┐
                            │                                                               │
                  amazon: longUrl =                                       ubiquiti: longUrl =
                  "<wrapperBase>?u=<encoded amazon URL>"                   tabUrl with a_aid=<your id>
                            │                                                               │
                            └───────────► POST /rest/v3/short-urls ◄───────────────────────┘
                                          tags: [<provider tag>, ...extras]
                                                            │
                                                       shortUrl
                                                            │
                                          offscreen doc → execCommand("copy")
                                                            │
                                                  Chrome notification
```

The Amazon wrapper does the real work for amazon.* (geo lookup, country
tag injection, open-redirect safety). The extension is just the link
builder + Shlink client.

## Files

```
tech-affiliate-extension/
├── manifest.json        # MV3 manifest, host_permissions for every supported store
├── background.js        # service worker; dispatches click -> provider -> Shlink -> clipboard
├── providers.js         # provider registry (matchers + longUrl builders + optional shlinkOptions)
├── slug.js              # case-sensitive random slug generator (used by eBay provider)
├── storage.js           # storage schema + load/save helpers
├── options.html / .css / .js
├── offscreen.html / .js # MV3 clipboard workaround
├── icons/
└── README.md
```

## Adding a provider

To support a new affiliate site:

1. Edit [providers.js](providers.js) and append a new entry to `PROVIDERS`:

   ```js
   {
     id: "newegg",
     label: "Newegg",
     defaults: { enabled: true, affiliateId: "", shlinkTag: "newegg" },
     matches(url) { return /^(?:[a-z0-9-]+\.)?newegg\.com$/i.test(hostOf(url)); },
     buildLongUrl(url, cfg) {
       const p = cfg.newegg ?? {};
       if (!p.affiliateId) throw new Error("Newegg ID not configured.");
       const u = new URL(url);
       u.searchParams.set("AID", p.affiliateId);
       return u.toString();
     },
     shlinkTag(cfg) { return cfg.newegg?.shlinkTag || "newegg"; },
     // Optional: clean the browser tab's title before it's used as the
     // Shlink title. Default is the raw tab title.
     // cleanTitle(raw) { return raw.replace(/\s*\|\s*Newegg\.com\s*$/i, ""); },
     // Optional: deterministic short-code pattern. Returns
     //   { customSlug: suffixedSlug("newegg"), findIfExists: false }
     // here. The background script auto-retries up to 3 times if the slug
     // is already taken.
     // shlinkOptions(cfg) { ... },
   }
   ```

2. Add the host pattern to `host_permissions` in [manifest.json](manifest.json).

3. Add a `<fieldset>` for the new provider in [options.html](options.html)
   and read/write the fields in [options.js](options.js).

`storage.js`'s `DEFAULTS` is built from the registry, so any new provider
inherits its `defaults` block automatically.

### About the `shlinkOptions` hook

`shlinkOptions(cfg)` is optional. When a provider implements it, the
returned object is merged into the Shlink POST body, and the background
script retries up to 4 attempts on `INVALID_SLUG` responses, calling the
hook again each time. The eBay provider uses this to mint
`<random>-ebay` slugs while still tolerating the occasional collision.

When `shlinkOptions` returns a `customSlug`, you almost always want
`findIfExists: false` alongside it -- otherwise Shlink will return an
existing short URL for the same long URL with whatever slug it had, not
your new compliance-tagged one.

## Development

There's no build step. Reload the extension on `chrome://extensions`
after editing files.

A small Node smoke check for the provider matchers and URL builders:

```bash
cat > .smoke.mjs <<'EOF'
import { findProvider } from "./providers.js";
console.log(findProvider("https://store.ui.com/us/en/foo")?.id);  // ubiquiti
console.log(findProvider("https://www.amazon.de/dp/B0")?.id);     // amazon
EOF
node .smoke.mjs && rm .smoke.mjs
```

## Privacy

- Shlink credentials live in `chrome.storage.sync` and are sent only to
  the Shlink base URL you configured.
- The active tab URL is read on click via the `activeTab` permission and
  used only to mint the short URL. Nothing else is logged or transmitted.
