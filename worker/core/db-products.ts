// Faz 4: ürün veritabanından pazaryerine (tüm tedarikçiler).
//  - dbInventory: veritabanından gönderilmiş ilanların stok/fiyatı (BayilikXML ilanları XML akışında kalır)
//  - processSendJobs: paneldeki "Pazaryerine gönder" kuyruğu (jobs: send_products:<pazaryeri>) -> ürün açma
// Ürün pazaryerinde doğrulanmadan "yayında" sayılmaz: gönderilen ilan "sent" olur, durumu sonraki senkronlarda pazaryerinden okunur.
import { breakdown, calcPrice, competitivePrice, existingPriceSafe, type CompBand, type CompInfo, type PricingConfig } from "../pricing.ts";
import { applyRules, type PricingRule } from "../pricing-rules.ts";
import type { InventoryItem, Listing, Marketplace, NewProduct } from "../marketplaces/types.ts";
import { normTitle, normFull, readAll, loadExclusions } from "./util.ts";
import { salePriceOf } from "./sale-price.ts";
import { contentChanges, fpOf, type ContentFp } from "./content-diff.ts";
import { marginFor, type DynMargin } from "./dynamic-margin.ts";
import { isRealGtin } from "../marketplaces/amazon.ts";
import { loadBrandMatcher, neutralizeCompat } from "./brand-risk.ts";
import { genderOf } from "./attr-infer.ts";
import { isHb, catalogMp } from "./mp-family.ts";
import { siblingHeld } from "./mp-split.ts";
import { loadMpSource, applyMpSource, filterProductsByMpSource, loadMinSalePrice, applyMinSale } from "./mp-source.ts";
import { tySafeCheck, parseTySafe, brandKey, TY_NOBRAND, type TySafeCfg } from "./ty-safe.ts";
import { pzBrandGate, loadPzPrefixes } from "./pz-brand.ts";
// K 27.11: iki görsel model fotoğraf/ambalaj/metinde marka görmedi (worker/vision-attrs.ts) -> Trendyol "Ürünümün Markası Yok"
const noBrandOk = (p: any) => String(p?.attributes?.["Markasız doğrulandı"] ?? "").toLocaleLowerCase("tr") === "evet";
import { trendyolRuleBlock, inScopeAny, inScopeForSend, vatSuspect, toyMismatch, adultMismatch } from "../../lib/scope.ts";

export type DbCtx = {
  minSalePrice?: number | null; // K 15.12 taban satış fiyatı (app_state min_sale_price:<pazaryeri>)
  db: any; mp: Marketplace; marketplaceId: string; cfg: PricingConfig; rules: PricingRule[]; fx: Record<string, number>;
  minStock: number; policy: string; catMap: Map<string, any>; existing: Set<string>; lsBy: Map<string, Listing>; lsTitles: Set<string>;
  linked: Set<string>; predict: ((title: string, xmlCategory: string) => any) | null; skip: (why: string) => void; defaultVatRate: number;
  leafMatch?: ((title: string, supplierCategory: string) => { categoryId: string; categoryName: string; score: number } | null) | null; // kategori ağacından başlıkla (son çare)
  pathMatch?: ((supplierCategory: string, title: string) => { categoryId: string; categoryName: string; score: number } | null) | null; // tedarikçi kategori yolundan (HB ağacına benzer)
  clean?: (title: string, description: string) => { title: string; description: string }; // yasaklı kelime / marka eki temizliği
  shipFor?: ((desi: number | null) => number) | null; // desi tarifesi (Hepsiburada): ürünün desisine göre kargo, yoksa cfg.shippingCost
  shipCfg?: ((desi: unknown) => Partial<PricingConfig> | null) | null; // Trendyol: firma + barem + desi (worker/core/trendyol-cargo.ts); shipFor'dan önce gelir
  overrides?: Map<string, any>; // product_overrides (ilan anahtarı -> elle fiyat / gizle)
  econ?: Map<string, { cost: number; comm: number; pcfg: PricingConfig; price: number }>; // ilan başına maliyet/komisyon (buybox kâr hesabı)
  // Duruma göre marj: ayar + ilan -> başka satıcı var mı (listing_buybox.multiple); active=false ise yalnızca karşılaştırma (stats.marginSim)
  dyn?: { cfg: DynMargin; active: boolean; comp: Map<string, boolean> } | null;
  // Rekabet fiyatı (K 20.11, settings.competitive_pricing): açıksa fiyat pricing.ts competitivePrice ile (buybox rakip fiyatı + %15-20 marj)
  comp?: { band: CompBand; map: Map<string, CompInfo> } | null;
  scopeText?: Map<string, { cat: string; title: string }>; // ilan -> tedarikçi kategori yolu + başlık (faaliyet kapsamı)
  scopeActive?: boolean; // app_state.scope_filter = "on": kapsam dışı ürün gönderilmez
  sources?: Set<string> | null; // SYNC_SOURCES: yalnızca bu kaynakların ilanları stok/fiyat alır (sunucu, geçişe kadar)
};

