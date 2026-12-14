// İkinci Hepsiburada mağazası (hepsiburada2, K 28.11): HB ailesi yardımcıları, kimlik/env seçimi, mağazalar arası ürün dağılımı kuralı,
// yeni mağazada 404 ListingNotFound = boş liste, mağaza adları (buybox'ta iki mağazamız birbirini rakip saymaz).
import { isHb, hbSibling, catalogMp, hbEnvPrefix, mpLabel, channelName } from "../core/mp-family.ts";
import { heldVariants, siblingHeld, blocksSibling, SIBLING_BLOCKING } from "../core/mp-split.ts";
import { hbCreds, hbConfigured, hbClient, createHepsiburada } from "../marketplaces/hepsiburada.ts";
import { getMarketplace, marketplaceIds } from "../marketplaces/index.ts";
import { MARKETPLACES } from "../core/util.ts";
import { mapOrderStatus } from "../core/order-status.ts";
import { mpDiscInInvoice } from "../../lib/invoice-build.ts";

let fails = 0;
const check = (n: string, c: boolean, i: unknown = "") => { console.log(`${c ? "OK  " : "HATA"} ${n}${c ? "" : "  " + JSON.stringify(i)}`); if (!c) fails++; };

// --- Aile yardımcıları
check("isHb: iki mağaza", isHb("hepsiburada") && isHb("hepsiburada2") && !isHb("trendyol") && !isHb("pazarama") && !isHb(null) && !isHb(undefined));
check("hbSibling: karşılıklı, HB değilse null", hbSibling("hepsiburada") === "hepsiburada2" && hbSibling("hepsiburada2") === "hepsiburada" && hbSibling("trendyol") === null);
check("catalogMp: HB ailesi hepsiburada verisine düşer", catalogMp("hepsiburada2") === "hepsiburada" && catalogMp("hepsiburada") === "hepsiburada" && catalogMp("trendyol") === "trendyol");
check("hbEnvPrefix", hbEnvPrefix("hepsiburada") === "HB" && hbEnvPrefix("hepsiburada2") === "HB2");
check("etiketler (K 28.11)", mpLabel("hepsiburada") === "Hepsiburada ÖzSaray" && mpLabel("hepsiburada2") === "Hepsiburada Mardoni" && mpLabel("trendyol") === "Trendyol");
check("tedarikçi sipariş kanalı: iki HB mağazası = Hepsiburada", channelName("hepsiburada2") === "Hepsiburada" && channelName("hepsiburada") === "Hepsiburada" && channelName("trendyol") === "Trendyol");
check("kayıt defteri ve izinli pazaryerleri hepsiburada2 içerir", marketplaceIds.includes("hepsiburada2") && (MARKETPLACES as readonly string[]).includes("hepsiburada2"));
check("sipariş durumu: hepsiburada2 de HB tablosunu kullanır", mapOrderStatus("hepsiburada2", "Packaged").status === "ready" && mapOrderStatus("hepsiburada2", "Delivered").status === "delivered" && mapOrderStatus("hepsiburada2", "CancelledByMerchant").status === "cancelled");
check("fatura: HB indirimi iki mağazada da faturaya eklenmez", !mpDiscInInvoice("hepsiburada") && !mpDiscInInvoice("hepsiburada2") && mpDiscInInvoice("trendyol"));

// --- Kimlik / env seçimi (sır yazdırılmaz; yalnızca biçim denetlenir)
const KEYS = ["HB_MERCHANT_ID", "HB_USERNAME", "HB_PASSWORD", "HB_USER_AGENT", "HB_ENV", "HB_STORE_NAME", "HB2_MERCHANT_ID", "HB2_USERNAME", "HB2_PASSWORD", "HB2_SERVICE_KEY", "HB2_USER_AGENT", "HB2_ENV", "HB2_STORE_NAME"];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const clear = () => { for (const k of KEYS) delete process.env[k]; };
const restore = () => { clear(); for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v; };
const throwsMsg = (f: () => unknown) => { try { f(); return ""; } catch (e: any) { return String(e?.message ?? e); } };

