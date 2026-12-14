// Mağazaya özel tedarikçi akışı (K 14.12, migration 107): Bezos her mağazaya ayrı XML ve ayrı iskonto verir.
// app_state 'mp_source:<pazaryeri>' = {"supplier":"bezos","url_env":"BEZOS_MARDONI_XML"}: bağlantı (yalnızca sunucu env'inde) okunur,
// tedarikçinin içe aktarmasıyla AYNI eşleme ve fiyat kuralından geçer (KDV hariç fiyat * (1 + kdv), varyant fiyatı, varyant kodu),
// varyant SKU'su veritabanındaki ürünle eşlenir ve mp_variant_source yazılır. Ürün tablosuna dokunmaz (ana içe aktarma ayrı sürer).
// Kullanım: node --experimental-strip-types worker/mp-source.ts <pazaryeri> [--dry]
import { createClient } from "@supabase/supabase-js";
import { XMLParser } from "fast-xml-parser";
import { env, chunk } from "./core/util.ts";
import { safeFetch } from "./core/safe-fetch.ts";
import { buildItems, buildItemsChunked, CHUNK_MIN_BYTES } from "./import-xml.ts";
import { feedSupplier, flattenGoogleFeed, flattenVarDeger } from "../lib/supplier-xml.ts";
import { mpSourceCfg } from "./core/mp-source.ts";
import { notifyOnce } from "./core/notify.ts";
import { esc } from "./core/telegram.ts";

export type SrcRow = { sku: string; cost: number; stock: number; active: boolean };

/** İçe aktarma yüklerinden varyant satırları (maliyet KDV dahil; varyantın kendi fiyatı yoksa ürününki) */
export function rowsFromPayloads(payloads: any[]): SrcRow[] {
  const out: SrcRow[] = [];
  for (const p of payloads) for (const v of p.variants ?? []) {
    const cost = Number(v.cost_price ?? p.cost_price);
    if (!v.sku || !(cost > 0)) continue;
    out.push({ sku: String(v.sku), cost: Math.round(cost * 100) / 100, stock: Math.max(0, Number(v.stock) || 0), active: p.status !== "draft" });
  }
  return out;
}

/** Eski satırların silinmesi güvenli mi: akış bir anda yarıdan fazla küçüldüyse (bozuk/eksik indirme) silinmez */
export const pruneSafe = (prev: number, now: number) => prev === 0 || now >= prev * 0.5;

