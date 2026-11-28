import type { Marketplace } from "./types.ts";
import { createTrendyol } from "./trendyol.ts";
import { createHepsiburada } from "./hepsiburada.ts";
import { createAmazon } from "./amazon.ts";
import { createPazarama } from "./pazarama.ts";

// Yeni pazaryeri: adaptörü yaz, buraya ekle. Kimlik bilgileri yalnızca seçilen pazaryeri için okunur.
const registry: Record<string, () => Marketplace> = {
  trendyol: createTrendyol,
  hepsiburada: () => createHepsiburada(),
  hepsiburada2: () => createHepsiburada({ id: "hepsiburada2" }), // K 28.11: ikinci HB mağazası (Mardoni), HB2_* ortam değişkenleri
  amazon: createAmazon,
  pazarama: createPazarama,
};

export const marketplaceIds = Object.keys(registry);

export function getMarketplace(id: string): Marketplace {
  const make = registry[id];
  if (!make) throw new Error(`Bilinmeyen pazaryeri: ${id}. Geçerli olanlar: ${marketplaceIds.join(", ")}`);
  return make();
}