clear();
process.env.HB_MERCHANT_ID = "m-old"; process.env.HB_USERNAME = "u-old"; process.env.HB_PASSWORD = "p-old"; process.env.HB_USER_AGENT = "ua-old"; process.env.HB_ENV = "prod"; process.env.HB_STORE_NAME = "ÖZSARAY";
check("hepsiburada: yalnızca HB_* okunur (HB2_* yokken)", hbCreds("hepsiburada").merchant === "m-old" && hbCreds("hepsiburada").user === "u-old" && hbCreds("hepsiburada").ua === "ua-old" && hbCreds("hepsiburada").prod && hbConfigured("hepsiburada"));
check("hepsiburada2: HB2_* yokken yapılandırılmamış, hata HB2_ adı verir", !hbConfigured("hepsiburada2") && /HB2_MERCHANT_ID/.test(throwsMsg(() => hbClient({ id: "hepsiburada2" }))));
check("hepsiburada2 yapılandırılmamışken hepsiburada bozulmaz", hbClient().MERCHANT === "m-old");
check("getMarketplace(hepsiburada2) env yokken hata fırlatır (öteki pazaryerleri etkilenmez)", /HB2_/.test(throwsMsg(() => getMarketplace("hepsiburada2"))));

// (a) servis anahtarı biçimi
process.env.HB2_MERCHANT_ID = "m-new"; process.env.HB2_SERVICE_KEY = "svc-key"; process.env.HB2_STORE_NAME = "Mardoni";
let c2 = hbCreds("hepsiburada2");
check("HB2 servis anahtarı: Basic auth = mağaza ID : anahtar", c2.user === "m-new" && c2.pass === "svc-key" && c2.merchant === "m-new" && hbConfigured("hepsiburada2"));
check("HB2 UA varsayılanı '<mağaza ID> - SelfIntegration'", c2.ua === "m-new - SelfIntegration", c2.ua);
check("HB2 ortamı yoksa HB_ENV'e düşer (prod)", c2.prod === true);
process.env.HB2_ENV = "sit"; check("HB2_ENV öncelikli", hbCreds("hepsiburada2").prod === false);
process.env.HB2_ENV = "prod"; process.env.HB2_USER_AGENT = "ozsaray dev";
check("HB2_USER_AGENT öncelikli", hbCreds("hepsiburada2").ua === "ozsaray dev");
// (b) kullanıcı adı + şifre biçimi
delete process.env.HB2_SERVICE_KEY; process.env.HB2_USERNAME = "m-new"; process.env.HB2_PASSWORD = "pw-new";
c2 = hbCreds("hepsiburada2");
check("HB2 kullanıcı adı/şifre biçimi", c2.user === "m-new" && c2.pass === "pw-new" && hbConfigured("hepsiburada2"));
check("iki mağaza birbirinin kimliğini kullanmaz", hbCreds("hepsiburada").merchant === "m-old" && hbCreds("hepsiburada2").merchant === "m-new" && hbCreds("hepsiburada").pass === "p-old");
check("mağaza adları ayrı (buybox: iki ad da 'biz')", hbCreds("hepsiburada").storeName === "ÖZSARAY" && hbCreds("hepsiburada2").storeName === "Mardoni");
check("adaptör kimliği ve etiketi", (() => { const m = createHepsiburada({ id: "hepsiburada2" }); const o = createHepsiburada(); return m.id === "hepsiburada2" && m.label === "Hepsiburada Mardoni" && o.id === "hepsiburada" && o.label === "Hepsiburada ÖzSaray"; })());

