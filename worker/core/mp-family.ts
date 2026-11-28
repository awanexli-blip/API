// Pazaryeri aileleri (K 28.11): ikinci Hepsiburada mağazası "hepsiburada2" (Mardoni). Kimlikler sabit; yalnızca görünen etiketler mağaza adıdır.
// Saf yardımcılar (bağımlılık yok): hem worker hem panel (lib/app) içe aktarır.
export const HB_IDS = ["hepsiburada", "hepsiburada2"] as const;
export type HbId = (typeof HB_IDS)[number];

/** Hepsiburada ailesinden mi (kategori/özellik/kargo/komisyon/sipariş kuralları iki mağazada aynıdır) */
export const isHb = (id?: string | null): boolean => id === "hepsiburada" || id === "hepsiburada2";
/** Aynı ailedeki öteki mağaza (HB değilse null) */
export const hbSibling = (id?: string | null): HbId | null => (id === "hepsiburada" ? "hepsiburada2" : id === "hepsiburada2" ? "hepsiburada" : null);
/** Platform geneli veri (category_map, mp_categories, özellikler, worker/data/hepsiburada) için kullanılacak kimlik: HB ailesi hep "hepsiburada" */
export const catalogMp = (id: string): string => (isHb(id) ? "hepsiburada" : id);
/** Ortam değişkeni öneki: hepsiburada -> HB_, hepsiburada2 -> HB2_ */
export const hbEnvPrefix = (id: string): "HB" | "HB2" => (id === "hepsiburada2" ? "HB2" : "HB");

export const MP_LABELS: Record<string, string> = {
  trendyol: "Trendyol",
  hepsiburada: "Hepsiburada ÖzSaray",
  hepsiburada2: "Hepsiburada Mardoni",
  amazon: "Amazon TR",
  pazarama: "Pazarama",
};
export const mpLabel = (id?: string | null): string => (id ? MP_LABELS[id] ?? id : "");
/** Tedarikçi siparişi kanal adı (supplier-order) */
export const channelName = (id?: string | null): string => (isHb(id) ? "Hepsiburada" : "Trendyol");
