import { createHash } from "crypto";
import { admin, MARKETPLACES, type Actor } from "@/lib/server";
import { dispatchWorkflow } from "@/lib/github";
import { isHb, mpLabel } from "@/worker/core/mp-family";
import { siblingHeld } from "@/worker/core/mp-split";

const UUID = /^[0-9a-f-]{36}$/i;
// worker/core/db-products.ts listingKeyOf ile aynı: BayilikXML ürünleri "OS13-" + SKU, diğerleri varyant barkodu
// Amazon: SKU = varyant SKU'su (worker/marketplaces/amazon.ts listingKeyFor)
const keyOf = (source: string, v: { sku: string; barcode: string | null }, mp: string) => (mp === "amazon" ? v.sku : source === "xml:bayilik" ? `OS13-${v.sku}` : v.barcode ?? "");
const fail = (error: string, status = 400) => ({ status, body: { error } as any });
const dbFail = (e: { code?: string; message?: string }) => { console.error("db hatası", e.code ?? "", (e.message ?? "").slice(0, 300)); return fail(`Veritabanı hatası${e.code ? ` (${e.code})` : ""}`, 500); };

// "Pazaryerine gönder" ortak mantığı (API rotası ve Amazon toplu eşleştirme aynı yolu kullanır; dahili HTTP çağrısı yok)
// Ürünler kuyruğa (jobs: send_products:<pazaryeri>) ve ilan tablosuna "sırada" olarak yazılır; gönderimi bir sonraki senkron yapar.
// now: true -> senkron hemen başlatılır (GitHub Actions, mod "update").
export async function queueSend(a: Actor, b: { product_ids?: unknown; marketplace?: unknown; now?: unknown }): Promise<{ status: number; body: any }> {
  const marketplace = String(b.marketplace ?? "trendyol");
  if (!MARKETPLACES.includes(marketplace)) return fail("Geçersiz pazaryeri");
  if (marketplace !== "trendyol") {
    const { data: ms } = await admin().from("marketplace_settings").select("enabled").eq("marketplace", marketplace).maybeSingle();
    if (!ms?.enabled) return fail(marketplace === "amazon"
      ? "Amazon kapalı: kimlik bilgilerini girip Amazon → Fiyat ayarları'ndan aç (docs/AMAZON_KURULUM.md)"
      : isHb(marketplace)
        ? `${mpLabel(marketplace)} kapalı: ${marketplace === "hepsiburada2" ? "sunucuda HB2_* kimlik bilgileri tanımlanıp " : ""}${mpLabel(marketplace)} → Fiyat ayarları'ndan "Bu pazaryeri aktif" işaretlenmeli`
        : "Hepsiburada kapalı: Hepsiburada → Fiyat ayarları'ndan aç");
  }
  const ids: string[] = [...new Set<string>((Array.isArray(b.product_ids) ? b.product_ids : []).filter((x: unknown) => typeof x === "string" && UUID.test(x)))];
  if (!ids.length || ids.length > 200) return fail("1-200 ürün seç");

  const db = admin();
  const { data: products, error } = await db.from("products").select("id, title, status, source, updated_at, product_variants(id, sku, barcode, updated_at)").in("id", ids);
  if (error) return dbFail(error);
  const now = new Date().toISOString();
  const rows: any[] = [];
  const problems: string[] = [];
  for (const p of products ?? []) {
    if (p.status !== "active") { problems.push(`${p.title}: aktif değil`); continue; }
    for (const v of p.product_variants ?? []) {
      const key = keyOf(p.source, v, marketplace);
      if (!key) { problems.push(`${p.title}: barkod yok`); continue; }
      rows.push({ marketplace, listing_key: key, variant_id: v.id, product_id: p.id, status: "queued", title: p.title, last_error: null, updated_at: now });
    }
  }
  // Mağazalar arası dağılım (K 28.11, "farklı ürünler"): öteki Hepsiburada mağazasında ilanı olan varyant bu mağazaya sıraya alınmaz (worker/core/mp-split.ts)
  if (rows.length && isHb(marketplace)) {
    let held: Set<string>;
    try { held = await siblingHeld(db, marketplace, rows.map((r) => r.variant_id)); } catch (e: any) { return dbFail({ message: String(e?.message ?? e) }); }
    for (const r of [...rows]) if (held.has(r.variant_id)) { problems.push(`${r.title}: öteki Hepsiburada mağazasında zaten var (bir ürün tek mağazada olur)`); rows.splice(rows.indexOf(r), 1); }
  }
  // Yayındaki ilan: yeniden gönderim = güncelleme (değişen başlık/açıklama/görsel gider, fiyat-stok senkronla; ilan "yayında" kalır).
  // Onay bekleyen / gönderilmiş / sırada olan yeniden sıraya alınmaz.
  const updateIds = new Set<string>();
  if (rows.length) {
    const { data: ex } = await db.from("marketplace_listings").select("listing_key, status").eq("marketplace", marketplace).in("listing_key", rows.map((r) => r.listing_key));
    const st = new Map((ex ?? []).map((x: any) => [x.listing_key, x.status]));
    for (const r of [...rows]) {
      const s0 = st.get(r.listing_key);
      if (s0 === "live") { updateIds.add(r.product_id); rows.splice(rows.indexOf(r), 1); continue; }
      if (["pending_approval", "sent", "queued"].includes(s0)) { problems.push(`${r.title}: zaten ${s0 === "pending_approval" ? "onay bekliyor" : "sırada"}`); rows.splice(rows.indexOf(r), 1); }
    }
  }
  const sendIds = [...new Set([...rows.map((r) => r.product_id), ...updateIds])];
  if (!sendIds.length) return fail(problems.length ? `Gönderilecek ürün yok: ${problems.slice(0, 5).join("; ")}` : "Gönderilecek ürün yok");

  if (rows.length) {
    const { error: le } = await db.from("marketplace_listings").upsert(rows, { onConflict: "marketplace,listing_key" });
    if (le) return dbFail(le);
  }
  // Aynı ürünler aynı saatte iki kez sıraya girmesin (çift tıklama); ürün düzenlendiyse (updated_at) yeni iş
  const ver = new Map((products ?? []).map((p: any) => [p.id, [p.updated_at, ...(p.product_variants ?? []).map((v: any) => v.updated_at)].join("|")]));
  const hash = createHash("sha1").update(sendIds.sort().map((id) => `${id}@${ver.get(id) ?? ""}`).join(",")).digest("hex").slice(0, 16);
  const idem = `send:${marketplace}:${hash}:${now.slice(0, 13)}`;
  const { data: job, error: je } = await db.from("jobs").insert({ type: `send_products:${marketplace}`, marketplace, payload: { product_ids: sendIds }, idempotency_key: idem, created_by: a.email }).select("id").single();
  if (je && je.code !== "23505") return dbFail(je);

  let started = false, startError: string | null = null;
  if (b.now && a.role === "admin") {
    const r = await dispatchWorkflow("sync.yml", { mode: "update", marketplace });
    started = r.ok;
    if (!started) startError = r.error ?? "başlatılamadı";
  }
  return { status: 200, body: { ok: true, job_id: job?.id ?? null, duplicate: je?.code === "23505", queued: rows.length, updates: updateIds.size, products: sendIds.length, problems, started, startError } };
}