// --- İstek başlığı: HB2 kendi kimliğiyle gider
const realFetch = globalThis.fetch;
const seen: { url: string; auth: string; ua: string }[] = [];
globalThis.fetch = (async (url: any, init: any) => {
  seen.push({ url: String(url), auth: String(init?.headers?.Authorization ?? ""), ua: String(init?.headers?.["User-Agent"] ?? "") });
  if (/listing-external/.test(String(url)) && /merchantid\/m-new/.test(String(url))) return new Response(JSON.stringify({ code: 404, message: "ListingNotFoundException", success: false }), { status: 404 });
  return new Response(JSON.stringify({ listings: [], totalCount: 0 }), { status: 200 });
}) as typeof fetch;
try {
  const ls = await createHepsiburada({ id: "hepsiburada2" }).loadListings();
  check("yeni mağaza: 404 ListingNotFound boş liste (hata değil)", Array.isArray(ls) && ls.length === 0, ls);
  const s0 = seen[0];
  check("HB2 isteği HB2 kimliğiyle (prod uç, Basic mağaza:parola, UA)", /^https:\/\/listing-external\.hepsiburada\.com\/listings\/merchantid\/m-new/.test(s0.url) && s0.auth === "Basic " + Buffer.from("m-new:pw-new").toString("base64") && s0.ua === "ozsaray dev", s0);
  seen.length = 0;
  await createHepsiburada().loadListings();
  check("hepsiburada isteği kendi kimliğiyle", /merchantid\/m-old/.test(seen[0].url) && seen[0].auth === "Basic " + Buffer.from("u-old:p-old").toString("base64") && seen[0].ua === "ua-old", seen[0]);
  // 404 ama ListingNotFound DEĞİL: hata olarak kalır
  globalThis.fetch = (async () => new Response("kötü", { status: 404 })) as typeof fetch;
  check("başka 404 hata olarak yükselir", await createHepsiburada({ id: "hepsiburada2" }).loadListings().then(() => false, (e: any) => / 404 /.test(e.message)));
} finally { globalThis.fetch = realFetch; restore(); }

// --- Mağazalar arası dağılım: bir ürün tek HB mağazasında
check("engelleyen durumlar", ["live", "sent", "queued", "pending_approval", "error"].every(blocksSibling) && !blocksSibling("rejected") && !blocksSibling("closed") && !blocksSibling("gone") && !blocksSibling(null) && SIBLING_BLOCKING.length === 5);
check("heldVariants: yalnızca engelleyen durumdaki varyantlar", (() => {
  const h = heldVariants([{ variant_id: "a", status: "live" }, { variant_id: "b", status: "closed" }, { variant_id: "c", status: "error" }, { variant_id: "d", status: "rejected" }, { variant_id: null, status: "live" }, { variant_id: "e", status: "pending_approval" }]);
  return h.has("a") && h.has("c") && h.has("e") && !h.has("b") && !h.has("d") && h.size === 3;
})());
// Sahte veritabanı: marketplace_listings(marketplace, variant_id, status)
const fakeDb = (rows: { marketplace: string; variant_id: string; status: string }[], fail = false, appState: Record<string, string> = {}) => ({
  from: (t: string) => {
    const f: Record<string, any> = {};
    const q: any = { select: () => q, eq: (k: string, v: any) => { f[k] = v; return q; }, in: (k: string, v: any[]) => { f[`in:${k}`] = v; return q; },
      maybeSingle: async () => ({ data: t === "app_state" && appState[f.key] != null ? { value: appState[f.key] } : null }), // mağaza akışı ayarı (K 14.12)
      then: (res: any) => res(fail ? { error: { message: "bağlantı yok" } } : { data: rows.filter((r) => r.marketplace === f.marketplace && f["in:variant_id"].includes(r.variant_id) && f["in:status"].includes(r.status)) }) };
    return q;
  },
});
const rowsDb = [
  { marketplace: "hepsiburada", variant_id: "v1", status: "live" },
  { marketplace: "hepsiburada", variant_id: "v2", status: "closed" },
  { marketplace: "hepsiburada2", variant_id: "v3", status: "queued" },
  { marketplace: "trendyol", variant_id: "v4", status: "live" },
];
const h2 = await siblingHeld(fakeDb(rowsDb), "hepsiburada2", ["v1", "v2", "v3", "v4", "v5"]);
check("hepsiburada2'ye gönderim: ÖzSaray'da yayında olan v1 tutulur; kapalı v2, Trendyol'daki v4 serbest; kendi v3 tutulmaz", h2.has("v1") && !h2.has("v2") && !h2.has("v3") && !h2.has("v4") && h2.size === 1, [...h2]);
const h1 = await siblingHeld(fakeDb(rowsDb), "hepsiburada", ["v1", "v2", "v3", "v5"]);
check("tersi: ÖzSaray'a gönderim: Mardoni'deki v3 tutulur (eski mağazaya yeni mağazadaki ürün gitmez)", h1.has("v3") && !h1.has("v1") && h1.size === 1, [...h1]);
check("Trendyol/HB dışı: kural işlemez", (await siblingHeld(fakeDb(rowsDb), "trendyol", ["v1", "v3"])).size === 0 && (await siblingHeld(fakeDb(rowsDb), "pazarama", ["v1"])).size === 0);
check("boş liste: sorgu yok", (await siblingHeld(fakeDb(rowsDb, true), "hepsiburada2", [])).size === 0);
check("okuma hatası: gönderim durur (güvenli taraf)", await siblingHeld(fakeDb(rowsDb, true), "hepsiburada2", ["v1"]).then(() => false, (e: any) => /gönderim durduruldu/.test(e.message)));
const many = Array.from({ length: 450 }, (_, i) => `x${i}`);
check("200'lük parçalar (450 varyant)", (await siblingHeld(fakeDb([{ marketplace: "hepsiburada", variant_id: "x449", status: "live" }]), "hepsiburada2", many)).has("x449"));
// K 14.12: mağazalardan biri kendi tedarikçi akışıyla çalışıyorsa (mp_source) kural iki yönde de uygulanmaz
{
  const st = { "mp_source:hepsiburada2": JSON.stringify({ supplier: "bezos", url_env: "BEZOS_MARDONI_XML" }) };
  check("mp_source (Mardoni): Mardoni'ye gönderimde ÖzSaray ilanı engellemez", (await siblingHeld(fakeDb(rowsDb, false, st), "hepsiburada2", ["v1", "v2"])).size === 0);
  check("mp_source (Mardoni): ÖzSaray'a gönderimde Mardoni ilanı engellemez", (await siblingHeld(fakeDb(rowsDb, false, st), "hepsiburada", ["v3"])).size === 0);
  check("mp_source yok: kural sürer", (await siblingHeld(fakeDb(rowsDb, false, {}), "hepsiburada2", ["v1"])).has("v1"));
}

