// Mağazaya özel tedarikçi akışı (K 14.12, migration 107): Mardoni yalnızca kendi Bezos bağlantısındaki ürünleri, o bağlantının
// iskontolu maliyeti ve stoğuyla satar. Ayar yoksa hiçbir şey değişmez.
import { parseMpSourceCfg, applyMpSource, filterProductsByMpSource, loadMpSource, applyMinSale, loadMinSalePrice, type MpSrc } from "../core/mp-source.ts";
import { rowsFromPayloads, pruneSafe } from "../mp-source.ts";
import { supplierPayload, itemsToGroups } from "../../lib/supplier-xml.ts";

let fails = 0;
const check = (n: string, c: boolean, i: unknown = "") => { console.log(`${c ? "OK  " : "HATA"} ${n}${c ? "" : "  " + JSON.stringify(i)}`); if (!c) fails++; };

// --- Ayar
check("ayar: geçerli", JSON.stringify(parseMpSourceCfg('{"supplier":"bezos","url_env":"BEZOS_MARDONI_XML"}')) === JSON.stringify({ supplier: "bezos", url_env: "BEZOS_MARDONI_XML" }));
check("ayar: bağlantı ayarın içine yazılamaz (yalnızca env adı)", parseMpSourceCfg({ supplier: "bezos", url_env: "https://x" }) === null);
check("ayar: bozuk JSON", parseMpSourceCfg("{") === null && parseMpSourceCfg(null) === null);

// --- Varyanta uygulama
const src = new Map<string, MpSrc>([["v1", { cost: 120, stock: 7, active: true }], ["v2", { cost: 50, stock: 9, active: false }], ["v3", { cost: 0, stock: 5, active: true }]]);
const base = { id: "v1", stock: 100, reserved: 2, cost_price: 200 };
check("ayar yok: varyant aynen", applyMpSource(null, "v1", base) === base);
{ const v = applyMpSource(src, "v1", base); check("akışta: maliyet ve stok akıştan, rezerv korunur", v?.cost_price === 120 && v?.stock === 7 && (v as any).reserved === 2, v); }
check("akışta yok: satılmaz (null)", applyMpSource(src, "vX", base) === null);
check("akışta durum=0: stok 0", applyMpSource(src, "v2", { ...base, id: "v2" })?.stock === 0);
check("maliyeti 0: satılmaz", applyMpSource(src, "v3", { ...base, id: "v3" }) === null);
check("varyant kimliği yok: satılmaz", applyMpSource(src, null, base) === null);

// --- Gönderim süzgeci
{
  const prods = [
    { id: "p1", product_variants: [{ id: "v1", stock: 1, cost_price: 1 }, { id: "vX", stock: 5, cost_price: 1 }] },
    { id: "p2", product_variants: [{ id: "vY", stock: 5, cost_price: 1 }] },
  ];
  const f = filterProductsByMpSource(src, prods);
  check("gönderim: yalnızca akıştaki varyantlar", f.products.length === 1 && f.products[0].product_variants!.length === 1 && f.products[0].product_variants![0].stock === 7, f);
  check("gönderim: hiç varyantı kalmayan ürün düşer", f.dropped === 1);
  check("gönderim: ayar yoksa liste aynı", filterProductsByMpSource(null, prods).products === prods);
}

// --- XML -> satırlar: içe aktarmayla aynı kural (KDV hariç fiyat * (1 + kdv), varyant fiyatı, varyant kodu)
{
  const sup: any = { code: "bezos", price_includes_vat: false, default_vat: 20, mapping: { stok_kodu: "model", isim: "title", alis_fiyat: "cost_price", kdv: "vat_rate", stok: "stock", durum: "status", "varyasyonlar.varyasyon.kod": "variant_sku", "varyasyonlar.varyasyon.stok": "stock", "varyasyonlar.varyasyon.var_fiyat": "cost_price" } };
  const items = [
    { stok_kodu: "FTCKLK001", isim: "ANC Kulaklık", alis_fiyat: "665,53", kdv: "20", stok: "991", durum: "1" },
    { stok_kodu: "RPPN06K", isim: "PARMA Halı", alis_fiyat: "1154,01", kdv: "10", durum: "1", varyasyonlar: { varyasyon: [{ kod: "PN06K08080", stok: "309", var_fiyat: "1154,02" }, { kod: "PN06K300400", stok: "4", var_fiyat: "11283,00" }] } },
  ];
  const payloads = itemsToGroups(items, sup.mapping).map((g) => supplierPayload(g, sup, new Set()).payload).filter(Boolean);
  const rows = rowsFromPayloads(payloads);
  const by = new Map(rows.map((r) => [r.sku, r]));
  check("XML: basit ürün KDV eklenir (665,53 * 1,20)", by.get("FTCKLK001")?.cost === 798.64 && by.get("FTCKLK001")?.stock === 991, rows);
  check("XML: varyant kendi fiyatıyla (11283 * 1,10)", by.get("PN06K300400")?.cost === 12411.3 && by.get("PN06K300400")?.stock === 4, rows);
  check("XML: varyant kodu sipariş kodu", by.has("PN06K08080") && !by.has("RPPN06K"), [...by.keys()]);
}

// --- Bozuk indirme koruması
check("silme: ilk çalıştırma", pruneSafe(0, 10));
check("silme: normal değişim", pruneSafe(1000, 900));
check("silme: yarıdan fazla küçüldü -> silinmez", !pruneSafe(1000, 400));

// --- Okuma: ayar varsa tablo, okuma hatası atılır (güvenli taraf: tüm katalog gönderilmez)
const fakeDb = (state: string | null, rows: any[], fail = false) => ({
  from: (t: string) => {
    const q: any = { select: () => q, eq: () => q, order: () => q, range: async () => (fail ? { data: null, error: { message: "yok" } } : { data: rows, error: null }),
      maybeSingle: async () => ({ data: t === "app_state" && state != null ? { value: state } : null, error: null }) };
    return q;
  },
});
check("okuma: ayar yok -> null", (await loadMpSource(fakeDb(null, []), "hepsiburada2")) === null);
{ const m = await loadMpSource(fakeDb('{"supplier":"bezos","url_env":"X"}', [{ variant_id: "v1", cost_price: "10.5", stock: 3, active: true }]), "hepsiburada2"); check("okuma: satırlar", m?.get("v1")?.cost === 10.5 && m?.get("v1")?.stock === 3); }
check("okuma hatası: atılır", await loadMpSource(fakeDb('{"supplier":"bezos","url_env":"X"}', [], true), "hepsiburada2").then(() => false, () => true));
check("bozuk ayar: atılır (senkron durur)", await loadMpSource(fakeDb("{bozuk", []), "hepsiburada2").then(() => false, () => true));

// --- Taban satış fiyatı (K 15.12: 70 TL)
check("taban: altı tabana çekilir", applyMinSale(54.9, 70) === 70);
check("taban: üstü aynen", applyMinSale(129.9, 70) === 129.9);
check("taban: ayar yok", applyMinSale(20, null) === 20);
check("taban okuma: değer", (await loadMinSalePrice({ from: () => { const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { value: "70" }, error: null }) }; return q; } }, "hepsiburada2")) === 70);
check("taban okuma: yok -> null", (await loadMinSalePrice({ from: () => { const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: null, error: null }) }; return q; } }, "hepsiburada2")) === null);

if (fails) { console.log(`\n${fails} test başarısız`); process.exit(1); }
