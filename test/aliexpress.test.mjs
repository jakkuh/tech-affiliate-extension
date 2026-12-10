// Unit checks for the AliExpress provider. No dependencies:
//   node --test        (auto-discovers test/*.test.mjs)
// Needs Node 19+ (global Web Crypto + fetch types).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

import {
  extractProductId,
  canonicalProductUrl,
  isShortLink,
  signingString,
  hmacSha256Hex,
  buildLinkGenerateRequest,
  parseLinkGenerateResponse,
  generatePromotionLink,
  resolveShortLink,
  AliExpressApiError,
} from "../aliexpress.js";
import { findProvider, providerById } from "../providers.js";

const ID = "1005006123456789";

test("product ID extraction across hosts and path shapes", () => {
  const ok = [
    `https://www.aliexpress.com/item/${ID}.html`,
    `https://www.aliexpress.com/item/${ID}.html?spm=a2g0o.home.0.0&algo_pvid=abc&pdp_npi=4%40dis`,
    `https://es.aliexpress.com/item/${ID}.html?gatewayAdapt=glo2esp`,
    `https://ja.aliexpress.com/item/${ID}.html#nav`,
    `https://he.aliexpress.com/item/${ID}.html`,
    `https://www.aliexpress.us/item/${ID}.html?gatewayAdapt=glo2usa4itemAdapt`,
    `https://m.aliexpress.com/item/${ID}.html`,
    `https://m.aliexpress.us/item/${ID}.html`,
    `https://m.aliexpress.com/i/${ID}.html`,
    `https://www.aliexpress.com/item/${ID}`,
    `https://www.aliexpress.com/store/product/some-thing/1234567_${ID}.html`,
    `https://m.aliexpress.com/app/detail.html?productId=${ID}`,
    `https://star.aliexpress.com/share/share.htm?redirectUrl=${encodeURIComponent(`https://www.aliexpress.com/item/${ID}.html?x=1`)}`,
  ];
  for (const u of ok) assert.equal(extractProductId(u), ID, u);

  const bad = [
    "https://www.aliexpress.com/",
    "https://www.aliexpress.com/category/100003109/women-clothing.html",
    "https://www.aliexpress.com/w/wholesale-usb.html?SearchText=usb",
    `https://www.example.com/item/${ID}.html`,
    `https://aliexpress.com.evil.example/item/${ID}.html`,
    `https://star.aliexpress.com/share/share.htm?redirectUrl=${encodeURIComponent(`https://evil.example/item/${ID}.html`)}`,
    "not a url",
  ];
  for (const u of bad) assert.equal(extractProductId(u), null, u);
});

test("canonical URL has no tracking params", () => {
  assert.equal(canonicalProductUrl(ID), `https://www.aliexpress.com/item/${ID}.html`);
});

test("provider matching", () => {
  for (const u of [
    `https://www.aliexpress.com/item/${ID}.html`,
    `https://fr.aliexpress.com/item/${ID}.html`,
    `https://aliexpress.us/item/${ID}.html`,
    "https://a.aliexpress.com/_mKabcde",
    "https://s.click.aliexpress.com/e/_DlXyz12",
  ]) {
    assert.equal(findProvider(u)?.id, "aliexpress", u);
  }
  assert.equal(findProvider("https://aliexpress.com.evil.example/item/1.html"), null);
  // Existing providers still win their own hosts.
  assert.equal(findProvider("https://www.amazon.de/dp/B0")?.id, "amazon");
  assert.equal(findProvider("https://store.ui.com/us/en/foo")?.id, "ubiquiti");
  assert.equal(findProvider("https://www.ebay.com/itm/1")?.id, "ebay");

  assert.ok(isShortLink("https://a.aliexpress.com/_mKabcde"));
  assert.ok(isShortLink("https://s.click.aliexpress.com/e/_DlXyz12"));
  assert.ok(!isShortLink(`https://www.aliexpress.com/item/${ID}.html`));
});

// Worked examples from the official "HTTP request sample" doc:
// https://openservice.aliexpress.com/doc/doc.htm#/?docId=1385  (App Secret "helloworld")
test("signature matches official worked examples", async () => {
  // Case 1 (business interface). The string is copied verbatim from the
  // doc's step 3 -- note the doc's string uses a different `method` value
  // than its step 1, and the published signature is for this string.
  const case1 =
    "access_tokentestaliexpress_category_id200135143app_key123456" +
    "methodaliexpress.logistics.redefining.getonlinelogisticsinfo" +
    "sign_methodsha256timestamp1517820392000";
  assert.equal(
    await hmacSha256Hex("helloworld", case1),
    "F7F7926B67316C9D1E8E15F7E66940ED3059B1638C497D77973F30046EFB5BBB",
  );

  // The same string must also come out of our param sorter.
  assert.equal(
    signingString({
      timestamp: "1517820392000",
      method: "aliexpress.logistics.redefining.getonlinelogisticsinfo",
      sign_method: "sha256",
      app_key: "123456",
      aliexpress_category_id: "200135143",
      access_token: "test",
      sign: "ignored",
    }),
    case1,
  );

  // Case 2 (system interface, API path prefixed).
  assert.equal(
    await hmacSha256Hex(
      "helloworld",
      "/auth/token/createapp_key12345678code3_500102_JxZ05Ux3cnnSSUm6dCxYg6Q26sign_methodsha256timestamp1517820392000",
    ),
    "35607762342831B6A417A0DED84B79C05FEFBF116969C48AD6DC00279A9F4D81",
  );
});