// --- Buybox: iki mağazamız birbirini rakip saymaz (her mağaza kendi adıyla bulunur)
{
  clear();
  process.env.HB_MERCHANT_ID = "m-old"; process.env.HB_USERNAME = "u-old"; process.env.HB_PASSWORD = "p-old"; process.env.HB_STORE_NAME = "ÖZSARAY";
  process.env.HB2_MERCHANT_ID = "m-new"; process.env.HB2_SERVICE_KEY = "k"; process.env.HB2_STORE_NAME = "Mardoni";
  const offers = [{ rank: 1, merchantName: "Mardoni", price: 90 }, { rank: 2, merchantName: "ÖZSARAY", price: 100 }, { rank: 3, merchantName: "Rakip A", price: 110 }];
  globalThis.fetch = (async (url: any) => {
    const u = String(url);
    if (/buybox-orders/.test(u)) return new Response(JSON.stringify({ variants: [{ sku: "HBV1", buyboxOrders: offers }] }), { status: 200 });
    return new Response(JSON.stringify({ listings: [{ merchantSku: "S1", hepsiburadaSku: "HBV1", price: 100, availableStock: 5, isSalable: true }], totalCount: 1 }), { status: 200 });
  }) as typeof fetch;
  try {
    const a = createHepsiburada(); await a.loadListings();
    const r1 = await a.buybox!(["S1"]);
    check("buybox ÖzSaray: Mardoni teklifi rakip sayılmaz, kendi adıyla bulunur", r1.length === 1 && r1[0].order === 2 && r1[0].price === 100 && r1[0].second === 110 && r1[0].multiple === true, r1);
    // Mardoni tarafı: kendi adı Mardoni, ÖzSaray rakip sayılmaz
    process.env.HB2_STORE_NAME = "Mardoni"; process.env.HB_STORE_NAME = "ÖZSARAY";
    const b = createHepsiburada({ id: "hepsiburada2" }); await b.loadListings();
    const r2 = await b.buybox!(["S1"]);
    check("buybox Mardoni: kendi adıyla bulunur, ÖzSaray rakip sayılmaz", r2.length === 1 && r2[0].order === 1 && r2[0].price === 90 && r2[0].second === 110, r2);
  } finally { globalThis.fetch = realFetch; restore(); }
}

if (fails) { console.log(`\n${fails} test HATALI`); process.exit(1); }
console.log("\nmp-family testleri tamam");
