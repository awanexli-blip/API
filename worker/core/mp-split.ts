// Mağazalar arası ürün dağılımı (K 28.11, "farklı ürünler"): bir ürün (varyant) yalnızca TEK Hepsiburada mağazasında olur.
// Öteki mağazada (hepsiburada <-> hepsiburada2) aşağıdaki durumlarda ilanı olan varyant, bu mağazaya YENİ ilan olarak gönderilmez:
//   live (yayında) · sent (gönderildi, sonuç bekleniyor) · queued (sırada) · pending_approval (HB onayında)
//   error (hata aldı ama senkron "düzeltilebilir hata"larla yeniden deneyecek: requeueFixable; kategori/özellik hatası öteki mağazada da aynı olur)
// Gönderimi engellemeyenler: rejected (HB reddetti), closed (kapatıldı), gone (silindi). Bu durumda öteki mağaza ürünü alabilir.
// K 14.12: mağazalardan birinde app_state mp_source ayarı varsa (mağazaya özel akış, migration 107) kural uygulanmaz.
// Zaten kendi mağazamızda olan ilanlara dokunulmaz (fiyat/stok senkronu sürer); kural yalnızca yeni ilan açmayı denetler.
import { hbSibling } from "./mp-family.ts";
import { mpSourceCfg } from "./mp-source.ts";

export const SIBLING_BLOCKING = ["live", "sent", "queued", "pending_approval", "error"] as const;
export const blocksSibling = (status?: string | null): boolean => (SIBLING_BLOCKING as readonly string[]).includes(String(status ?? ""));

/** Saf karar: öteki mağazadaki ilan durumlarından (varyant -> durumlar) bu mağazaya gönderimi engelleyen varyantlar */
export function heldVariants(rows: { variant_id: string | null; status: string | null }[]): Set<string> {
  const out = new Set<string>();
  for (const r of rows) if (r.variant_id && blocksSibling(r.status)) out.add(r.variant_id);
  return out;
}

/** Öteki HB mağazasında tutulan varyantlar. HB ailesi değilse boş küme. Okuma hatası atılır (güvenli taraf: gönderim durur). */
export async function siblingHeld(db: any, marketplaceId: string, variantIds: string[]): Promise<Set<string>> {
  const sib = hbSibling(marketplaceId);
  if (!sib || !variantIds.length) return new Set();
  // K 14.12: mağazalardan biri kendi tedarikçi akışıyla çalışıyorsa (Mardoni: yalnızca kendi Bezos bağlantısı) katalog ayrıdır, kural uygulanmaz
  if ((await mpSourceCfg(db, marketplaceId)) || (await mpSourceCfg(db, sib))) return new Set();
  const rows: { variant_id: string | null; status: string | null }[] = [];
  for (let i = 0; i < variantIds.length; i += 200) {
    const r = await db.from("marketplace_listings").select("variant_id, status").eq("marketplace", sib).in("variant_id", variantIds.slice(i, i + 200)).in("status", [...SIBLING_BLOCKING]);
    if (r.error) throw new Error(`Öteki Hepsiburada mağazasının ilanları okunamadı (gönderim durduruldu): ${r.error.message}`);
    rows.push(...(r.data ?? []));
  }
  return heldVariants(rows);
}
