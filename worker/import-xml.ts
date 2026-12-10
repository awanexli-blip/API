// Tedarikçi XML'leri -> merkezi ürün veritabanı (products). GitHub Actions: .github/workflows/import.yml
// node --experimental-strip-types worker/import-xml.ts <tedarikçi kodu | all | nightly> [--dry]
// - Tedarikçi ayarları ve alan eşlemesi "suppliers" tablosunda (panel: Ürünler -> Tedarikçiler)
// - Kaynak "xml:<kod>"; aynı model kodlu ürünler tek ürünün varyantları olur
// - İçerik aynıysa (source_hash) yalnızca stok güncellenir; fiyat/içerik değişikliği denetim kaydına yazılır
// - XML'den kalkan ürünler silinmez: stokları 0 yapılır (silme açık bir işlemdir)
// - Bir tedarikçinin birden çok linki olabilir (suppliers.feeds): hepsi birlikte indirilir ve tek liste gibi işlenir; biri inmezse
//   içe aktarma durur (yoksa o linkin ürünleri "XML'den kalktı" sanılıp stokları sıfırlanırdı)
import { createClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import { env, chunk, arg, SUPPLIER_ARG } from "./core/util.ts";
import { safeFetch } from "./core/safe-fetch.ts";
import { notifyOnce } from "./core/notify.ts";
import { esc } from "./core/telegram.ts";
import { feedSupplier, feedFilter, findItems, flattenGoogleFeed, flattenVarDeger, itemsToGroups, supplierPayload, type Feed, type Supplier } from "../lib/supplier-xml.ts";
import { fetchApiItems, loadSupplierSecrets } from "../lib/supplier-api.ts";
import { applyBarcodeOwners, loadBarcodeOwners } from "./core/barcode-owner.ts";
import { autoArchive } from "./core/auto-archive.ts";
// REST API XML yanıtı için worker'ın kendi ayrıştırıcısı (lib/ dosyası paket çözemez: Actions yalnızca worker/node_modules kurar)
const apiXml = new XMLParser({ ignoreAttributes: true, trimValues: true, parseTagValue: false });

const stable = (v: any): string => Array.isArray(v) ? `[${v.map(stable).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}` : JSON.stringify(v);
const hashOf = (p: any) => createHash("sha1").update(stable({ ...p, variants: p.variants.map(({ stock, ...v }: any) => v) })).digest("hex");

// Ayrıştırılmış XML -> içe aktarma kalemleri ve satır hataları (saf fonksiyon, test edilir)
// seen/seenSku: aynı tedarikçinin linkleri arasında paylaşılır (barkod ve SKU tekrarı linkler arasında da yakalanır)
export function buildItems(parsed: any, sup: Supplier, seen = new Set<string>(), seenSku = new Set<string>()) {
  const { items: raw, path } = findItems(parsed, sup.item_path);
  const groups = itemsToGroups(raw, sup.mapping);
  const items: { row: number; payload: any; hash: string }[] = [];
  const errors: { row: number; sku: string; error: string }[] = [];
  for (const g of groups) {
    const { payload, error } = supplierPayload(g, sup, seen);
    const row = g.rows[0].row;
    if (error) { errors.push({ row, sku: g.model, error }); continue; }
    if (seenSku.has(payload.sku.toLowerCase())) { errors.push({ row, sku: payload.sku, error: "SKU sadeleştirince başka ürünle aynı oldu" }); continue; }
    seenSku.add(payload.sku.toLowerCase());
    items.push({ row, payload, hash: hashOf(payload) });
  }
  return { items, errors, total: raw.length, path };
}

// Büyük XML parça parça (K 20.11: Bezos 239 MB / 112 bin ürün; tüm belge ağacı + metin kopyaları 2,2 GB bellek -> takas doldu, OOM).
// Kaynak Buffer ise metne tek seferde çevrilmez: 4 MB'lık dilimler akışla çözülür, ürün öğeleri (item_path'in son adı, ör. urunler.urun -> <urun>)
// tamamlandıkça PARTS'lık gruplar ayrı ayrı ayrıştırılır; ağaç bir anda yalnızca bir parça kadar olur. known (sku -> içerik özeti) verilirse
// özeti değişmemiş ürünün yalnızca SKU + varyant stokları tutulur (içerik aynıysa veritabanına zaten yalnızca stok gider).
// Yalnızca her ürün öğesi kendi içinde bütünse (varyantlar iç içe) güvenlidir: aynı model iki öğede geçerse null döner.
export const CHUNK_MIN_BYTES = 40 * 1048576;
export function buildItemsChunked(src: string | Uint8Array, sup: Supplier, seen = new Set<string>(), seenSku = new Set<string>(), parts = 3000,
  known?: Map<string, string | null>, prep: (s: string) => string = (s) => s) {
  const path = String(sup.item_path ?? "").split(".").map((x) => x.trim()).filter(Boolean);
  if (path.length < 2 || path.some((x) => !/^[A-Za-z_][\w.-]*$/.test(x))) return null;
  const tag = path[path.length - 1], parents = path.slice(0, -1);
  const open = new RegExp(`<${tag}[\\s>/]`, "g"), close = `</${tag}>`;
  const wrap = (body: string) => parents.map((p) => `<${p}>`).join("") + body + [...parents].reverse().map((p) => `</${p}>`).join("");
  const items: { row: number; payload: any; hash: string }[] = [];
  const errors: { row: number; sku: string; error: string }[] = [];
  const models = new Set<string>();
  let total = 0, buf: string[] = [], bad = false;
  const flush = () => {
    if (!buf.length || bad) return;
    const parsed = parseXml(wrap(prep(buf.join(""))));
    buf = [];
    // Model (gruplama anahtarı) parçalar arası tekrar ediyorsa tüm belge gerekir (varyantlar birleşmeli)
    for (const g of itemsToGroups(findItems(parsed, sup.item_path).items, sup.mapping)) { const m = String(g.model).toLowerCase(); if (models.has(m)) { bad = true; return; } models.add(m); }
    const r = buildItems(parsed, sup, seen, seenSku);
    for (const it of r.items) {
      const slim = known && known.get(it.payload.sku) === it.hash;
      items.push(slim ? { row: it.row + total, hash: it.hash, payload: { sku: it.payload.sku, variants: (it.payload.variants ?? []).map((v: any) => ({ sku: v.sku, stock: v.stock })) } } : { ...it, row: it.row + total });
    }
    for (const e of r.errors) errors.push({ ...e, row: e.row + total });
    total += r.total;
  };
  // pending içinden tamamlanmış öğeleri al; yarım kalan öğe bir sonraki dilime kalır
  let pending = "";
  const take = (final: boolean) => {
    let pos = 0;
    for (;;) {
      open.lastIndex = pos;
      const m = open.exec(pending);
      if (!m) { pos = final ? pending.length : Math.max(pos, pending.length - tag.length - 2); break; }
      const selfClose = pending.startsWith("/>", m.index + tag.length + 1);
      const end = selfClose ? m.index + tag.length + 3 : pending.indexOf(close, m.index);
      if (end < 0) { pos = m.index; break; }
      const stop = selfClose ? end : end + close.length;
      buf.push(pending.slice(m.index, stop)); pos = stop;
      if (buf.length >= parts) { flush(); if (bad) return; }
    }
    pending = pending.slice(pos);
  };
  if (typeof src === "string") { pending = src; take(true); }
  else {
    const dec = new TextDecoder("utf-8");
    const STEP = 4 * 1048576;
    for (let i = 0; i < src.length && !bad; i += STEP) { pending += dec.decode(src.subarray(i, Math.min(src.length, i + STEP)), { stream: i + STEP < src.length }); take(false); }
    if (!bad) take(true);
  }
  flush();
  if (bad) return null;
  return total ? { items, errors, total, path: path.join(".") } : null;
}

// Tedarikçinin veritabanındaki ürün içerik özetleri (büyük XML'de değişmeyen ürünü hafif tutmak için)
async function loadHashes(db: any, source: string) {
  const out = new Map<string, string | null>();
  for (let last = ""; ; ) {
    const { data, error } = await db.from("products").select("sku, source_hash").eq("source", source).gt("sku", last).order("sku").limit(1000);
    if (error) throw new Error(`Mevcut ürün özetleri okunamadı: ${error.message}`);
    for (const p of data ?? []) out.set(p.sku, p.source_hash ?? null);
    if (!data || data.length < 1000) break;
    last = data[data.length - 1].sku;
  }
  return out;
}

// XML'den kalkan ürünlerin stoğu sıfırlanır mı? Kalkan ürün XML'in %30'unu aşarsa bozuk/eksik indirme olabilir, sıfırlanmaz.
// Ama XML en az 12 saattir aynı boyuttaysa (±%3, en az 3 içe aktarma) küçülme gerçektir: sıfırlanır (K, 12.11: Toptancım 35 bin -> 10,6 bin
// ürüne indi, 26.542 ürün tedarikçide yokken satışta kaldı). ZERO_MISSING_FORCE=1: elle, tek seferlik.
export function zeroAllowed(gone: number, inXml: number, total: number, prev: { total: number; at: string }[], now = Date.now(), force = false) {
  if (force) return { ok: true, why: "elle zorlandı" };
  if (gone <= Math.max(50, inXml * 0.3)) return { ok: true, why: "normal" };
  const recent = prev.filter((p) => Number(p.total) > 0 && now - Date.parse(p.at) <= 36 * 3600_000);
  const same = recent.filter((p) => Math.abs(Number(p.total) - total) <= total * 0.03);
  const span = same.length ? now - Math.min(...same.map((p) => Date.parse(p.at))) : 0;
  // Son 12 saatteki her içe aktarma aynı boyutta olmalı (arada büyük XML gelmişse küçülme geçici olabilir)
  const last12 = recent.filter((p) => now - Date.parse(p.at) <= 12 * 3600_000);
  if (total > 0 && same.length >= 3 && span >= 12 * 3600_000 && last12.every((p) => Math.abs(Number(p.total) - total) <= total * 0.03))
    return { ok: true, why: `XML ${Math.round(span / 3600_000)} saattir aynı boyutta` };
  return { ok: false, why: "XML bir anda küçüldü" };
}

export function parseXml(text: string) {
  return new XMLParser({ ignoreAttributes: true, trimValues: true, parseTagValue: false }).parse(text);
}

async function importSupplier(db: any, sup: any, dry: boolean, actor: string) {
  const source = `xml:${sup.code}`;
  // İş kaydı en başta: XML inmezse de panelde "hata" ve nedeni görünür
  const job = dry ? { id: 0 } : (await db.from("import_jobs").insert({ kind: "xml", source, supplier: sup.code, mode: "upsert", created_by: actor }).select("id").single()).data;
  if (!job) throw new Error(`${sup.name}: iş kaydı oluşturulamadı`);
  if (!dry) await db.from("suppliers").update({ last_run_at: new Date().toISOString(), last_status: "running" }).eq("code", sup.code);
  const count: Record<string, number> = {};
  const rows: any[] = [];
  let errors: { row: number; sku: string; error: string }[] = [];
  const finish = async (patch: any) => {
    for (const part of chunk(rows, 1000)) await db.from("import_rows").upsert(part);
    await db.from("import_jobs").update({ finished_at: new Date().toISOString(), created: count.created ?? 0, updated: count.updated ?? 0, stock_only: count.stock ?? 0, unchanged: count.unchanged ?? 0, skipped: count.skipped ?? 0, ...patch }).eq("id", job.id);
    await db.from("suppliers").update({ last_run_at: new Date().toISOString(), last_status: patch.status }).eq("code", sup.code);
  };
  try {
    const mainUrl = sup.xml_url || (sup.url_from_env && /^[A-Z0-9_]+$/.test(sup.url_from_env) ? process.env[sup.url_from_env] : "");
    const extra = ((Array.isArray(sup.feeds) ? sup.feeds : []) as Feed[]).map((f) => ({ ...f, url: String(f.url ?? "") }));
    // Yalnızca REST API'li tedarikçide ana XML adresi olmayabilir (ürünler ek linkten / API'den)
    if (!mainUrl && !extra.length) throw new Error(`XML adresi yok${sup.url_from_env ? ` (GitHub Secret ${sup.url_from_env} boş)` : ""}`);
    const feeds: (Feed & { url: string })[] = [...(mainUrl ? [{ id: "ana", label: "Ana link", url: mainUrl }] : []), ...extra];
    const items: { row: number; payload: any; hash: string }[] = [];
    const seen = new Set<string>(), seenSku = new Set<string>();
    const perFeed: string[] = [];
    let total = 0;
    const feedHash = createHash("sha1");
    let hashes: Map<string, string | null> | undefined; // büyük XML için ürün özetleri (bir kez)
    for (const [fi, feed] of feeds.entries()) {
      const name = feed.label || `Link ${fi + 1}`;
      if (!feed.url) throw new Error(`${name}: ${feed.type === "api" ? "API" : "XML"} adresi yok`);
      let built: ReturnType<typeof buildItems>;
      let apiRaw = 0; // süzgeçten önceki API kaydı (hepsi önceki linkte varsa liste boş kalır: hata değil)
      if (feed.type === "api") {
        // REST API: tüm sayfalar okunur (eksik okumada hata: stoklar sıfırlanmaz), ürünler XML ile aynı eşleme hattından geçer
        const api = await fetchApiItems(feed.url, feed.api ?? {}, { label: name, parseXml: (t) => apiXml.parse(t) });
        const body = JSON.stringify(api.items);
        feedHash.update(body);
        const f = feedFilter(api.items, feed, seen);
        built = buildItems({ items: f.items }, { ...feedSupplier(sup, feed), item_path: "items" }, seen, seenSku);
        apiRaw = api.items.length;
        console.log(`${sup.name} / ${name}: API ${api.pages} sayfa (${api.path || "kök"}), ${api.items.length} kayıt, ${f.skipped} atlandı (önceki linkte var / varyant ailesi / hizmet)`);
      } else {
        // İç ağ adresi, sonsuz yönlendirme ve 300 MB üstü gövde reddedilir (denetim S2.1)
        const res = await safeFetch(feed.url, { maxBytes: 300 * 1048576, timeoutMs: 5 * 60_000 });
        if (!res.ok) throw new Error(`${name}: XML indirilemedi (HTTP ${res.status})`);
        feedHash.update(res.body);
        const fs = feedSupplier(sup, feed);
        if (res.body.length >= CHUNK_MIN_BYTES) {
          // Büyük XML: metne tek seferde çevrilmez, akışla parça parça (bellek); değişmeyen ürün hafif tutulur
          hashes ??= await loadHashes(db, source);
          const ch = buildItemsChunked(res.body, fs, seen, seenSku, 3000, hashes, flattenVarDeger);
          if (!ch) throw new Error(`${name}: büyük XML (${Math.round(res.body.length / 1048576)} MB) parça parça okunamadı (ürün yolu yok ya da aynı model birden çok öğede); tüm belge belleğe sığmaz`);
          console.log(`${sup.name} / ${name}: büyük XML (${Math.round(res.body.length / 1048576)} MB) parça parça ayrıştırıldı`);
          built = ch;
        } else built = buildItems(parseXml(flattenVarDeger(flattenGoogleFeed(res.text()))), fs, seen, seenSku);
      }
      if (!built.total && !apiRaw) throw new Error(`${name}: ${feed.type === "api" ? "API yanıtında" : "XML'de"} ürün listesi bulunamadı (alan eşlemesini / ürün listesi yolunu kontrol et)`);
      // Satır numaraları link başına ayrı aralıkta (hata listesinde hangi linkten geldiği anlaşılsın)
      const off = fi * 1_000_000;
      items.push(...built.items.map((i) => ({ ...i, row: i.row + off })));
      errors.push(...built.errors.map((e) => ({ ...e, row: e.row + off })));
      total += built.total;
      perFeed.push(`${name}: ${built.total}`);
      console.log(`${sup.name} / ${name}: ${built.total} ürün (${built.path}), ${built.items.length} geçerli, ${built.errors.length} hatalı`);
    }
    if (dry) { console.log(JSON.stringify({ sample: items.slice(0, 2), errors: errors.slice(0, 20) }, null, 1)); return; }
    // XML'ler bir önceki başarılı içe aktarmayla birebir aynıysa (ve 6 saatten yeni) hiçbir şey yazılmaz: tedarikçi bir şey değiştirmemiş
    const fh = feedHash.digest("hex");
    if (!process.env.FORCE_IMPORT && sup.last_feed_hash === fh && sup.last_feed_at && Date.now() - new Date(sup.last_feed_at).getTime() < 6 * 3600 * 1000) {
      await finish({ status: "ok", total, unchanged: items.length, message: `${perFeed.length > 1 ? perFeed.join(", ") + " · " : ""}XML değişmemiş, işlem yapılmadı` });
      console.log(`${sup.code}: XML değişmemiş, atlandı`);
      return;
    }
    rows.push(...errors.map((e) => ({ job_id: job.id, row_no: e.row, sku: e.sku, status: "error", errors: { _: e.error } })));
    await db.from("import_jobs").update({ total }).eq("id", job.id);
    // 50'lik parçalar; sorgu süre sınırına takılırsa parça bölünerek yeniden denenir (yeni tedarikçide ilk kayıt ağır: varyant + görsel)
    const saveBatch = async (part: any[]): Promise<any[]> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const { data, error } = await db.rpc("product_import_batch", { items: part, actor, opts: { mode: "upsert", keep_missing_variants: false, source } });
        if (!error) return data as any[];
        if (!/statement timeout|timeout/i.test(error.message)) throw new Error(`Toplu kayıt hatası: ${error.message}`);
        if (part.length > 5) { const h = Math.ceil(part.length / 2); return [...(await saveBatch(part.slice(0, h))), ...(await saveBatch(part.slice(h)))]; }
        await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
      }
      throw new Error("Toplu kayıt hatası: veritabanı zaman aşımı (tekrar denendi)");
    };
    // Yalnızca değişen ürünler gönderilir (önceden her turda 26 bin ürünün tamamı ~80 MB gidiyordu): veritabanındaki özet (içerik özeti + varyant stokları)
    // ile aynı olan atlanır; yalnızca stoğu değişen ürün için tek satırlık stok bilgisi gider (product_import aynı özette yalnızca stok yazar).
    const known = new Map<string, { hash: string | null; stocks: Map<string, number> }>();
    for (let last = ""; ; ) {
      const { data, error } = await db.from("products").select("sku, source_hash, product_variants(sku, stock)").eq("source", source).gt("sku", last).order("sku").limit(1000);
      if (error) throw new Error(`Mevcut ürünler okunamadı: ${error.message}`);
      for (const p of data ?? []) known.set(p.sku, { hash: p.source_hash, stocks: new Map((p.product_variants ?? []).map((v: any) => [v.sku, Number(v.stock)])) });
      if (!data || data.length < 1000) break;
      last = data[data.length - 1].sku;
    }
    const toSave: typeof items = [];
    for (const it of items) {
      const k = known.get(it.payload.sku);
      if (!k || k.hash !== it.hash) { toSave.push(it); continue; }
      const vs: any[] = it.payload.variants ?? [];
      if (vs.length === k.stocks.size && vs.every((v) => k.stocks.get(v.sku) === Number(v.stock ?? 0))) { count.unchanged = (count.unchanged ?? 0) + 1; continue; }
      toSave.push({ row: it.row, hash: it.hash, payload: { sku: it.payload.sku, variants: vs.map((v) => ({ sku: v.sku, stock: v.stock })) } });
    }
    // Barkodu başka üründe kayıtlı yeni ürün her turda "duplicate key" ile düşüyordu (K 28.11 yük azaltma, core/barcode-owner.ts)
    const bo = applyBarcodeOwners(toSave, await loadBarcodeOwners(db, toSave), new Set(known.keys()));
    for (const s of bo.skipped) { count.skipped = (count.skipped ?? 0) + 1; rows.push({ job_id: job.id, row_no: s.row, sku: s.sku, status: "skipped", errors: { _: s.error } }); }
    if (bo.skipped.length || bo.dropped) console.log(`${sup.code}: barkodu başka üründe kayıtlı ${bo.skipped.length} yeni ürün atlandı, ${bo.dropped} varyantta çakışan barkod yükten çıkarıldı`);
    toSave.length = 0; toSave.push(...bo.keep);
    console.log(`${sup.code}: ${items.length} ürün, ${toSave.length} değişmiş (${count.unchanged ?? 0} aynı, gönderilmedi)`);
    for (const [n, part] of chunk(toSave, 50).entries()) {
      const data = await saveBatch(part);
      for (const r of data) {
        count[r.action] = (count[r.action] ?? 0) + 1;
        if (r.action === "error" || r.action === "skipped") rows.push({ job_id: job.id, row_no: r.row, sku: r.sku, status: r.action, errors: { _: r.error } });
      }
      if (n % 80 === 0) console.log(`${sup.code}: ${Math.min((n + 1) * 50, toSave.length)} / ${toSave.length}`, count);
    }
    // XML'den kalkan ürünler: stok 0 (rezerve stok korunur)
    const inXml = new Set(items.map((i) => i.payload.sku));
    const gone: string[] = [];
    for (let from = 0; ; from += 1000) {
      // .order zorunlu: sırasız sayfalama satır atlıyordu (12.11: Toptancım'da kalkan 7.605 ürün görülmedi, stoğu sıfırlanmadı)
      const { data, error } = await db.from("products").select("id, sku").eq("source", source).neq("status", "archived").order("id").range(from, from + 999);
      if (error) throw new Error(error.message);
      for (const p of data ?? []) if (!inXml.has(p.sku)) gone.push(p.id);
      if (!data || data.length < 1000) break;
    }
    let zeroed = 0;
    // Güvenlik: XML bir anda çok küçüldüyse (bozuk/eksik indirme) stok sıfırlama yapılmaz; uzun süre aynı boyutta kaldıysa küçülme gerçektir
    const { data: prevJobs } = await db.from("import_jobs").select("total, started_at").eq("source", source).neq("id", job.id).gt("total", 0).order("started_at", { ascending: false }).limit(200);
    const zr = zeroAllowed(gone.length, inXml.size, total, (prevJobs ?? []).map((j: any) => ({ total: Number(j.total), at: j.started_at })), Date.now(), process.env.ZERO_MISSING_FORCE === "1");
    const safe = zr.ok;
    if (safe) for (const ids of chunk(gone, 200)) {
      const { data, error } = await db.from("product_variants").update({ stock: 0 }).in("product_id", ids).gt("stock", 0).eq("reserved", 0).select("id");
      if (error) throw new Error(error.message);
      zeroed += data?.length ?? 0;
    }
    // Kalkan + 14 gündür değişmeyen ürünler arşive, geri gelenler yeniden açılır (migration 105). Yalnızca XML güvenliyse arşivlenir.
    const aa = await autoArchive(db, source, safe ? gone : [], [...inXml]);
    const failed = (count.error ?? 0) + errors.length;
    await finish({
      status: failed ? "partial" : "ok", failed,
      message: (feeds.length > 1 ? `${perFeed.join(", ")} · ` : "") + (aa.archived || aa.restored || aa.error ? `arşiv: ${aa.archived} kalkan ürün arşivlendi, ${aa.restored} geri gelen açıldı${aa.error ? ` (HATA: ${aa.error})` : ""} · ` : "") + (safe ? `XML'den kalkan ${gone.length} ürün (${zeroed} varyantın stoğu 0 yapıldı${zr.why !== "normal" ? `; ${zr.why}` : ""})` : `XML'den kalkan ${gone.length} ürün çok fazla, güvenlik için stokları sıfırlanmadı (XML eksik inmiş olabilir)`),
    });
    console.log(`${sup.code} bitti`, count, { xmlErrors: errors.length, gone: gone.length, zeroed, archived: aa.archived, restored: aa.restored });
    await db.from("suppliers").update({ last_feed_hash: fh, last_feed_at: new Date().toISOString() }).eq("code", sup.code);
    // Satış hızı için tedarikçi stok düşüşü (ürün seçimi / fırsat puanı, migration 051)
    const snap = await db.rpc("snap_supplier_stock", { p_source: source });
    if (snap.error) console.error("stok kaydı:", snap.error.message);
    // Saklama süreleri (veritabanı ücretsiz plan sınırında kalsın): stok geçmişi 21 gün, değişiklik geçmişi 30 gün
    const day = (n: number) => new Date(Date.now() - n * 86400000).toISOString();
    const rs = await db.from("supplier_stock_snap").delete().lt("day", day(21).slice(0, 10));
    if (rs.error) console.error("stok geçmişi saklama:", rs.error.message);
    const ra = await db.from("audit_log").delete().lt("at", day(30));
    if (ra.error) console.error("değişiklik geçmişi saklama:", ra.error.message);
    // Yeni ürünler girdiyse pazaryeri ilanlarını bunlara bağla (iş kuyruğu, aynı içe aktarma için bir kez)
    if (count.created) await db.from("jobs").insert({ type: "link_listings", marketplace: "trendyol", idempotency_key: `link-after-import-${job.id}`, created_by: actor });
  } catch (e: any) {
    if (dry) throw e;
    await finish({ status: "error", failed: (count.error ?? 0) + errors.length, message: String(e.message).slice(0, 500) });
    // Telegram: içe aktarma durdu (tedarikçi linki inmedi vb.); stoklar güncellenmiyor demektir. Aynı tedarikçi için 3 saatte bir.
    // K 10.12: tek seferlik zaman aşımı (sonraki tur düzeliyor) bildirilmez; yalnızca bir önceki tur da hata verdiyse (üst üste 2)
    const now = new Date();
    const { data: prevRun } = await db.from("import_jobs").select("status").eq("source", source).neq("id", job.id).order("started_at", { ascending: false }).limit(1);
    if (prevRun?.[0]?.status === "error") await notifyOnce(db, `import:${sup.code}:${now.toISOString().slice(0, 10)}T${Math.floor(now.getUTCHours() / 3)}`, `📦 <b>${esc(sup.name ?? sup.code)} içe aktarma durdu</b>
${esc(String(e.message).slice(0, 300))}
Stoklar güncellenmiyor; sorun sürerse Claude'a bildir.`).catch(() => false);
    throw e;
  }
}

