// Mağazaya özel tedarikçi akışı (K 14.12, migration 107): ayar app_state 'mp_source:<pazaryeri>' varsa o pazaryeri YALNIZCA
// mp_variant_source'taki varyantları satar; maliyet ve stok oradan gelir (Bezos mağaza başına ayrı XML ve iskonto verir).
// Ayar yoksa null döner ve hiçbir şey değişmez (diğer pazaryerleri eskisi gibi).
import { readAll } from "./util.ts";

export type MpSrc = { cost: number; stock: number; active: boolean };
export type MpSourceCfg = { supplier: string; url_env: string };

export function parseMpSourceCfg(value: unknown): MpSourceCfg | null {
  try {
    const v = typeof value === "string" ? JSON.parse(value) : value;
    if (v && typeof v.supplier === "string" && /^[a-z0-9_]+$/.test(v.supplier) && typeof v.url_env === "string" && /^[A-Z0-9_]+$/.test(v.url_env)) return { supplier: v.supplier, url_env: v.url_env };
  } catch { /* bozuk ayar: yok sayılmaz, aşağıda hata */ }
  return null;
}

export async function mpSourceCfg(db: any, marketplace: string): Promise<MpSourceCfg | null> {
  const { data, error } = await db.from("app_state").select("value").eq("key", `mp_source:${marketplace}`).maybeSingle();
  if (error) throw new Error(`mağaza akışı ayarı okunamadı: ${error.message}`);
  if (!data) return null;
  const c = parseMpSourceCfg(data.value);
  if (!c) throw new Error(`mp_source:${marketplace} ayarı bozuk (supplier + url_env gerekli)`); // güvenli taraf: senkron durur, tüm katalog gönderilmez
  return c;
}

/** Ayar varsa varyant -> {maliyet, stok}; yoksa null. Okuma hatası atılır (güvenli taraf). */
export async function loadMpSource(db: any, marketplace: string): Promise<Map<string, MpSrc> | null> {
  if (!(await mpSourceCfg(db, marketplace))) return null;
  const r = await readAll<any>((a, b) => db.from("mp_variant_source").select("variant_id, cost_price, stock, active").eq("marketplace", marketplace).order("variant_id").range(a, b));
  if (r.error) throw new Error(`mağaza akışı okunamadı: ${r.error.message}`);
  return new Map(r.data.map((x: any) => [String(x.variant_id), { cost: Number(x.cost_price), stock: Number(x.stock) || 0, active: x.active !== false }]));
}

/** Varyanta mağaza akışını uygular: akışta yoksa null (bu mağazada satılmaz), varsa maliyet ve stok akıştan. */
export function applyMpSource<V extends { id?: string; stock?: any; cost_price?: any }>(src: Map<string, MpSrc> | null, variantId: string | null | undefined, v: V): V | null {
  if (!src) return v;
  const m = variantId ? src.get(String(variantId)) : undefined;
  if (!m || !(m.cost > 0)) return null;
  return { ...v, cost_price: m.cost, stock: m.active ? m.stock : 0 };
}

/** Gönderim: ürünün yalnızca akıştaki varyantları kalır (maliyet/stok akıştan); hiç kalmayan ürün listeden çıkar. */
export function filterProductsByMpSource<P extends { product_variants?: any[] }>(src: Map<string, MpSrc> | null, products: P[]): { products: P[]; dropped: number } {
  if (!src) return { products, dropped: 0 };
  const out: P[] = [];
  let dropped = 0;
  for (const p of products) {
    const vs = (p.product_variants ?? []).map((v: any) => applyMpSource(src, v.id, v)).filter(Boolean);
    if (vs.length) out.push({ ...p, product_variants: vs }); else dropped++;
  }
  return { products: out, dropped };
}

/** K 15.12: pazaryeri taban satış fiyatı (app_state 'min_sale_price:<pazaryeri>', TL, KDV dahil). Yoksa null. */
export async function loadMinSalePrice(db: any, marketplace: string): Promise<number | null> {
  const { data, error } = await db.from("app_state").select("value").eq("key", `min_sale_price:${marketplace}`).maybeSingle();
  if (error) throw new Error(`taban fiyat ayarı okunamadı: ${error.message}`);
  const n = Number(data?.value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Taban fiyat: formül fiyatı tabanın altındaysa tabana çekilir (kâr artar, zarar olmaz). Elle girilen sabit fiyata dokunulmaz. */
export const applyMinSale = (price: number, min: number | null | undefined) => (min != null && min > 0 && price < min ? min : price);