async function main() {
  const mp = String(process.argv[2] ?? "");
  const dry = process.argv.includes("--dry");
  if (!/^[a-z0-9]+$/.test(mp)) throw new Error("kullanım: mp-source.ts <pazaryeri> [--dry]");
  const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
  const cfg = await mpSourceCfg(db, mp);
  if (!cfg) { console.log(`${mp}: mağaza akışı ayarı yok (app_state mp_source:${mp}), atlandı`); return; }
  const url = process.env[cfg.url_env];
  if (!url) throw new Error(`${mp}: ${cfg.url_env} sunucu ortamında yok`);
  const { data: sup, error: se } = await db.from("suppliers").select("*").eq("code", cfg.supplier).single();
  if (se || !sup) throw new Error(`tedarikçi ${cfg.supplier} okunamadı: ${se?.message ?? "yok"}`);
  const source = `xml:${cfg.supplier}`;

  const res = await safeFetch(url, { maxBytes: 300 * 1048576, timeoutMs: 5 * 60_000 });
  if (!res.ok) throw new Error(`${mp} akışı indirilemedi (HTTP ${res.status}${res.status === 503 ? ", tedarikçi dosyayı hazırlıyor olabilir" : ""})`);
  const fs = feedSupplier(sup, null);
  const built = res.body.length >= CHUNK_MIN_BYTES
    ? buildItemsChunked(res.body, fs, new Set(), new Set(), 3000, new Map(), flattenVarDeger)
    : buildItems(new XMLParser({ ignoreAttributes: true, trimValues: true, parseTagValue: false }).parse(flattenVarDeger(flattenGoogleFeed(res.text()))), fs);
  if (!built || !built.total) throw new Error(`${mp} akışında ürün listesi bulunamadı (${sup.item_path})`);
  const rows = rowsFromPayloads(built.items.map((i) => i.payload));
  console.log(`${mp}: ${built.total} ürün, ${built.items.length} geçerli, ${built.errors.length} hatalı, ${rows.length} varyant`);

  // SKU -> veritabanındaki varyant (aynı tedarikçinin ürünleri)
  const bySku = new Map<string, { variant_id: string; product_id: string }>();
  for (const part of chunk(rows.map((r) => r.sku), 300)) {
    const r = await db.from("product_variants").select("id, sku, product_id, products!inner(source)").in("sku", part).eq("products.source", source);
    if (r.error) throw new Error(`varyantlar okunamadı: ${r.error.message}`);
    for (const x of r.data ?? []) bySku.set(x.sku, { variant_id: x.id, product_id: x.product_id });
  }
  const now = new Date().toISOString();
  const up = rows.filter((r) => bySku.has(r.sku)).map((r) => ({ marketplace: mp, ...bySku.get(r.sku)!, sku: r.sku, cost_price: r.cost, stock: r.stock, active: r.active, seen_at: now }));
  const missing = rows.length - up.length;
  const prevQ = await db.from("mp_variant_source").select("variant_id", { count: "exact", head: true }).eq("marketplace", mp);
  if (prevQ.error) throw new Error(`mp_variant_source okunamadı: ${prevQ.error.message}`);
  const prev = prevQ.count ?? 0;
  const summary = { marketplace: mp, xml: built.total, variants: rows.length, matched: up.length, notInDb: missing, prev, stocked: up.filter((r) => r.stock > 0 && r.active).length };
  if (dry) { console.log(JSON.stringify({ dry: true, ...summary, sample: up.slice(0, 3).map((r) => ({ sku: r.sku, cost: r.cost_price, stock: r.stock })) })); return; }
  for (const part of chunk(up, 500)) {
    const r = await db.from("mp_variant_source").upsert(part, { onConflict: "marketplace,variant_id" });
    if (r.error) throw new Error(`mp_variant_source yazılamadı: ${r.error.message}`);
  }
  // Akıştan kalkan varyantlar: satılmaz (satır silinir). Akış bir anda yarıdan fazla küçüldüyse silinmez (bozuk indirme koruması)
  let pruned = 0;
  if (pruneSafe(prev, up.length)) {
    const r = await db.from("mp_variant_source").delete({ count: "exact" }).eq("marketplace", mp).lt("seen_at", now);
    if (r.error) throw new Error(`eski satırlar silinemedi: ${r.error.message}`);
    pruned = r.count ?? 0;
  } else console.error(`${mp}: akış ${prev} -> ${up.length} küçüldü, eski satırlar silinmedi`);
  console.log(JSON.stringify({ ...summary, pruned }));
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("worker/mp-source.ts")) {
  await main().catch(async (e) => {
    console.error(String(e?.message ?? e));
    // Telegram: yalnızca 503 dışı hata ve 3 saatte bir (K 10.12: tek seferlik zaman aşımı bildirilmez)
    if (!/HTTP 503/.test(String(e?.message))) {
      try {
        const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
        const now = new Date();
        await notifyOnce(db, `mpsource:${process.argv[2]}:${now.toISOString().slice(0, 10)}T${Math.floor(now.getUTCHours() / 3)}`, `📦 <b>Mağaza akışı (${esc(process.argv[2])}) okunamadı</b>\n${esc(String(e?.message ?? e).slice(0, 300))}`);
      } catch { /* bildirim de olmazsa günlükte kalır */ }
    }
    process.exitCode = 1;
  });
}
