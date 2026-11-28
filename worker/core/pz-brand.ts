// Pazarama marka kapısı (K 28.11, "bol ürün"). İki yol, ikisi de temkinli:
//  1) GERÇEK MARKA: ürünün kendi markası yer tutucu değil, barkod gerçek GTIN (GS1 aralığı, katalogda bilinen firma kodu),
//     marka/başlık/açıklamada lisanslı-korumalı marka yok ve marka Pazarama listesinde BİREBİR var -> ürün kendi markasıyla gider.
//     Marka Pazarama'da yoksa gönderilmez (başka markayla ASLA açılmaz).
//  2) MARKASIZ: yer tutucu markalı ürün yalnızca iki görsel modelin "Markasız doğrulandı"=evet dediği durumda
//     (worker/vision-attrs.ts), tedarikçinin pazaryeri markasıyla gider (Pazarama'da resmi "Markasız" markası yok, 28.11 canlı arama).
// Saf mantık (ağ yok: marka sorgusu parametre), testleri tests/pz-brand.test.ts.
import { placeholderBrand, isTyGtin, gtinPrefix, licensedHit } from "./ty-safe.ts";

// Pazarama ek lisanslı karakter/marka listesi (28.11 denemesinde lisanslı puzzle'lar Disney/DreamWorks karakterleriyle geçmişti; ty-safe LICENSED bunları kapsamıyor)
const PZ_LICENSED = /(?<![\p{L}])(incredibles|vampirina|lion king|aslan kral|gabby|gorjuss|pixar|dreamworks|kung fu panda|cinderella|külkedisi|101 dalmatian|dalmatian|dalmaçyalı|toy story|cars 3|moana|vaiana|rapunzel|zootropolis|trolls|shrek|minion|sünger bob|spongebob|ben 10|miraculous|şirinler|smurf|bluey|peppa|pj masks|paw patrol|sonic|süper mario|mario kart|tom ve jerry|tom and jerry|powerpuff|rubble|cocomelon|matchbox|tomy|play-doh|monster high|lol surprise|labubu|squishmallow|hatchimals|furby|disney|marvel|coco puzzle)(?![\p{L}])/iu;

export type PzBrandInput = { brand?: string | null; title?: string | null; description?: string | null; barcode?: string | null; verifiedNoBrand: boolean };
export type PzBrandCtx = { exists: (brand: string) => Promise<boolean>; extraPlaceholders?: string[]; knownPrefixes?: Set<string> };
export type PzBrandDecision = { ok: true; path: "real" | "nobrand"; brand?: string } | { ok: false; reason: string };

export async function pzBrandGate(p: PzBrandInput, ctx: PzBrandCtx): Promise<PzBrandDecision> {
  const brand = String(p.brand ?? "").trim();
  if (brand && !placeholderBrand(brand, ctx.extraPlaceholders)) {
    const code = String(p.barcode ?? "").trim();
    if (!isTyGtin(code)) return { ok: false, reason: `Pazarama gerçek marka yolu: "${brand}" markalı ürünün barkodu gerçek GTIN değil` };
    if (ctx.knownPrefixes) { const pre = gtinPrefix(code); if (pre != null && !ctx.knownPrefixes.has(pre)) return { ok: false, reason: `Pazarama gerçek marka yolu: firma kodu katalogda tek (${code}), rastgele üretilmiş barkod şüphesi` }; }
    const lic = licensedHit(brand) ?? licensedHit(p.title) ?? licensedHit(p.description) ?? `${brand} ${p.title ?? ""}`.replace(/İ/g, "i").toLowerCase().match(PZ_LICENSED)?.[1];
    if (lic) return { ok: false, reason: `Pazarama gerçek marka yolu: marka/lisans riski ("${lic}")` };
    let found: boolean;
    try { found = await ctx.exists(brand); } catch (e: any) { return { ok: false, reason: `Pazarama marka sorgusu başarısız (geçici): ${String(e?.message ?? e).slice(0, 120)}` }; }
    if (!found) return { ok: false, reason: `Pazarama marka listesinde yok: "${brand}" (başka markayla açılmaz)` };
    return { ok: true, path: "real", brand: brand.slice(0, 100) };
  }
  if (p.verifiedNoBrand) return { ok: true, path: "nobrand" };
  return { ok: false, reason: "Fotoğrafta/açıklamada marka kontrolü yapılmadı ya da marka görünüyor (görsel inceleme gerekli)" };
}

let prefixCache: Promise<Set<string>> | null = null;
/** Katalogda en az 3 üründe geçen firma kodları (migration 101 RPC); okunamazsa hata fırlatır (gönderim durur, güvenli taraf). */
export function loadPzPrefixes(db: any): Promise<Set<string>> {
  return (prefixCache ??= (async () => {
    const out = new Set<string>();
    for (let from = 0; ; from += 1000) {
      const r = await db.rpc("gtin_known_prefixes", { p_min: 3 }).order("prefix").range(from, from + 999);
      if (r.error) { prefixCache = null; throw new Error(`Pazarama marka kapısı: barkod önekleri okunamadı: ${r.error.message}`); }
      for (const x of r.data ?? []) out.add(x.prefix);
      if ((r.data ?? []).length < 1000) break;
    }
    return out;
  })());
}