async function main() {
  const which = arg(process.argv[2], "all", SUPPLIER_ARG, "tedarikçi");
  const dry = process.argv.includes("--dry");
  const actor = process.env.ACTOR || "xml-import";
  loadSupplierSecrets(process.env.SUPPLIER_SECRETS); // REST API anahtarları (auth.*_env)
  const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
  let q = db.from("suppliers").select("*").eq("active", true);
  if (which === "nightly" || which === "vps") q = q.eq("nightly", true);
  else if (which !== "all") q = q.eq("code", which);
  const { data: sups, error } = await q;
  if (error) throw new Error(error.message);
  if (!sups?.length) { console.log(`İçe aktarılacak tedarikçi yok (${which})`); return; }
  // IP izinli tedarikçi API'leri (feeds[].api.runner = "vps") yalnızca sunucudan okunur: GitHub'da atlanır (hata sayılmaz, stok sıfırlanmaz);
  // sunucu "vps" argümanıyla yalnızca bunları çalıştırır (diğerleri GitHub'da kalır, iki kez okunmaz)
  const onVps = process.env.RUNNER === "vps";
  const needsVps = (s: any) => s.runner === "vps" || (Array.isArray(s.feeds) ? s.feeds : []).some((f: any) => f?.type === "api" && f.api?.runner === "vps");
  const mapped = (m: any) => { const v = Object.values(m && typeof m === "object" ? m : {}); return (v.includes("model") || v.includes("variant_sku")) && v.includes("title"); };
  const list = (sups as any[]).filter((s) => {
    if (!mapped(s.mapping)) { console.log(`${s.name}: eşleme yapılmamış (taslak), atlandı`); return false; }
    // Tedarikçinin istediği en kısa okuma aralığı (ör. Hepsibayi: saatte en çok 1; migration 075 suppliers.min_interval_min). Elle/zorlamalı çalışmada uygulanmaz.
    const minI = Number(s.min_interval_min ?? 0);
    if (minI > 0 && !process.env.FORCE_IMPORT && s.last_run_at && Date.now() - Date.parse(s.last_run_at) < minI * 60_000) { console.log(`${s.name}: ${minI} dk dolmadı, atlandı`); return false; }
    if (which === "vps") return needsVps(s);
    if (needsVps(s) && !onVps) { console.log(`${s.name}: yalnızca sunucudan okunur (IP izni), burada atlandı`); return false; }
    return true;
  });
  if (!list.length) { console.log(`İçe aktarılacak tedarikçi yok (${which})`); return; }
  let failed = 0;
  for (const sup of list) {
    try { await importSupplier(db, sup, dry, actor); }
    catch (e: any) { failed++; console.error(e.message); }
  }
  if (failed) process.exitCode = 1;
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("worker/import-xml.ts")) await main();