test("link.generate request is complete and correctly signed", async () => {
  const { endpoint, body } = await buildLinkGenerateRequest({
    appKey: "123456",
    appSecret: "helloworld",
    trackingId: "my_tid",
    sourceUrl: canonicalProductUrl(ID),
    timestamp: 1517820392000,
  });
  assert.equal(endpoint, "https://api-sg.aliexpress.com/sync");
  const p = Object.fromEntries(body);
  assert.equal(p.method, "aliexpress.affiliate.link.generate");
  assert.equal(p.sign_method, "sha256");
  assert.equal(p.promotion_link_type, "0");
  assert.equal(p.tracking_id, "my_tid");
  assert.equal(p.source_values, `https://www.aliexpress.com/item/${ID}.html`);
  // Independent re-computation with node:crypto.
  const { sign, ...rest } = p;
  const str = Object.keys(rest).sort().map((k) => k + rest[k]).join("");
  assert.equal(sign, createHmac("sha256", "helloworld").update(str).digest("hex").toUpperCase());
});

const okResponse = (links) => ({
  aliexpress_affiliate_link_generate_response: {
    resp_result: {
      resp_code: 200,
      resp_msg: "success",
      result: { promotion_links: links, total_result_count: 1, tracking_id: "my_tid" },
    },
    request_id: "abc",
  },
});

test("response parsing: success (wrapped and bare array)", () => {
  const link = "https://s.click.aliexpress.com/e/_DmAbCdE";
  const item = { promotion_link: link, source_value: canonicalProductUrl(ID) };
  assert.equal(parseLinkGenerateResponse(okResponse({ promotion_link: [item] })), link);
  assert.equal(parseLinkGenerateResponse(okResponse([item])), link);
});

test("response parsing: errors are surfaced, never a fallback link", () => {
  assert.throws(
    () =>
      parseLinkGenerateResponse(
        okResponse({ promotion_link: [{ source_value: "x", message: "product not in affiliate program" }] }),
      ),
    (e) => e instanceof AliExpressApiError && /not in affiliate program/.test(e.message),
  );
  assert.throws(
    () => parseLinkGenerateResponse(okResponse({ promotion_link: [] })),
    /didn't return an affiliate link/,
  );
  assert.throws(
    () =>
      parseLinkGenerateResponse({
        aliexpress_affiliate_link_generate_response: {
          resp_result: { resp_code: 405, resp_msg: "The result is empty" },
        },
      }),
    /The result is empty \(code 405\)/,
  );
  assert.throws(
    () =>
      parseLinkGenerateResponse({
        error_response: { code: "IncompleteSignature", msg: "The request signature does not conform to platform standards", request_id: "x" },
      }),
    /IncompleteSignature/,
  );
  assert.throws(
    () => parseLinkGenerateResponse(okResponse([{ promotion_link: "https://evil.example/x" }])),
    /unexpected link/,
  );
  assert.throws(() => parseLinkGenerateResponse(null), AliExpressApiError);
});

test("generatePromotionLink POSTs signed form to the API", async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify(okResponse([{ promotion_link: "https://s.click.aliexpress.com/e/_X" }])), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const link = await generatePromotionLink(
    { appKey: "k", appSecret: "s", trackingId: "t", sourceUrl: canonicalProductUrl(ID) },
    { fetchImpl },
  );
  assert.equal(link, "https://s.click.aliexpress.com/e/_X");
  assert.equal(seen.url, "https://api-sg.aliexpress.com/sync");
  assert.equal(seen.init.method, "POST");
  assert.ok(new URLSearchParams(seen.init.body.toString()).get("sign").match(/^[0-9A-F]{64}$/));
});

test("short link resolution uses the final redirected URL", async () => {
  const fetchImpl = async () => ({ url: `https://www.aliexpress.com/item/${ID}.html?aff_fcid=zzz` });
  assert.equal(await resolveShortLink("https://a.aliexpress.com/_abc", { fetchImpl }), ID);
  const stuck = async () => ({ url: "https://s.click.aliexpress.com/e/_abc" });
  assert.equal(await resolveShortLink("https://s.click.aliexpress.com/e/_abc", { fetchImpl: stuck }), null);
  const boom = async () => { throw new TypeError("network"); };
  assert.equal(await resolveShortLink("https://a.aliexpress.com/_abc", { fetchImpl: boom }), null);
});

test("provider refuses without API keys (no untracked fallback)", async () => {
  const p = providerById("aliexpress");
  await assert.rejects(
    p.buildLongUrl(`https://www.aliexpress.com/item/${ID}.html`, { aliexpress: { ...p.defaults } }),
    (e) => /API keys are not configured/.test(e.message) && e.openOptions !== false,
  );
  await assert.rejects(
    p.buildLongUrl("https://www.aliexpress.com/category/1/x.html", {
      aliexpress: { ...p.defaults, appKey: "k", appSecret: "s", trackingId: "t" },
    }),
    (e) => /product ID/.test(e.message) && e.openOptions === false,
  );
});

test("title cleanup", () => {
  const p = providerById("aliexpress");
  assert.equal(p.cleanTitle("USB-C Hub 7 in 1 - AliExpress 44"), "USB-C Hub 7 in 1");
  assert.equal(p.cleanTitle("USB-C Hub | AliExpress"), "USB-C Hub");
  assert.equal(p.cleanTitle("Aliexpress.com : Buy USB-C Hub on AliExpress"), "USB-C Hub");
});