// Görsel adının kök kısmı (tedarikçi CDN'i: "...-model-1-12345-sw1024sh1024.webp" -> "...-model")
const imageBase = (u?: string) => String(u ?? "").replace(/^.*\//, "").replace(/-\d+-\d+-sw.*$/, "").replace(/\.[a-z]+$/i, "");
const firstImage = (x: any) => [...(x.product_images ?? [])].sort((a: any, b: any) => a.position - b.position)[0]?.url;
// Başlığa model kodu: "TCX-LLM-HDY0677" -> "HDY0677" (en fazla 100 karakter)
function withModel(title: string, ref: string, barcode?: string | null) {
  const parts = String(ref ?? "").split("-").filter(Boolean);
  let code = (parts.length > 1 && parts[parts.length - 1].length >= 4 ? parts[parts.length - 1] : parts.join("-")).replace(/^TCX/i, "");
  // Kod okunur değilse (Türkçe harf, tire, 14+ karakter: "XXUCZZZ20WSİLİKONTABANCASI-4") barkod kullanılır; Trendyol tireli eki marka sanıyor
  if (!/^[A-Za-z0-9]{3,13}$/.test(code)) code = String(barcode ?? "").replace(/[^A-Za-z0-9]/g, "");
  if (!code || title.toLowerCase().includes(code.toLowerCase())) return title;
  return `${title.slice(0, 100 - code.length - 1).trim()} ${code}`;
}
// Ürüne elle girilen özellikler (panel: Gönderilemeyenler) tedarikçi varsayılanını ezer; kategori anahtarı özellik değildir
// Ürün kaydındaki özellikler -> pazaryerine giden değerler. "Ad@pazaryeri" (formda o pazaryerinin listesinden ayrıca seçilen değer) o pazaryerinde
// "Ad"ı ezer, diğerinde yok sayılır. Pazaryeri kategori anahtarları ("Trendyol kategori", "Hepsiburada kategori adı") özellik değildir.
const CAT_KEY = /^((trendyol|hepsiburada|amazon) kategori|satış fiyatı(@|$))/i;
const productAttrs = (a: any, mp?: string): Record<string, string> => {
  const src = Object.entries(a && typeof a === "object" && !Array.isArray(a) ? a : {}).filter(([k, v]) => !CAT_KEY.test(k) && typeof v === "string" && v.trim()) as [string, string][];
  const out: Record<string, string> = Object.fromEntries(src.filter(([k]) => !k.includes("@")));
  for (const [k, v] of src) { const i = k.lastIndexOf("@"); if (i > 0 && mp && k.slice(i + 1).toLowerCase() === mp) out[k.slice(0, i)] = v; }
  return out;
};
const CODE_RE = /^[A-Za-z0-9ÇĞİÖŞÜçğıöşü._-]{1,40}$/;
// Kod gövdesi: sondaki "-1".."-99" atılır (migration 056 product_code_siblings ile aynı kural)
export const codeStem = (sku: string) => String(sku ?? "").replace(/-\d{1,2}$/, "");
// Kopyalardan gönderilecek: stokta (en az minStock) olanların en ucuzu; eşitse en kısa/küçük kod (ana kod önce). Stokta yoksa en ucuzu.
export function pickCodeWinner(list: { id: string; sku: string; cost: any; stock: any }[], minStock = 1) {
  const sorted = [...list].filter((x) => Number(x.cost) > 0).sort((a, b) => Number(a.cost) - Number(b.cost) || a.sku.length - b.sku.length || a.sku.localeCompare(b.sku));
  const w = sorted.find((x) => Number(x.stock) >= Math.max(1, minStock)) ?? sorted[0];
  return w ? { id: w.id, sku: w.sku } : null;
}
const supplierOf = (source: string) => String(source ?? "").replace(/^xml:/, "");
// Pazaryerindeki anahtar: BayilikXML ürünleri mağaza kuralıyla "OS13-" + SKU, diğerleri varyant barkodu
const HB_MALE_JEWELRY: Record<string, { id: string; name: string }> = { "60001608": { id: "60004719", name: "Küpe" }, "60001609": { id: "60004718", name: "Kolye" }, "60001611": { id: "60004729", name: "Bileklik" }, "60001620": { id: "60004717", name: "Yüzük" } };
export const listingKeyOf = (source: string, variant: { sku: string; barcode: string | null }) =>
  source === "xml:bayilik" ? `OS13-${variant.sku}` : variant.barcode ?? "";

// Fiyat: tedarikçi maliyeti (döviz çevrilir) + pazaryeri komisyonu + akıllı kâr kuralları
export function priceFor(ctx: Pick<DbCtx, "fx" | "cfg" | "catMap" | "mp" | "marketplaceId" | "rules" | "shipFor" | "shipCfg" | "dyn" | "comp" | "skip" | "minSalePrice">, p: any, v: any, key: string | null, stock: number, catName?: string | null) {
  const r = priceFor0(ctx, p, v, key, stock, catName);
  // K 15.12 taban satış fiyatı: formül fiyatı altındaysa tabana (elle girilen sabit fiyat hariç)
  if (r.ok && !("fixed" in r && r.fixed) && ctx.minSalePrice && r.price < ctx.minSalePrice) return { ...r, price: applyMinSale(r.price, ctx.minSalePrice), minSale: true };
  return r;
}
function priceFor0(ctx: Pick<DbCtx, "fx" | "cfg" | "catMap" | "mp" | "marketplaceId" | "rules" | "shipFor" | "shipCfg" | "dyn" | "comp" | "skip">, p: any, v: any, key: string | null, stock: number, catName?: string | null) {
  const cost0 = Number(v.cost_price ?? p.cost_price) * (ctx.fx[p.currency ?? "TRY"] ?? 0);
  const cost = Number.isFinite(cost0) && cost0 > 0 ? cost0 : 0;
  // Ürün formunda girilen satış fiyatı (KDV dahil; "Satış fiyatı@hepsiburada" o pazaryerinde ezer): olduğu gibi gider (K, 28.10:
  // "fiyatı yazarsam o fiyat, zarar etse bile karışma"). Maliyet yoksa da gider. Boşsa formül.
  const fixed = salePriceOf(p.attributes, catalogMp(ctx.marketplaceId));
  if (!(cost > 0) && !(fixed > 0)) return { ok: false as const, reason: "maliyet yok", cost, comm: ctx.cfg.commissionRate, pcfg: ctx.cfg };
  const panelRate = ctx.catMap.get(p.category)?.commission_rate;
  // Kategori ipucu: pazaryeri kategori adı (gönderimde bulunan) ya da Trendyol'da öğrenilen ad; oran tablosu olan adaptör kullanır (HB EK.4)
  const hintCat = catName ?? (ctx.marketplaceId !== "trendyol" ? String(p.attributes?.["Trendyol kategori adı"] ?? "") : "");
  const comm = ctx.mp.commission(key, p.category ?? "", panelRate != null ? Number(panelRate) : null, ctx.cfg.commissionRate, { category: hintCat, title: p.title }).rate;
  const base: PricingConfig = { ...ctx.cfg, vatRate: Number(p.vat_rate ?? 20) / 100, ...(ctx.shipCfg?.(p.desi) ?? (ctx.shipFor ? { shippingCost: ctx.shipFor(p.desi != null ? Number(p.desi) : null) } : {})) };
  const pcfg = ctx.rules.length ? applyRules(base, ctx.rules, { cost, supplier: supplierOf(p.source), category: p.category, brand: p.brand, stock }).cfg : base;
  if (fixed > 0) {
    const loss = !(cost > 0) || breakdown(fixed, cost, pcfg, comm).net <= 0;
    return { ok: true as const, price: Math.round(fixed * 100) / 100, cost, comm, pcfg, fixed: true, loss };
  }
  if (ctx.comp) {
    const c = competitivePrice(cost, pcfg, comm, key != null ? ctx.comp.map.get(key) : undefined, ctx.comp.band);
    if (!c.ok) return { ok: false as const, reason: c.reason ?? "fiyat hesaplanamadı", cost, comm, pcfg };
    return { ok: true as const, price: c.price, cost, comm, pcfg, note: c.note };
  }
  const r = calcPrice(cost, pcfg, comm);
  if (!r.ok) return { ok: false as const, reason: r.reason ?? "fiyat hesaplanamadı", cost, comm, pcfg };
  // Duruma göre marj (dynamic-margin.ts): açıksa fiyat bununla; kapalıyken "alt" yalnızca önizleme karşılaştırması içindir
  if (ctx.dyn) {
    const m = marginFor(ctx.dyn.cfg, { competition: key != null ? ctx.dyn.comp.get(key) : undefined, price: r.price });
    const dcfg = { ...pcfg, netMarginMin: m };
    const r2 = calcPrice(cost, dcfg, comm);
    if (r2.ok && ctx.dyn.active) return { ok: true as const, price: r2.price, cost, comm, pcfg: dcfg, margin: m, floor: r.price };
    if (r2.ok) return { ok: true as const, price: r.price, cost, comm, pcfg, alt: r2.price, margin: m };
  }
  return { ok: true as const, price: r.price, cost, comm, pcfg };
}

export async function dbInventory(ctx: DbCtx): Promise<{ items: InventoryItem[]; stats: Record<string, number> }> {
  const items: InventoryItem[] = [];
  const stats: Record<string, number> = { listings: 0, updated: 0, zeroed: 0, notLive: 0 };
  // Kademeli zam: Türkiye günü; gün başı fiyatı ilk görüldüğünde yazılır
  const rampDay = new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
  const rampRows: { k: string; p: number }[] = [];
  // Tedarikçi kod kopyaları (migration 057): grupta stokta en ucuz ilan dışındakilere stok 0 (fiyat yine güncellenir)
  const dupLosers = new Set<string>();
  {
    const r = await readAll<{ listing_key: string }>((a, b) => ctx.db.rpc("dup_listing_losers", { p_mp: ctx.marketplaceId, p_min_stock: ctx.minStock }).order("listing_key").range(a, b));
    if (!r.error) for (const x of r.data) dupLosers.add(x.listing_key);
    else { console.error("kopya ilanlar okunamadı:", r.error.message); (stats as any).duplicateError = r.error.message.slice(0, 200); }
  }
  // K 15.11 engel listesi (Trendyol'da Toptancım kapalı): ilan arşivden geri çıkmış olsa da stok 0 gider (17.11: 2.956 ilan "stok geldi" ile açılmış, 2.420'si stoklu satıştaydı)
  const excl = await loadExclusions(ctx.db, ctx.marketplaceId);
  // K 14.12 mağazaya özel tedarikçi akışı (migration 107): ayar varsa yalnızca akıştaki varyantlar satılır, maliyet/stok akıştan
  const mpSrc = await loadMpSource(ctx.db, ctx.marketplaceId);
  if (mpSrc) (stats as any).mpSource = mpSrc.size;
  ctx.minSalePrice = await loadMinSalePrice(ctx.db, ctx.marketplaceId);
  // Anahtar sıralı sayfalama (OFFSET sırasız ve derin sayfada yavaştı: ilan atlanabilir/çift gelebilirdi)
  for (let last = ""; ; ) {
    // Yük altında zaman aşımı: 3 deneme, artan bekleme. 27.11: hata sessizce "bitti" sayılıyordu, 6815/6859/7060 turlarında
    // anahtar sırasında sonraki ilanlar (HS.., TCX..) hiç değerlendirilmedi ve özette hata yoktu.
    let res: any;
    for (let t = 1; ; t++) {
      res = await ctx.db.from("marketplace_listings")
        .select("listing_key, product_id, variant_id, price_day, price_day_base, product_variants(stock, reserved, cost_price), products(source, status, cost_price, currency, vat_rate, category, brand, desi, title, attributes)")
        .eq("marketplace", ctx.marketplaceId).not("variant_id", "is", null).gt("listing_key", last).order("listing_key").limit(1000);
      if (!res.error || t >= 3 || res.error.code === "42P01") break;
      await new Promise((r) => setTimeout(r, 3000 * t));
    }
    const { data, error } = res;
    if (error && error.code !== "42P01") { // tablo yoksa (migration 013 öncesi) sessizce geç; başka hata özete (zero_unlinked da kapanır)
      (stats as any).error = `ilan tablosu okunamadı (kesik tarama, son anahtar ${last}): ${String(error.message).slice(0, 150)}`;
      break;
    }
    if (!data?.length) break;
    last = (data as any[])[data.length - 1].listing_key;
    for (const r of data as any[]) {
      const p = r.products, v0 = r.product_variants, key = r.listing_key as string;
      if (!p || !v0 || p.source === "xml:bayilik") continue; // BayilikXML ilanları XML akışında
      if (p.source === "manual") continue; // K 14.11: elle eklediği ürünlerin fiyat ve stoğu tamamen K'da, senkron göndermez
      if (ctx.sources && !ctx.sources.has(p.source)) continue; // kısmi senkron: başka sistemin yönettiği ilan
      stats.listings++;
      ctx.linked.add(key); // "XML'den kalkan" sayılıp stoğu sıfırlanmasın
      ctx.scopeText?.set(key, { cat: p.category ?? "", title: p.title ?? "" }); // faaliyet kapsamı (lib/scope.ts): pazaryeri kategorisi yoksa tedarikçi yolu
      const ls = ctx.lsBy.get(key);
      if (!ls || (ls.status ?? "active") !== "active") { stats.notLive++; continue; } // onay bekleyen / kapalı ilana gönderilemez
      const v = applyMpSource(mpSrc, r.variant_id, v0);
      if (!v) { items.push({ id: key, price: null, quantity: 0 }); stats.zeroed++; (stats as any).mpSourceMissing = ((stats as any).mpSourceMissing ?? 0) + 1; continue; } // mağazanın akışında yok: satılmaz
      const avail = Math.max(0, Number(v.stock ?? 0) - Number(v.reserved ?? 0));
      const ov = ctx.overrides?.get(key);
      if (ov?.hidden) { items.push({ id: key, price: null, quantity: 0 }); stats.zeroed++; continue; } // panelde gizlenen ilan
      const pr = priceFor(ctx, p, v, key, avail);
      if (!pr.ok) { items.push({ id: key, price: null, quantity: 0 }); stats.zeroed++; ctx.skip(`veritabanı ürünü: ${pr.reason} (stok 0)`); continue; }
      if ("loss" in pr && pr.loss) stats.fixedLoss = (stats.fixedLoss ?? 0) + 1; // elle girilen fiyat zararda (bilgi; fiyat yine gider)
      // Duruma göre marj karşılaştırması (kapalıyken): ilandaki bugünkü fiyat -> yeni kuralın hedef fiyatı
      if ("alt" in pr && pr.alt != null && Number(ls.price) > 0) {
        const cur = Number(ls.price), d = (pr.alt - cur) / cur;
        stats.simN = (stats.simN ?? 0) + 1;
        if (Math.abs(d) < 0.005) stats.simSame = (stats.simSame ?? 0) + 1;
        else if (d > 0) { stats.simUp = (stats.simUp ?? 0) + 1; stats.simUpPct = (stats.simUpPct ?? 0) + d; if (d > 0.1) stats.simUp10 = (stats.simUp10 ?? 0) + 1; }
        else { stats.simDown = (stats.simDown ?? 0) + 1; stats.simDownPct = (stats.simDownPct ?? 0) - d; if (d < -0.1) stats.simDown10 = (stats.simDown10 ?? 0) + 1; }
        const c = key != null ? ctx.dyn?.comp.get(key) : undefined;
        const g = c === true ? "simComp" : c === false ? "simAlone" : "simBand";
        stats[g] = (stats[g] ?? 0) + 1;
        // Bugünkü kuralın hedefi (40 TL / %10) ile yeni kuralın hedefi arasındaki fark (toplam satış fiyatı)
        stats.simSumCur = (stats.simSumCur ?? 0) + pr.price; stats.simSumAlt = (stats.simSumAlt ?? 0) + pr.alt; stats.simSumLive = (stats.simSumLive ?? 0) + cur;
      }
      // Elle fiyat (panel: Rekabet / Ürün istisnaları): zarar ettiriyorsa uygulanmaz
      const ovPrice = ov?.price_override ? Number(ov.price_override) : null;
      const ovOk = ovPrice != null && ovPrice > 0 && breakdown(ovPrice, pr.cost, pr.pcfg, pr.comm).net > 0;
      if (ovPrice != null && !ovOk) { stats.overrideLoss = (stats.overrideLoss ?? 0) + 1; ctx.skip("elle fiyat zarar ettiriyor: formül fiyatı kullanıldı"); }
      // Formda girilen satış fiyatı olduğu gibi gider (smart politikanın kademeli düşüşü uygulanmaz)
      let sendPrice = ovOk ? ovPrice : "fixed" in pr && pr.fixed ? pr.price : existingPriceSafe(ctx.policy, Number(ls.price), pr.price, pr.cost, pr.pcfg, pr.comm);
      // Kademeli zam (migration 064): duruma göre marjdan gelen artış gün başı fiyatının en fazla ramp (%5) üstüne; eski kural (en az 40 TL / %10) altına inilmez
      if (!ovOk && !("fixed" in pr && pr.fixed) && "floor" in pr && pr.floor != null && ctx.dyn?.cfg.ramp && sendPrice != null && Number(ls.price) > 0) {
        const base = r.price_day === rampDay && Number(r.price_day_base) > 0 ? Number(r.price_day_base) : Number(ls.price);
        if (r.price_day !== rampDay) rampRows.push({ k: key, p: Number(ls.price) });
        const cap = Math.max(pr.floor, Math.floor(base * (1 + ctx.dyn.cfg.ramp) * 100) / 100);
        if (sendPrice > cap) { sendPrice = cap; stats.rampCapped = (stats.rampCapped ?? 0) + 1; }
      }
      if (pr.cost > 0) ctx.econ?.set(key, { cost: pr.cost, comm: pr.comm, pcfg: pr.pcfg, price: sendPrice ?? Number(ls.price) }); // maliyetsiz elle fiyat: rekabet önerisi yok
      const dup = dupLosers.has(key);
      if (dup) stats.duplicateClosed = (stats.duplicateClosed ?? 0) + 1;
      let qty = dup || p.status !== "active" || avail < ctx.minStock ? 0 : Math.min(avail, 20000);
      if (excl.excluded(p.source, r.product_id)) { if (qty > 0) stats.excludedZeroed = (stats.excludedZeroed ?? 0) + 1; qty = 0; }
      // Faaliyet kapsamı (lib/scope.ts): "değişmedi" denetiminden ÖNCE (Hepsiburada yalnızca değişeni gönderir; yoksa kapsam dışı stok hiç sıfırlanmazdı)
      if (ctx.scopeText) {
        const vs = vatSuspect(p.vat_rate) ?? toyMismatch(p.category, ls.categoryName) ?? adultMismatch(p.category, ls.categoryName);
        const sc = vs ? { ok: false, reason: `satılamaz: ${vs}` } : inScopeAny([p.category, ls.categoryName], p.title ?? ls.title);
        if (!sc.ok) { stats.scopeOut = (stats.scopeOut ?? 0) + 1; if (qty > 0) stats.scopeOutWithStock = (stats.scopeOutWithStock ?? 0) + 1; if (ctx.scopeActive) qty = 0; }
        else stats.scopeIn = (stats.scopeIn ?? 0) + 1;
      }
      // Değişmeyen ilan gönderilmez (pushOnlyChanged pazaryerleri)
      if (ctx.mp.pushOnlyChanged && Number(ls.quantity) === qty && (sendPrice == null || Math.abs(Number(ls.price) - sendPrice) < 0.01)) { stats.unchanged = (stats.unchanged ?? 0) + 1; continue; }
      items.push({ id: key, price: sendPrice, quantity: qty });
      stats.updated++;
    }
    if (data.length < 1000) break;
  }
  for (let i = 0; i < rampRows.length; i += 2000) {
    const { error } = await ctx.db.rpc("set_price_day_base", { p_mp: ctx.marketplaceId, p_day: rampDay, p_rows: rampRows.slice(i, i + 2000) });
    if (error) { console.error("gün başı fiyatı:", error.message); break; }
  }
  if (rampRows.length) stats.rampBaseSet = rampRows.length;
  return { items, stats };
}

// Toplu upsert'te satırda olmayan kolon NULL yazılır (PostgREST: kolon listesi tüm satırların birleşimi): yayındaki ilanın başlığı/fiyatı
// ya da içerik izi, aynı istekteki yeni ilan satırları yüzünden silinmesin diye satırlar kolon kümesine göre ayrı gönderilir.
async function upsertListings(db: any, rows: any[]) {
  const by = new Map<string, any[]>();
  for (const r of rows) { const k = Object.keys(r).sort().join(","); by.set(k, [...(by.get(k) ?? []), r]); }
  for (const part of by.values()) await db.from("marketplace_listings").upsert(part, { onConflict: "marketplace,listing_key" });
}

// Tedarikçi markası birden çok olabilir ("Eco Lounge|Genel Markalar|TCX"; K, 31.10 Hepsibayi): ürün koduna göre SABİT seçim
// (aynı ürün her gönderimde ve tüm varyantlarında aynı marka; markalar ürünlere yaklaşık eşit dağılır)
export function pickBrand(spec: string, sku: string): string {
  const list = String(spec ?? "").split("|").map((x) => x.trim()).filter(Boolean);
  if (list.length <= 1) return list[0] ?? "";
  let h = 2166136261;
  for (const ch of String(sku ?? "")) { h ^= ch.codePointAt(0)!; h = Math.imul(h, 16777619) >>> 0; }
  return list[h % list.length];
}

export type SendResult = { jobs: number; sent: number; errors: number; noStock: number; otherStore?: number; excluded?: number; notInMpSource?: number; cheaperElsewhere?: number; batchIds: string[]; keys: Map<string, number> };

export async function processSendJobs(ctx: DbCtx, worker: string): Promise<SendResult> {
  const out: SendResult = { jobs: 0, sent: 0, errors: 0, noStock: 0, batchIds: [], keys: new Map() };
  const { data: jobs, error } = await ctx.db.rpc("job_claim", { worker, kinds: [`send_products:${ctx.marketplaceId}`], max_n: Number(process.env.SEND_JOBS_PER_RUN ?? 25) });
  if (error || !jobs?.length) return out;
  // Pazaryerinde kayıtlı markalar (yoksa ürün markası yerine pazaryeri varsayılan markası kullanılır)
  const brandRows = await ctx.db.from("marketplace_brands").select("name_norm").eq("marketplace", catalogMp(ctx.marketplaceId)).limit(1);
  const brandListLoaded = !brandRows.error && (brandRows.data?.length ?? 0) > 0;
  const norm = (s: string) => s.toLocaleLowerCase("tr").replace(/ç/g, "c").replace(/ğ/g, "g").replace(/ı/g, "i").replace(/ö/g, "o").replace(/ş/g, "s").replace(/ü/g, "u").replace(/\s+/g, " ").trim();
  const knownBrand = new Map<string, boolean>();
  async function brandOk(b: string) {
    if (!b) return false;
    // Marka listesi indirilmiyor (25.10, veritabanı hafifletme): marka pazaryerinde gönderimde doğrulanır (Trendyol by-name; bulunamazsa ilan hatası)
    if (!brandListLoaded) return true;
    if (!knownBrand.has(b)) { const r = await ctx.db.from("marketplace_brands").select("brand_id").eq("marketplace", catalogMp(ctx.marketplaceId)).eq("name_norm", norm(b)).limit(1); knownBrand.set(b, !!r.data?.length); }
    return knownBrand.get(b)!;
  }

  // Marka riski listesi Trendyol/Amazon içindir; Hepsiburada'da marka ihlali sorunu yok (K, 22.10): "Galaxy uyumlu kılıf" gibi ürünler gönderilir
  const brandRisk = isHb(ctx.marketplaceId) ? null : await loadBrandMatcher(ctx.db);
  // Tedarikçi ürünlerinin pazaryerindeki markası: tedarikçi ayarı "Pazaryeri markası" (ör. Toptancım -> Tcx, yetki belgesiyle).
  // Boşsa tedarikçi ürünü gönderilmez (mağaza markasıyla açmak istenmiyor; XML markası başkasına kayıtlı olabilir)
  const supBrand = new Map<string, string>();
  // Trendyol güvenli liste (K 22.11, core/ty-safe.ts): app_state "ty_safe" yoksa AÇIK. Onaylı markalar app_state "ty_safe_brands" (dizi).
  let tySafe: (TySafeCfg & { brands?: Set<string>; prefixes?: Set<string> }) | null = null;
  if (ctx.marketplaceId === "trendyol") {
    const r = await ctx.db.from("app_state").select("key, value").in("key", ["ty_safe", "ty_safe_brands"]);
    if (r.error) throw new Error(`Güvenli liste ayarı okunamadı (gönderim durduruldu): ${r.error.message}`);
    const get = (k: string) => (r.data ?? []).find((x: any) => x.key === k)?.value;
    const cfg = parseTySafe(get("ty_safe"));
    if (cfg.enabled) {
      let list: any = get("ty_safe_brands"); if (typeof list === "string") { try { list = JSON.parse(list); } catch { list = []; } }
      tySafe = { ...cfg, brands: cfg.brandAllowlist ? new Set((Array.isArray(list) ? list : []).map((b: any) => brandKey(String(b)))) : undefined };
      // Rastgele üretilmiş barkod tespiti (migration 101): okunamazsa gönderim durur (güvenli taraf)
      const pr = await readAll<{ prefix: string }>((a, b) => ctx.db.rpc("gtin_known_prefixes", { p_min: 3 }).order("prefix").range(a, b));
      if (pr.error) throw new Error(`Güvenli liste barkod önekleri okunamadı (gönderim durduruldu): ${pr.error.message}`);
      tySafe.prefixes = new Set(pr.data.map((x) => x.prefix));
    }
  }
  const supDefaults = new Map<string, Record<string, string>>(); // tedarikçi varsayılan özellikleri (ör. Menşei)
  const dedupeSources = new Set<string>(); // kod sonu -N kopyalarından yalnızca en ucuzu (migration 056)
  {
    let r: any = await ctx.db.from("suppliers").select("code, marketplace_brand, default_attributes, dedupe_code_suffix");
    if (r.error) r = await ctx.db.from("suppliers").select("code, marketplace_brand"); // migration 026/056 öncesi
    for (const x of r.data ?? []) {
      if (x.dedupe_code_suffix) dedupeSources.add(`xml:${x.code}`);
      if (x.marketplace_brand) supBrand.set(`xml:${x.code}`, String(x.marketplace_brand));
      if (x.default_attributes && typeof x.default_attributes === "object" && !Array.isArray(x.default_attributes)) supDefaults.set(`xml:${x.code}`, x.default_attributes);
    }
  }

  // Pazarama: tedarikçinin "A|B|C" marka listesinden yalnızca Pazarama'da kayıtlı olanlar kalır (ör. "Genel Markalar" kayıtlı değil); hiçbiri yoksa ürün gönderilmez
  if (ctx.mp.brandExists) {
    for (const [src, spec] of [...supBrand]) {
      if (spec === "*") continue;
      const ok: string[] = [];
      for (const b of spec.split("|").map((x) => x.trim()).filter(Boolean)) { try { if (await ctx.mp.brandExists(b)) ok.push(b); } catch (e: any) { console.error(`marka sorgusu (${b}):`, String(e?.message ?? e).slice(0, 160)); } }
      if (ok.length) supBrand.set(src, ok.join("|")); else supBrand.delete(src);
    }
  }
  // Aynı barkod katalogda birden çok üründe (çoklama): yalnızca güvenli listede, gönderilecek barkodlar için sorulur
  const dupCache = new Map<string, boolean>();
  async function tyDupBarcodes(codes: string[]): Promise<Set<string>> {
    const ask = codes.filter((c) => !dupCache.has(c));
    for (let i = 0; i < ask.length; i += 100) {
      const part = ask.slice(i, i + 100);
      const r = await ctx.db.from("product_variants").select("barcode, product_id").in("barcode", part);
      if (r.error) throw new Error(`Barkod çoklama denetimi okunamadı: ${r.error.message}`);
      const by = new Map<string, Set<string>>();
      for (const x of r.data ?? []) by.set(x.barcode, (by.get(x.barcode) ?? new Set()).add(x.product_id));
      for (const c of part) dupCache.set(c, (by.get(c)?.size ?? 0) > 1);
    }
    return new Set(codes.filter((c) => dupCache.get(c)));
  }
  const keyFor = (source: string, v: any) => (ctx.mp.listingKeyFor ? ctx.mp.listingKeyFor(source, v) : listingKeyOf(source, v));
  const needsCategory = ctx.mp.requiresCategory !== false;
  const mpSrc = await loadMpSource(ctx.db, ctx.marketplaceId); // K 14.12 mağazaya özel tedarikçi akışı (migration 107)
  ctx.minSalePrice = await loadMinSalePrice(ctx.db, ctx.marketplaceId);
  const excl = await loadExclusions(ctx.db, ctx.marketplaceId); // K 15.11: Trendyol'da toptancım kapalı, geri çekilen revize ilanlar

  for (const job of jobs as any[]) {
    out.jobs++;
    const now = new Date().toISOString();
    const rows: any[] = [];
    const noStockKeys: string[] = []; // stoksuz olduğu için açılmayan ilanlar (panelde "kuyrukta" kalmasın)
    const fail = (key: string, p: any, v: any, msg: string) => { out.errors++; if (process.env.SEND_DRY === "1") console.error(`DENEME RET ${key} ${p.title?.slice(0, 40)}: ${msg}`); rows.push({ marketplace: ctx.marketplaceId, listing_key: key || `?${v.id}`, variant_id: v.id, product_id: p.id, status: "error", title: p.title, last_error: msg.slice(0, 500), updated_at: now }); };
    try {
      const ids: string[] = (job.payload?.product_ids ?? []).slice(0, 200);
      const { data: products0, error: pe } = await ctx.db.from("products").select("*, product_variants(*), product_images(url, position)").in("id", ids);
      if (pe) throw new Error(pe.message);
      let products = (products0 ?? []).filter((p: any) => { const x = excl.excluded(p.source, p.id); if (x) out.excluded = (out.excluded ?? 0) + 1; return !x; });
      // K 14.12 mağazaya özel akış: yalnızca akıştaki varyantlar, maliyet/stok akıştan (migration 107)
      if (mpSrc) { const f = filterProductsByMpSource(mpSrc, products); products = f.products; if (f.dropped) out.notInMpSource = (out.notInMpSource ?? 0) + f.dropped; }
      // K 16.11: birebir aynı ürün başka tedarikçide daha ucuz ve stokluysa pahalısı yeni ilan olarak açılmaz (product_dupes, worker/supplier-dupes.ts)
      {
        const { data: dup } = await ctx.db.from("product_dupes").select("product_id, group_id, cheapest").in("product_id", products.map((p: any) => p.id)).eq("cheapest", false);
        if (dup?.length) {
          const groups = [...new Set(dup.map((d: any) => d.group_id))];
          const { data: best } = await ctx.db.from("product_dupes").select("group_id, product_id, stock, source").in("group_id", groups).eq("cheapest", true);
          const ok = new Map((best ?? []).filter((b: any) => Number(b.stock) > 0 && !excl.excluded(b.source, b.product_id)).map((b: any) => [b.group_id, b.product_id]));
          const skip = new Set(dup.filter((d: any) => ok.has(d.group_id)).map((d: any) => d.product_id));
          if (skip.size) { products = products.filter((p: any) => !skip.has(p.id)); out.cheaperElsewhere = (out.cheaperElsewhere ?? 0) + skip.size; }
        }
      }
      // Panelde onaylanan yapay zekâ açıklaması (migration 067) tedarikçi metninin yerine gönderilir; tablo yoksa tedarikçi metni
      {
        const ad = await ctx.db.from("product_descriptions").select("product_id, draft").eq("status", "approved").in("product_id", ids);
        const byId = new Map((ad.error ? [] : ad.data ?? []).filter((r: any) => r.draft).map((r: any) => [r.product_id, r.draft]));
        for (const p of products ?? []) if (byId.has(p.id)) p.description = byId.get(p.id);
      }
      // Marka riski olan pazaryerinde (Trendyol/Amazon) uyumluluk ifadesi markasız: "Android ve iOS Uyumlu" -> "Akıllı Telefon Uyumlu" (brand-risk.ts).
      // Tek sistemli ifade ("Android Uyumlu") kalır ve marka listesiyle gönderilmez
      if (brandRisk) for (const p of products ?? []) { p.title = neutralizeCompat(p.title); if (p.description) p.description = neutralizeCompat(p.description); }
      // Mağazalar arası dağılım (K 28.11): öteki HB mağazasında ilanı olan varyant bu mağazaya YENİ ilan olarak gönderilmez (worker/core/mp-split.ts)
      const heldByOther = await siblingHeld(ctx.db, ctx.marketplaceId, (products ?? []).flatMap((p: any) => (p.product_variants ?? []).map((v: any) => v.id)));
      const otherStoreKeys: string[] = [];
      const groups = new Map<string, NewProduct[]>(); // marka -> ürünler (adaptör çağrısı başına tek marka)
      // Yayındaki ilanı yeniden gönderme = değişen içeriğin güncellenmesi. Son gönderilen içeriğin izi (migration 068 yoksa canlı içerikle karşılaştırılır)
      const sentFp = new Map<string, ContentFp | null>();
      let fpSupported = true;
      {
        const keys = (products ?? []).flatMap((p: any) => (p.product_variants ?? []).map((v: any) => keyFor(p.source, v))).filter((k: string | null) => k && ctx.existing.has(k));
        for (let i = 0; i < keys.length && fpSupported; i += 200) {
          const r = await ctx.db.from("marketplace_listings").select("listing_key, content_sent").eq("marketplace", ctx.marketplaceId).in("listing_key", keys.slice(i, i + 200));
          if (r.error) { fpSupported = false; break; }
          for (const x of r.data ?? []) sentFp.set(x.listing_key, x.content_sent ?? null);
        }
      }
      const contentUpd: { keys: string[]; contentId: string; ch: Record<string, any>; fp: ContentFp }[] = [];
      const byContent = new Map<string, (typeof contentUpd)[number] | { keys: string[]; fp: ContentFp }>(); // aynı içerik (varyantlar) tek güncelleme
      const baseline: { key: string; fp: ContentFp }[] = [];
      let contentUnsupported = 0;
      // Katalog eşleşmesi gereken pazaryeri (Amazon): onaylı eşleşmeler
      const confirmed = new Map<string, string>();
      if (ctx.mp.findCatalogMatches) {
        const vids = (products ?? []).flatMap((p: any) => (p.product_variants ?? []).map((v: any) => v.id));
        const m = vids.length ? await ctx.db.from("marketplace_matches").select("variant_id, external_id").eq("marketplace", ctx.marketplaceId).eq("status", "confirmed").in("variant_id", vids) : { data: [] };
        for (const r of m.data ?? []) confirmed.set(r.variant_id, r.external_id);
      }
      // Aynı başlıklı ürünler (tedarikçi XML'lerinde): aynı görsel = aynı ürün -> yalnızca en ucuzu; farklı görsel = farklı model -> başlığa model kodu
      const sameTitle = new Map<string, any[]>();
      {
        const titles = [...new Set((products ?? []).map((p: any) => p.title))];
        for (let i = 0; i < titles.length; i += 100) {
          const r = await ctx.db.from("products").select("id, title, sku, source_ref, cost_price, status, product_images(url, position)").in("title", titles.slice(i, i + 100)).eq("status", "active");
          for (const x of r.data ?? []) { const k = normTitle(x.title); sameTitle.set(k, [...(sameTitle.get(k) ?? []), x]); }
        }
      }
      // Tedarikçinin kod kopyaları (ABC, ABC-1, ABC-2...: aynı ürün, farklı başlık): kod gövdesi başına stokta olan en ucuzu gönderilir
      const codeWinner = new Map<string, { id: string; sku: string }>(); // gövde -> seçilen ürün
      for (const src of dedupeSources) {
        const stems = [...new Set((products ?? []).filter((p: any) => p.source === src).map((p: any) => codeStem(p.sku)))];
        for (let i = 0; i < stems.length; i += 200) {
          const r = await readAll((a, b) => ctx.db.rpc("product_code_siblings", { p_source: src, p_stems: stems.slice(i, i + 200) }).order("id").range(a, b));
          if (r.error) { console.error("kod kopyaları okunamadı:", r.error.message); continue; }
          const by = new Map<string, any[]>();
          for (const x of r.data ?? []) by.set(x.stem, [...(by.get(x.stem) ?? []), x]);
          for (const [stem, list] of by) { const w = pickCodeWinner(list, ctx.minStock); if (w) codeWinner.set(`${src}|${stem}`, w); }
        }
      }
      for (const p of products ?? []) {
        const images = [...(p.product_images ?? [])].sort((a: any, b: any) => a.position - b.position).map((i: any) => i.url);
        const win = dedupeSources.has(p.source) ? codeWinner.get(`${p.source}|${codeStem(p.sku)}`) : undefined;
        const sib = (sameTitle.get(normTitle(p.title)) ?? []).filter((x: any) => x.id !== p.id);
        const myImg = imageBase(images[0]);
        const cheaper = sib.find((x: any) => imageBase(firstImage(x)) === myImg && myImg && (Number(x.cost_price) < Number(p.cost_price) || (Number(x.cost_price) === Number(p.cost_price) && x.id < p.id)));
        const title = sib.some((x: any) => imageBase(firstImage(x)) !== myImg) ? withModel(p.title, p.source_ref ?? p.sku, p.product_variants?.[0]?.barcode) : p.title;
        const pred = ctx.predict ? ctx.predict(p.title, p.category ?? "") : null;
        // Panelde (Gönderilemeyenler) ürüne elle girilen kategori numarası önce gelir
        // Ürün formunda (ya da Gönderilemeyenler'de) bu pazaryeri için seçilen kategori: "Trendyol kategori" / "Hepsiburada kategori"
        // Kategori anahtarı platform geneli: iki HB mağazası da "Hepsiburada kategori" okur (mp.label mağaza adını taşır)
        const catLabel = isHb(ctx.marketplaceId) ? "Hepsiburada" : ctx.mp.label;
        const mc = String(p.attributes?.[`${catLabel} kategori`] ?? "").trim();
        const manualCat = /^[\w-]{1,40}$/.test(mc) && /\d/.test(mc) ? mc : null;
        // Sıra (K kararı 22.10: ürünlerin çoğu gitsin, Trendyol gibi ada bakılsın): elle > kategori eşlemesi > tahmin (yüksek) > tedarikçi yolu (güçlü) > tahmin (orta) > ağaç eşleşmesi (güçlü)
        // > tahmin (düşük, %50+) > ağaç eşleşmesi (zayıf). Yanlış kategori Trendyol'dan revize olarak döner (Reddedilenler).
        const tyName = ctx.marketplaceId !== "trendyol" ? String(p.attributes?.["Trendyol kategori adı"] ?? "") : "";
        const leaf = !ctx.leafMatch ? null : (tyName && ctx.leafMatch(`${tyName} ${p.title}`, `${p.category ?? ""} ${tyName}`)) || ctx.leafMatch(p.title, p.category ?? "");
        // Tedarikçi yolu: son adım aynı adlı yaprak (güçlü, 12+) tahminden sonra, başlık ağaç eşleşmesinden önce; zayıfı en sonda
        const path = ctx.pathMatch ? ctx.pathMatch(p.category ?? "", p.title) : null;
        const strongPath = path && path.score >= 12 ? path : null;
        const pick = manualCat || ctx.catMap.get(p.category)?.category_id ? null
          // 01.11: tedarikçi yolu açıkça yazıyorsa ("... > Bot & Çizme > Bot", "Mikser") orta güvenli başlık tahmininin önüne geçer
          // (tahmin "Erkek Fermuarlı Bot"u Fermuar, "Yumurta Çırpıcılı Mikser"i Yumurta kategorisine açmıştı)
          : (pred && pred.level === "yuksek" ? pred : null) ?? strongPath ?? (pred && pred.level !== "dusuk" ? pred : null) ?? (leaf && leaf.score >= 10 ? leaf : null) ?? (pred && pred.confidence >= 0.5 ? pred : null) ?? path ?? leaf ?? null;
        // Elle seçilen kategorinin adı (formda saklanır): komisyon ipucu (HB EK.4) ve kayıt
        const manualName = manualCat ? String(p.attributes?.[`${catLabel} kategori adı`] ?? "").split(" > ").pop() || null : null;
        // Eşlemeden gelen kategorinin adı da komisyon ipucu olur (K, 10.11; HB EK.4 adla bakar) ve satış kısıtı denetimine girer
        const mapName = !manualCat ? (ctx.catMap.get(p.category)?.category_name ?? null) : null;
        const baseCat = manualCat ?? ctx.catMap.get(p.category)?.category_id ?? pick?.categoryId ?? null;
        // Hepsiburada takı eşlemesi Kadın dalına gider; başlığı açıkça erkek olan ürün Erkek dalına
        const maleCat = isHb(ctx.marketplaceId) && !manualCat && baseCat != null && genderOf(p.title) === "Erkek" ? HB_MALE_JEWELRY[String(baseCat)] : undefined;
        const categoryId = maleCat?.id ?? baseCat;
        const catName = maleCat?.name ?? manualName ?? mapName ?? pick?.categoryName ?? null;
        // Çok varyantlı ürün (beden/renk): varyantlar pazaryerinde tek ürün grubu; "aynı başlık" koruması yalnızca ilk varyantta bakılır
        const vlist = [...(p.product_variants ?? [])].sort((a: any, b: any) => a.position - b.position);
        const multi = vlist.length > 1;
        // K 12.11: stoğu olmayan ürün yeni ilan olarak AÇILMAZ (stok 0'lı ilan açılıyordu). Varyantlardan en az biri stokta olmalı
        // (en az minStock, rezerv düşülür); biri stoktaysa grup bütün açılır (beden/renk grubu eksik kalmasın). Pazaryerinde zaten
        // olan ilanlar etkilenmez. Hata yazılmaz: ürün yalnızca bu işten düşer, stok gelince send-all (yalnızca stoklu) yeniden alır.
        const inStock = vlist.some((v: any) => Math.max(0, Number(v.stock ?? 0) - Number(v.reserved ?? 0)) >= Math.max(1, ctx.minStock));
        let titleClaimed = false, noStockCounted = false;
        const errBefore = out.errors;
        for (const v of vlist) {
          const key = keyFor(p.source, v);
          if (!key || !CODE_RE.test(key)) { fail(key, p, v, "Barkod yok veya pazaryeri kuralına uymuyor (en fazla 40 karakter, harf/rakam/. _ -)"); continue; }
          if (ctx.existing.has(key)) {
            const live = ctx.lsBy.get(key);
            rows.push({ marketplace: ctx.marketplaceId, listing_key: key, variant_id: v.id, product_id: p.id, status: live?.status === "pending" ? "pending_approval" : "live", updated_at: now });
            // Yayında ve onaylı: değişen başlık / açıklama / görsel güncellenir (fiyat ve stok bu çalışmadaki senkronla gider)
            if (live?.status === "active" && p.status === "active") {
              const c = ctx.clean ? ctx.clean(title, p.description || p.title) : { title, description: p.description || p.title };
              const cur = { title: c.title, description: c.description, images: Array.isArray(v.images) && v.images.length ? v.images : images };
              const fp = fpOf(cur);
              const prev = live.contentId ? byContent.get(live.contentId) : undefined;
              if (prev) { prev.keys.push(key); continue; }
              const ch = contentChanges(cur, sentFp.get(key), { title: live.title, descHash: live.descHash, images: live.images });
              if (!Object.keys(ch).length) { if (fpSupported && !sentFp.get(key)) baseline.push({ key, fp }); if (live.contentId) byContent.set(live.contentId, { keys: [key], fp }); continue; }
              if (!ctx.mp.updateContent || !live.contentId) { contentUnsupported++; continue; }
              const u = { keys: [key], contentId: live.contentId, ch, fp };
              contentUpd.push(u); byContent.set(live.contentId, u);
            }
            continue;
          }
          if (heldByOther.has(v.id)) { otherStoreKeys.push(key); out.otherStore = (out.otherStore ?? 0) + 1; continue; } // öteki mağazada: hata değil, atlanır
          if (p.status !== "active") { fail(key, p, v, "Ürün aktif değil (taslak/arşiv)"); continue; }
          if (!inStock) { noStockKeys.push(key); if (!noStockCounted) { out.noStock++; noStockCounted = true; } continue; }
          if (cheaper) { fail(key, p, v, "Aynı ürünün daha ucuz kopyası var (o gönderilir)"); continue; }
          if (win && win.id !== p.id) { fail(key, p, v, `Tedarikçide aynı ürünün kopyası (kod ${win.sku}): stokta en ucuz olan o, yalnızca o gönderilir`); continue; }
          // replace_old (K, 06.11): eski tek seçenekli ilan durduruldu (stok 0), yerine seçenekli ilan açılıyor: eski başlık engel sayılmaz
          if (!titleClaimed && !job.payload?.replace_old && ctx.lsTitles.has(normFull(title))) { fail(key, p, v, `${ctx.mp.label}'da aynı başlıklı ürün var (çoklama riski)`); continue; }
          // Varyantın (rengin) kendi görselleri varsa onlar, yoksa ürünün görselleri (migration 063)
          const vImages: string[] = Array.isArray(v.images) && v.images.length ? v.images : images;
          if (!vImages.length) { fail(key, p, v, "Görsel yok"); continue; }
          // Satış kısıtı (K, 16.11): yalnızca gıda hiçbir pazaryerine gönderilmez (lib/scope.ts)
          // Pazaryeri kategorisi (varsa) izinli olmalı + tedarikçi ya da pazaryeri kategorisi izinli (lib/scope.ts inScopeForSend)
          if (ctx.scopeActive) { const vs = vatSuspect(p.vat_rate) ?? toyMismatch(p.category, catName) ?? adultMismatch(p.category, catName); const sc = vs ? { ok: false, reason: vs } : inScopeForSend(p.category, catName, p.title); if (!sc.ok) { fail(key, p, v, `Satış kısıtı: ${sc.reason ?? ""} (gıda satılamaz)`); continue; } }
          if (ctx.marketplaceId === "trendyol") { const tr = trendyolRuleBlock(p.title); if (tr) { fail(key, p, v, tr); continue; } }
          // Pazarama (K 27.11): ürün tedarikçi markasıyla (Eco Lounge/TCX) açılıyor; fotoğrafta/açıklamada başka marka varsa "Hatalı Marka" olur.
          // Yalnızca iki görsel modelin marka görmediği ürün gider (worker/vision-attrs.ts; pilotta İBİCO / PABLITO / Ew's Kitchenware çıktı).
          // K 28.11: gerçek marka (GTIN + Pazarama listesinde birebir + lisanssız) ya da görselle doğrulanmış markasız (worker/core/pz-brand.ts)
          let pzBrand: string | null = null;
          // Pazarama kategorisi yalnızca onaylı eşlemeyle (ürünün "Pazarama kategori" özelliği): başlıktan tahmin 28.11 denemesinde yanlış çıktı (PC kasası -> Bronzer, kamera -> Lens, SD kart -> Hoparlör)
          if (ctx.marketplaceId === "pazarama" && !manualCat) { fail(key, p, v, `Pazarama kategorisi onaylı eşlemede yok (tahminle gönderilmez): "${p.category ?? ""}"`); continue; }
          if (ctx.marketplaceId === "pazarama") { let d; try { d = await pzBrandGate({ brand: p.brand, title: p.title, description: p.description, barcode: v.barcode, verifiedNoBrand: noBrandOk(p) }, { exists: (b) => ctx.mp.brandExists!(b), extraPlaceholders: [...supBrand.values()].flatMap((x) => x.split("|")), knownPrefixes: await loadPzPrefixes(ctx.db) }); } catch (e: any) { fail(key, p, v, String(e?.message ?? e).slice(0, 300)); continue; } if (!d.ok) { fail(key, p, v, d.reason); continue; } pzBrand = d.path === "real" ? d.brand! : null; }
          if (tySafe) {
            const srcCat = manualCat ? "manual" : ctx.catMap.get(p.category)?.category_id ? "map" : categoryId ? "predicted" : "none";
            const dupB = await tyDupBarcodes(vlist.map((x: any) => keyFor(p.source, x)).filter(Boolean));
            const why = tySafeCheck({ verifiedNoBrand: noBrandOk(p), title: p.title, description: p.description, brand: p.brand, category: p.category, mpCategory: catName, barcodes: [key], images: vImages, stock: Math.max(0, Number(v.stock ?? 0) - Number(v.reserved ?? 0)) },
              { dupBarcodes: dupB, knownPrefixes: tySafe.prefixes, allowedBrands: tySafe.brands, extraPlaceholders: [...supBrand.values()].flatMap((x) => x.split("|")), categorySource: srcCat, categoryMode: tySafe.categoryMode, predictedHigh: pick === pred && pred?.level === "yuksek", minStock: tySafe.minStock, onlyCategory: tySafe.onlyCategory });
            if (why.length) { fail(key, p, v, `Güvenli liste (yeni mağaza): ${why.join(" · ")}`); continue; }
          }
          const risky = brandRisk?.(p.title, p.description ?? "");
          if (risky) { fail(key, p, v, `Marka riski: başlık/açıklamada "${risky}" geçiyor (marka ihlali uyarısı almamak için gönderilmedi; panel → Markalar → Gönderilmeyen markalar)`); continue; }
          // Tahmin güveni düşükse otomatik seçilmez; en iyi tahmin "öneri" olarak yazılır (panel → Gönderilemeyenler tek tıkla seçer)
          if (needsCategory && !categoryId) { fail(key, p, v, `${ctx.mp.label} kategorisi yok: Kategoriler sekmesinde "${p.category || "kategorisiz"}" eşleştirilmeli${pred?.categoryId ? ` · öneri: ${String(pred.categoryName ?? "").replace(/[\[\]]/g, "")} [${pred.categoryId}] (%${Math.round((pred.confidence ?? 0) * 100)})` : ""}`); continue; }
          // Amazon: var olan ürüne teklif için ASIN (onaylı eşleşme > EAN ile tek sonuç > başlıkla adaylar -> panelde onay)
          let asin: string | undefined;
          if (ctx.mp.findCatalogMatches) {
            asin = confirmed.get(v.id);
            if (!asin) {
              const byEan = isRealGtin(v.barcode) ? await ctx.mp.findCatalogMatches({ ean: v.barcode }).catch(() => []) : [];
              const cands = byEan.length ? byEan : await ctx.mp.findCatalogMatches({ title: p.title }).catch(() => []);
              const auto = byEan.length === 1;
              if (cands.length) await ctx.db.from("marketplace_matches").upsert(cands.map((c) => ({ marketplace: ctx.marketplaceId, variant_id: v.id, product_id: p.id, external_id: c.asin, title: c.title?.slice(0, 300), brand: c.brand ?? null, image: c.image ?? null, matched_by: c.by, status: auto ? "confirmed" : "suggested", decided_by: auto ? "otomatik (EAN)" : null, updated_at: now })), { onConflict: "marketplace,variant_id,external_id", ignoreDuplicates: false });
              if (auto) asin = byEan[0].asin;
              else { fail(key, p, v, cands.length ? `${ctx.mp.label} eşleşmesi onay bekliyor: ürün detayında doğru ürünü seç (${cands.length} aday)` : `${ctx.mp.label}'da eşleşen ürün bulunamadı (gerçek EAN yok; yeni ürün açmak için GTIN muafiyeti gerekir)`); continue; }
            }
          }
          if (!tySafe && String(p.source ?? "").startsWith("xml:") && !supBrand.has(p.source)) { fail(key, p, v, `Tedarikçinin pazaryeri markası ayarlanmadı (Ürünler → Tedarikçiler → "${String(p.source).slice(4)}" → Pazaryeri markası)`); continue; }
          const avail = Math.max(0, Number(v.stock ?? 0) - Number(v.reserved ?? 0));
          const pr = priceFor(ctx, p, v, null, avail, manualName ?? maleCat?.name ?? mapName ?? (pick && pick !== pred && String(pick.categoryId) === String(categoryId) ? pick.categoryName : null));
          if (!pr.ok) { fail(key, p, v, `Fiyat hesaplanamadı: ${pr.reason}`); continue; }
          if (process.env.SEND_DRY === "1") { const b = breakdown(pr.price, pr.cost, pr.pcfg, pr.comm); console.error(`DENEME FIYAT ${JSON.stringify({ key, source: p.source, cost: pr.cost, price: pr.price, commission: pr.comm, shipping: b.shipping, net: b.net, rate: Math.round(b.rate * 1000) / 1000 })}`); }
          const np: NewProduct = {
            ...(() => { const c = ctx.clean ? ctx.clean(title, p.description || p.title) : { title, description: p.description || p.title }; return { name: c.title, detail: c.description }; })(),
            id: key, brand: p.brand ?? "", productCode: p.sku, desi: Number(p.desi) || 1, images: vImages,
            cat: { ...(ctx.catMap.get(p.category) ?? {}), category_id: categoryId, vat_rate: Number(p.vat_rate ?? 20) },
            pid: p.id, known: p.attributes ?? {}, catName, xmlCategory: p.category ?? "",
            refs: pred?.refs, defaults: { ...(supDefaults.get(p.source) ?? {}), ...productAttrs(p.attributes, catalogMp(ctx.marketplaceId)), ...productAttrs(v.attributes, catalogMp(ctx.marketplaceId)) }, groupId: multi ? p.sku : undefined, price: pr.price, qty: avail < ctx.minStock ? 0 : Math.min(avail, 20000), asin,
          };
          // Tedarikçi ürünü: tedarikçi ayarındaki pazaryeri markası; elle girilen ürün: kendi markası (pazaryerinde kayıtlıysa) yoksa mağaza markası
          const fromSupplier = String(p.source ?? "").startsWith("xml:");
          // "*" = her ürün XML'deki kendi markasıyla (tedarikçi markalarını kullanma yetkisi var; K, 25.10 Royal Tedarik)
          const sb = fromSupplier ? supBrand.get(p.source) ?? "" : "";
          // Güvenli liste: her zaman ürünün kendi (gerçek) markası; mağaza/tedarikçi markası başkasının barkodlu ürününe takılmaz ("Hatalı Marka")
          const brand = pzBrand ? pzBrand : tySafe ? (noBrandOk(p) ? TY_NOBRAND : String(p.brand ?? "").trim().slice(0, 100)) : fromSupplier ? (sb === "*" ? String(p.brand ?? "").trim().slice(0, 100) : pickBrand(sb, p.sku)) : (await brandOk(p.brand)) ? p.brand : "";
          if (fromSupplier && !brand) { fail(key, p, v, "Ürünün XML'de markası yok (tedarikçi ayarı: kendi markası)"); continue; }
          if (!groups.has(brand)) groups.set(brand, []);
          groups.get(brand)!.push(np);
          ctx.lsTitles.add(normFull(title)); // aynı başlıklı ikinci ürün (başka tedarikçiden) aynı çalışmada çift ilan açmasın
          titleClaimed = true;
          rows.push({ marketplace: ctx.marketplaceId, listing_key: key, variant_id: v.id, product_id: p.id, status: "sent", title, price: pr.price, stock: np.qty, category_id: categoryId != null ? String(categoryId) : asin ?? null, last_error: null, updated_at: now,
            ...(fpSupported ? { content_sent: fpOf({ title: np.name, description: np.detail, images: vImages }) } : {}) });
          out.keys.set(key, job.id);
        }
        // Ya hep ya hiç (K, 06.11): seçenekli ürünün bir seçeneği gidemezse hiçbiri gitmez (27 bedenden 5'i açık yarım ilan olmasın)
        if (multi && out.errors > errBefore) {
          const why = rows.filter((x) => x.product_id === p.id && x.status === "error").map((x) => x.last_error)[0] ?? "";
          for (const [b, list] of groups) groups.set(b, list.filter((i: any) => i.pid !== p.id));
          for (const row of rows) if (row.product_id === p.id && row.status === "sent") { row.status = "error"; row.last_error = `Başka seçeneği gönderilemediği için gönderilmedi: ${why}`.slice(0, 500); out.errors++; out.keys.delete(row.listing_key); }
        }
      }
      let sentInJob = 0, failedBatches = 0;
      for (const [brand, items] of groups) {
        const skipped: string[] = [];
        const r = await ctx.mp.createProducts(items, { vatRate: ctx.defaultVatRate, skip: (why) => skipped.push(why), brandName: brand || undefined });
        sentInJob += r.ok; failedBatches += r.failed; out.batchIds.push(...r.batchIds);
        for (const f of r.failedItems ?? []) { if (process.env.SEND_DRY === "1") console.error(`DENEME ADAPTÖR RET ${f.id}: ${String(f.reason).slice(0, 300)}`); const row = rows.find((x) => x.listing_key === f.id && x.status === "sent"); if (row) { row.status = "error"; row.last_error = f.reason; out.errors++; } }
        // Adaptörün gönderemediği ürünler (ör. zorunlu özellik doldurulamadı): ilan "error"
        // Hiçbiri gönderilemediyse grubun ilanları "error"; kısmi hatalar toplu sonuç kontrolünde ürün bazında işaretlenir
        if (r.ok === 0) { const ids = new Set(items.map((i) => i.id)); for (const row of rows) if (row.status === "sent" && ids.has(row.listing_key)) { row.status = "error"; row.last_error = (skipped[0] ?? "Pazaryeri isteği başarısız").slice(0, 500); } }
        if (skipped.length && r.ok > 0) for (const why of skipped) ctx.skip(`gönderim: ${why}`);
        if (r.ok > 0) await rememberLearned(ctx, items, new Set((r.failedItems ?? []).map((f) => f.id)));
      }
      out.sent += sentInJob;
      // Yayındaki ilanların değişen içeriği (tek istek; başarısızsa ilan yayında kalır, hata ilan satırına yazılır)
      let contentUpdated = 0;
      const fields: Record<string, number> = {};
      if (contentUpd.length && ctx.mp.updateContent) {
        const r = await ctx.mp.updateContent(contentUpd.map((u) => ({ contentId: u.contentId, ...u.ch })));
        out.batchIds.push(...r.batchIds);
        const keys = new Set(contentUpd.flatMap((u) => u.keys));
        if (r.ok > 0 && !r.failed) {
          contentUpdated = contentUpd.length;
          for (const u of contentUpd) for (const f of Object.keys(u.ch)) fields[f] = (fields[f] ?? 0) + 1;
          if (fpSupported) for (const u of contentUpd) for (const k of u.keys) { const row = rows.find((x) => x.listing_key === k); if (row) row.content_sent = u.fp; }
        } else {
          const why = `İçerik güncellenemedi (ilan yayında, eski içerikle): ${(r as any).errors?.[0] ?? "pazaryeri isteği başarısız"}`.slice(0, 500);
          for (const row of rows) if (keys.has(row.listing_key)) row.last_error = why;
        }
      }
      // Eski ilanlar: değişiklik yoksa bugünkü içerik iz olarak saklanır (sonraki değişiklik kesin bilinir)
      if (fpSupported) for (const b of baseline) { const row = rows.find((x) => x.listing_key === b.key); if (row && !row.content_sent) row.content_sent = b.fp; }
      if (fpSupported) for (const row of rows) if (!row.content_sent && sentFp.get(row.listing_key)) row.content_sent = sentFp.get(row.listing_key);
      const dryRun = process.env.SEND_DRY === "1"; // deneme: ilan tablosuna hiçbir şey yazılmaz (yalnızca iş kapanır, canlı gönderim yeni iş ister)
      if (!dryRun) await upsertListings(ctx.db, rows);
      // Stoksuz atlananların panelden kalan "kuyrukta" satırı silinir (yalnızca queued; açılmış/hatalı ilana dokunulmaz)
      const dropKeys = [...noStockKeys, ...otherStoreKeys]; // stoksuz + öteki mağazadaki ürünlerin bu mağazadaki "kuyrukta" satırı
      for (let i = 0; !dryRun && i < dropKeys.length; i += 200)
        await ctx.db.from("marketplace_listings").delete().eq("marketplace", ctx.marketplaceId).eq("status", "queued").in("listing_key", dropKeys.slice(i, i + 200));
      const result = { sent: sentInJob, errors: rows.filter((r) => r.status === "error").length, already: rows.filter((r) => r.status === "live" || r.status === "pending_approval").length,
        ...(noStockKeys.length ? { noStock: noStockKeys.length } : {}),
        ...(otherStoreKeys.length ? { otherStore: otherStoreKeys.length } : {}),
        ...(contentUpdated ? { contentUpdated, fields } : {}), ...(contentUnsupported ? { contentUnsupported } : {}) };
      if (failedBatches && !sentInJob) throw new Error(`${ctx.mp.label} isteği başarısız (${failedBatches} paket)`);
      await ctx.db.rpc("job_finish", { job_id: job.id, ok: true, res: result, err: null });
    } catch (e: any) {
      await upsertListings(ctx.db, rows.map((r) => (r.status === "sent" ? { ...r, status: "queued" } : r)));
      await ctx.db.rpc("job_finish", { job_id: job.id, ok: false, res: null, err: String(e?.message ?? e) });
    }
  }
  return out;
}

// Gönderimde başlık/açıklamadan bulunan özellikler ve tahmin edilen kategori ürün kaydına yazılır (yalnızca boş anahtarlar):
// sonraki gönderimlerde ve diğer pazaryerlerinde (Hepsiburada, N11) yeniden aranmaz, panelde (Gönderilemeyenler) düzeltilebilir.
// Kategori numarası yazılmaz (elle seçim sayılırdı); adı "Trendyol kategori adı" olarak durur, diğer pazaryerinin kategori eşleşmesine ipucu olur.
async function rememberLearned(ctx: DbCtx, items: any[], failed: Set<string>) {
  for (const np of items) {
    if (failed.has(np.id) || !np.pid) continue;
    const known = np.known && typeof np.known === "object" && !Array.isArray(np.known) ? np.known : {};
    const add: Record<string, string> = {};
    for (const [k, v] of Object.entries(np.learned ?? {})) if (v && known[k] == null) add[k] = String(v).slice(0, 200);
    if (np.catName && ctx.marketplaceId === "trendyol" && known["Trendyol kategori adı"] == null) add["Trendyol kategori adı"] = String(np.catName).slice(0, 200);
    if (!Object.keys(add).length) continue;
    const { error } = await ctx.db.from("products").update({ attributes: { ...add, ...known } }).eq("id", np.pid);
    if (error) ctx.skip(`özellik kaydı: ${error.message}`);
  }
}

// Gönderim kuyruğu boşalınca, düzeltilebilir yerel hatalar (kategori yok, zorunlu özellik, marka riski) 2 saatte bir yeniden sıraya alınır:
// bu arada öğrenilen özellikler (Trendyol), kategori örnekleri ve kod düzeltmeleri devreye girer. Pazaryerine yazmaz; yalnızca kuyruk.
// Önce "sırada" görünüp işi olmayan ilanlar (kuyruk boşken 1 saatten eski "queued" = takılı), sonra düzeltilebilir hatalar (en eskiden).
// 23.10 hatası: anahtar saate göreydi; aynı saatte ikinci çağrıda iş çakışıp oluşmuyor, ilanlar işsiz "sırada" kalıyordu (HB 8.278, Trendyol 1.360).
// Artık önce iş yazılır, yalnızca yazılan işin ilanları "sırada" yapılır.
export async function requeueFixable(ctx: DbCtx, max = 3000): Promise<{ requeued: number; stale: number; jobs: number } | { skipped: string }> {
  const type = `send_products:${ctx.marketplaceId}`;
  const { count } = await ctx.db.from("jobs").select("id", { count: "exact", head: true }).eq("type", type).in("status", ["queued", "running"]);
  if (count) return { skipped: `kuyrukta ${count} iş var` };
  const hourAgo = new Date(Date.now() - 3600 * 1000).toISOString();
  const stale = await ctx.db.from("marketplace_listings").select("listing_key, product_id")
    .eq("marketplace", ctx.marketplaceId).eq("status", "queued").lt("updated_at", hourAgo).not("product_id", "is", null).order("updated_at").limit(max);
  if (stale.error) return { skipped: stale.error.message };
  const picked: { listing_key: string; product_id: string }[] = [...(stale.data ?? [])];
  // Öncelik (12.11): "kategorisi yok" hatası olup kategorisi SONRADAN eşlenmiş ürünler. Eskiden yalnızca en eski hatalar alınıyordu;
  // eşlenen kategorinin ürünleri (HB Telefon Kılıfı 9.209) sırada geride kalıyor, turlar yarıda kalınca hiç gelmiyordu.
  if (picked.length < max && ctx.catMap.size) {
    const since = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    const seen = new Set(picked.map((p) => p.listing_key));
    for (let from = 0; from < 60000 && picked.length < max; from += 1000) {
      const { data, error } = await ctx.db.from("marketplace_listings").select("listing_key, product_id, products(category)")
        .eq("marketplace", ctx.marketplaceId).eq("status", "error").ilike("last_error", "%kategorisi yok%").lt("updated_at", since)
        .not("product_id", "is", null).order("listing_key").range(from, from + 999);
      if (error || !data?.length) break;
      for (const r of data as any[]) {
        if (picked.length >= max) break;
        if (!seen.has(r.listing_key) && ctx.catMap.get(r.products?.category)?.category_id) { picked.push({ listing_key: r.listing_key, product_id: r.product_id }); seen.add(r.listing_key); }
      }
      if (data.length < 1000) break;
    }
  }
  if (picked.length < max) {
    // 24 saat (K 28.11 "gereksiz işleri kaldır"): 6 saatte bir aynı ~3.600 hata (özellik/görsel) yeniden deneniyor, saatte ~20'si geçiyordu.
    // Kategorisi sonradan eşlenenler yukarıdaki öncelikli yoldan 2 saatte alınır.
    const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const { data, error } = await ctx.db.from("marketplace_listings").select("listing_key, product_id, last_error")
      .eq("marketplace", ctx.marketplaceId).eq("status", "error").lt("updated_at", since).not("product_id", "is", null).order("updated_at").limit(max * 2);
    if (error) return { skipped: error.message };
    for (const r of data ?? []) {
      if (picked.length >= max) break;
      if (/kategorisi yok|zorunlu özellik|Marka riski|özellik listesi|görsel hazırlanamadı|görsel yok/i.test(String(r.last_error ?? ""))) picked.push(r);
    }
  }
  if (!picked.length) return { requeued: 0, stale: 0, jobs: 0 };
  const now = new Date().toISOString();
  const byProduct = new Map<string, string[]>();
  for (const r of picked) byProduct.set(r.product_id, [...(byProduct.get(r.product_id) ?? []), r.listing_key]);
  const ids = [...byProduct.keys()];
  let jobs = 0, requeued = 0;
  for (let i = 0; i < ids.length; i += 100) {
    const part = ids.slice(i, i + 100);
    const { error: je } = await ctx.db.from("jobs").insert({ type, marketplace: ctx.marketplaceId, payload: { product_ids: part }, idempotency_key: `retry:${ctx.marketplaceId}:${now}:${i / 100}`, created_by: "otomatik yeniden deneme" });
    if (je) continue;
    jobs++;
    const keys = part.flatMap((p) => byProduct.get(p) ?? []);
    requeued += keys.length;
    for (let k = 0; k < keys.length; k += 500) await ctx.db.from("marketplace_listings").update({ status: "queued", updated_at: now }).eq("marketplace", ctx.marketplaceId).in("listing_key", keys.slice(k, k + 500));
  }
  return { requeued, stale: stale.data?.length ?? 0, jobs };
}

// Onaylı Trendyol ilanlarının özellikleri ve kategori adı ürün kaydına (yalnızca boş anahtarlar; elle girilen ezilmez).
// Daha önce gönderilmiş ürünler için de geçerli: Hepsiburada/N11 gönderiminde aynı özellikler yeniden çıkarılmaz.
export async function learnFromListings(db: any, marketplace: string, listings: Listing[], max = 4000): Promise<{ checked: number; updated: number; errors: number }> {
  const out = { checked: 0, updated: 0, errors: 0 };
  if (marketplace !== "trendyol") return out;
  const byKey = new Map(listings.filter((l) => l.status !== "closed" && (l.attributes || l.categoryName)).map((l) => [l.id, l]));
  if (!byKey.size) return out;
  const todo: { id: string; attributes: Record<string, unknown> }[] = [];
  for (let last = ""; todo.length < max; ) {
    const { data, error } = await db.from("marketplace_listings").select("listing_key, product_id, products(attributes)")
      .eq("marketplace", marketplace).not("product_id", "is", null).gt("listing_key", last).order("listing_key").limit(1000);
    if (error || !data?.length) break;
    last = (data as any[])[data.length - 1].listing_key;
    for (const r of data as any[]) {
      const l = byKey.get(r.listing_key);
      if (!l || !r.product_id) continue;
      out.checked++;
      const known = r.products?.attributes && typeof r.products.attributes === "object" && !Array.isArray(r.products.attributes) ? r.products.attributes : {};
      const add: Record<string, string> = {};
      for (const [k, v] of Object.entries(l.attributes ?? {})) if (known[k] == null && v) add[k] = String(v).slice(0, 200);
      if (l.categoryName && known["Trendyol kategori adı"] == null) add["Trendyol kategori adı"] = String(l.categoryName).slice(0, 200);
      // K 12.11: onaylı ilanın kategori NUMARASI da ürüne (elle seçilmiş gibi öncelik alır): ilan silinip ürün yeniden gelince kategori yeniden tahmin edilmez
      if (l.categoryId && l.status === "active" && known["Trendyol kategori"] == null && /^\d{1,12}$/.test(String(l.categoryId))) add["Trendyol kategori"] = String(l.categoryId);
      if (Object.keys(add).length && !todo.some((t) => t.id === r.product_id)) todo.push({ id: r.product_id, attributes: { ...add, ...known } });
      if (todo.length >= max) break;
    }
    if (data.length < 1000) break;
  }
  // 12.11 gece: 10 eşzamanlı x 4000 ürün (kategori numarası öğrenmesi 45 bin ürünü birden güncelledi) veritabanını çökertti -> 3 eşzamanlı
  for (let i = 0; i < todo.length; i += 3) {
    const res = await Promise.all(todo.slice(i, i + 3).map((t) => db.from("products").update({ attributes: t.attributes }).eq("id", t.id)));
    for (const r of res) if (r.error) out.errors++; else out.updated++;
  }
  return out;
}

// Toplu katalog eşleştirme (Amazon): jobs "match_products:<pazaryeri>" { product_ids }.
// Pazaryerine yazmaz (yalnızca katalog araması): önizleme modunda da çalışır. EAN ile tek sonuç otomatik onaylanır, diğerleri aday.
export async function processMatchJobs(ctx: DbCtx, worker: string): Promise<{ jobs: number; searched: number; auto: number; suggested: number; none: number }> {
  const out = { jobs: 0, searched: 0, auto: 0, suggested: 0, none: 0 };
  if (!ctx.mp.findCatalogMatches) return out;
  const { data: jobs, error } = await ctx.db.rpc("job_claim", { worker, kinds: [`match_products:${ctx.marketplaceId}`], max_n: 3 });
  if (error || !jobs?.length) return out;
  for (const job of jobs as any[]) {
    out.jobs++;
    try {
      const ids: string[] = (job.payload?.product_ids ?? []).slice(0, 300);
      const { data: products, error: pe } = await ctx.db.from("products").select("id, title, product_variants(id, barcode)").in("id", ids);
      if (pe) throw new Error(pe.message);
      const vids = (products ?? []).flatMap((p: any) => (p.product_variants ?? []).map((v: any) => v.id));
      // Zaten onaylı / aday bulunmuş varyantlar tekrar aranmaz
      const known = new Set<string>();
      if (vids.length) {
        const { data } = await ctx.db.from("marketplace_matches").select("variant_id").eq("marketplace", ctx.marketplaceId).in("variant_id", vids).neq("status", "rejected");
        for (const r of data ?? []) known.add(r.variant_id);
      }
      const now = new Date().toISOString();
      for (const p of products ?? []) for (const v of p.product_variants ?? []) {
        if (known.has(v.id)) continue;
        out.searched++;
        const byEan = isRealGtin(v.barcode) ? await ctx.mp.findCatalogMatches!({ ean: v.barcode }).catch(() => []) : [];
        const cands = byEan.length ? byEan : await ctx.mp.findCatalogMatches!({ title: p.title }).catch(() => []);
        if (!cands.length) { out.none++; continue; }
        const auto = byEan.length === 1;
        auto ? out.auto++ : out.suggested++;
        await ctx.db.from("marketplace_matches").upsert(cands.map((c) => ({ marketplace: ctx.marketplaceId, variant_id: v.id, product_id: p.id, external_id: c.asin, title: c.title?.slice(0, 300), brand: c.brand ?? null, image: c.image ?? null, matched_by: c.by, status: auto ? "confirmed" : "suggested", decided_by: auto ? "otomatik (EAN)" : null, updated_at: now })), { onConflict: "marketplace,variant_id,external_id" });
      }
      await ctx.db.rpc("job_finish", { job_id: job.id, ok: true, res: { ...out }, err: null });
    } catch (e: any) {
      await ctx.db.rpc("job_finish", { job_id: job.id, ok: false, res: null, err: String(e?.message ?? e) });
    }
  }
  return out;
}
