// Barkod sahibi denetimi (K 28.11 yük azaltma). product_variants.barcode tekil: tedarikçi XML'indeki barkod başka bir üründe
// (çoğunlukla başka tedarikçinin aynı ürünü) kayıtlıysa product_import satırı "duplicate key ... product_variants_barcode_key" ile düşer.
// Bezos (~5.600) ve Toptancım (~11.000) her saat aynı ürünleri yeniden deneyip veritabanını boşuna yoruyordu.
// Kayıttan önce barkod sahibi okunur:
//  - yeni ürün (veritabanında yok): hiç gönderilmez, "skipped" + neden (aynı ürün başka kaynaktan zaten var; barkodsuz açmak çoklama olurdu)
//  - var olan ürün: yalnızca çakışan varyantın barkod alanı yükten çıkarılır (mevcut barkod korunur), ürünün geri kalanı kaydedilir
import { chunk } from "./util.ts";

export type OwnerInfo = { sku: string; source: string | null };
type Item = { row: number; payload: { sku: string; variants?: { sku: string; barcode?: string | null }[] } };

/** Saf karar (testli). owner: barkod -> o barkodun veritabanındaki sahibi. */
export function applyBarcodeOwners<T extends Item>(items: T[], owner: Map<string, OwnerInfo>, existing: Set<string>) {
  const keep: T[] = [];
  const skipped: { row: number; sku: string; error: string }[] = [];
  let dropped = 0;
  for (const it of items) {
    const vs = it.payload.variants ?? [];
    const mine = new Set(vs.map((v) => v.sku));
    const clash = vs.filter((v) => v.barcode && owner.has(v.barcode) && !mine.has(owner.get(v.barcode)!.sku));
    if (!clash.length) { keep.push(it); continue; }
    if (!existing.has(it.payload.sku)) {
      const o = owner.get(clash[0].barcode!)!;
      skipped.push({ row: it.row, sku: it.payload.sku, error: `Barkod ${clash[0].barcode} başka üründe kayıtlı (${o.source ?? "?"} / ${o.sku}); aynı ürün zaten var, kopya açılmadı` });
      continue;
    }
    for (const v of clash) { delete v.barcode; dropped++; }
    keep.push(it);
  }
  return { keep, skipped, dropped };
}

/** Yükteki barkodların sahiplerini okur (200'lük parçalar). Hata: atılır (içe aktarma eski davranışa düşmez, sessiz geçmez). */
export async function loadBarcodeOwners(db: any, items: Item[]): Promise<Map<string, OwnerInfo>> {
  const codes = [...new Set(items.flatMap((it) => (it.payload.variants ?? []).map((v) => v.barcode).filter((b): b is string => !!b)))];
  const owner = new Map<string, OwnerInfo>();
  for (const part of chunk(codes, 200)) {
    const { data, error } = await db.from("product_variants").select("sku, barcode, products(source)").in("barcode", part);
    if (error) throw new Error(`Barkod sahipleri okunamadı: ${error.message}`);
    for (const r of data ?? []) owner.set(r.barcode, { sku: r.sku, source: r.products?.source ?? null });
  }
  return owner;
}
