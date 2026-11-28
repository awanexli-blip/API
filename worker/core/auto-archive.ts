// Kalkan ürünleri otomatik arşivleme ve geri açma (K 28.11 yük azaltma; migration 105).
// Arşiv: yalnızca XML'den kalkan + 14 gündür değişmeyen + stok/rezerve 0 + yayında/gönderilmiş ilanı olmayan (SQL karar verir).
// Geri açma: otomatik arşivlenmiş ürün XML'e geri gelirse önceki durumuna döner. Hata içe aktarmayı düşürmez ama sessiz de kalmaz (mesaja yazılır).
import { chunk } from "./util.ts";

export async function autoArchive(db: any, source: string, goneIds: string[], inXmlSkus: string[]) {
  const out = { archived: 0, restored: 0, error: "" };
  try {
    for (const part of chunk(inXmlSkus, 5000)) {
      const r = await db.rpc("auto_archive_restore", { p_source: source, p_skus: part });
      if (r.error) throw new Error(`geri açma: ${r.error.message}`);
      out.restored += Number(r.data ?? 0);
    }
    for (const part of chunk(goneIds, 2000)) {
      const r = await db.rpc("auto_archive_stale", { p_source: source, p_ids: part, p_days: 14 });
      if (r.error) throw new Error(`arşiv: ${r.error.message}`);
      out.archived += Number(r.data ?? 0);
    }
  } catch (e: any) { out.error = String(e?.message ?? e).slice(0, 200); console.error(`${source} otomatik arşiv:`, out.error); }
  return out;
}
