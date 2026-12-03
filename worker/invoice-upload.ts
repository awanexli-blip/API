// İmzalı e-Arşiv faturalarını Trendyol paketlerine yükler (K, 30.10); Hepsiburada'ya fatura linki gönderir (K 17.11: PDF sunucuda, /api/invoice-file/<token>). node --experimental-strip-types worker/invoice-upload.ts <dry|apply> [adet]
// dry: hiçbir şey yüklemez; her fatura için kontrolleri yapar, PDF'i basar (boyut/biçim), raporu app_state.invoice_upload_report'a yazar.
// apply: YALNIZCA son 24 saatteki deneme raporunda "uygun" çıkanları, kontrolleri yeniden yaparak yükler.
// Kontroller (hepsi tutmalı): fatura imzalı ve Trendyol siparişi; GİB belgesinde ETTN + belge no + sipariş no + alıcı adı + ödenecek tutar;
// tutar = sipariş tutarı + Trendyol indirimi; Trendyol'da sipariş no altında bu paket var, iptal değil, tutarı değişmemiş.
// Depo herkese açık: günlüğe/rapora alıcı adı ve PDF yazılmaz (yalnızca belge no, sipariş no, neden).
import { createClient } from "@supabase/supabase-js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env, sleep } from "./core/util.ts";
import { isHb, mpLabel } from "./core/mp-family.ts";
import { createTrendyol } from "./marketplaces/trendyol.ts";
import { hbClient, hbPackagesByOrder, hbSendInvoiceLink, type HbPackage } from "./marketplaces/hepsiburada.ts";
import { EarsivClient } from "../lib/earsiv.ts";
import { invoiceItemName, mpDiscInInvoice } from "../lib/invoice-build.ts";
import { invoiceDiag, verifyInvoice } from "../lib/invoice-verify.ts";

const mode = process.argv[2] === "apply" ? "apply" : "dry";
const limit = Math.max(1, Math.min(200, Number(process.argv[3] ?? 200) || 200));
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const ty = createTrendyol();
const gib = new EarsivClient(env("GIB_PORTAL_USER"), env("GIB_PORTAL_PASS"), process.env.GIB_PORTAL_ENV === "TEST" ? "TEST" : "PROD");
const CHROME = process.env.CHROME_BIN || "google-chrome";
const BAD_STATUS = /cancel|unsupplied|unpacked/i;
const r2 = (n: number) => Math.round(n * 100) / 100;
const MP_NAME: Record<string, string> = { trendyol: "Trendyol", hepsiburada: "Hepsiburada", hepsiburada2: mpLabel("hepsiburada2") };
// HB fatura linki: PDF dosyası + herkese açık (tahmin edilemez) adres
const FILE_DIR = process.env.INVOICE_FILE_DIR || "/var/lib/trentakip/invoices";
const PUBLIC_BASE = (process.env.INVOICE_PUBLIC_BASE || process.env.PANEL_URL || "https://trentakip.duckdns.org").replace(/\/+$/, "");
const HB_BAD = /undelivered|cancel/i;

type Out = { belge_no: string | null; order_no: string | null; ok: boolean; reason?: string; result?: string; diag?: unknown };
const report: Out[] = [];

const { data: rows, error } = await db.from("order_invoices")
  .select("order_id, ettn, belge_no, amount, vat, status, error, file_token, orders(marketplace, package_id, order_no, total, status, ordered_at, customer_name, buyer_type, address, order_lines(ty_discount, title, qty, unit_price, vat_rate, product_id))")
  .eq("status", "signed").order("belge_no");
if (error) throw new Error(error.message);
let list = (rows ?? []).filter((r: any) => r.orders?.marketplace === "trendyol" || isHb(r.orders?.marketplace));
// Ürün KDV oranları (satırda yoksa)
const vatOf = new Map<string, number>();
{
  const ids = [...new Set(list.flatMap((r: any) => (r.orders?.order_lines ?? []).map((l: any) => l.product_id)).filter(Boolean))] as string[];
  for (let i = 0; i < ids.length; i += 150) {
    const { data } = await db.from("products").select("id, vat_rate").in("id", ids.slice(i, i + 150));
    for (const p of data ?? []) if (p.vat_rate != null) vatOf.set(p.id, Number(p.vat_rate));
  }
}

if (mode === "apply") {
  const { data: st } = await db.from("app_state").select("value").eq("key", "invoice_upload_report").maybeSingle();
  const prev = st?.value ? JSON.parse(st.value) : null;
  if (!prev || prev.mode !== "dry" || Date.now() - Date.parse(prev.at) > 24 * 3600000) throw new Error("Önce deneme çalıştırılmalı (son deneme yok ya da 24 saatten eski)");
  const allow = new Set((prev.rows ?? []).filter((x: Out) => x.ok).map((x: Out) => x.belge_no));
  list = list.filter((r: any) => allow.has(r.belge_no));
}
// Elle tek tek deneme: INVOICE_ONLY=<belge no>[,<belge no>]
const only = (process.env.INVOICE_ONLY ?? "").split(",").map((x) => x.trim()).filter(Boolean);
if (only.length) list = list.filter((r: any) => only.includes(r.belge_no));
list = list.slice(0, limit);
// Hepsiburada'ya ilk gerçek gönderim tek fatura: K, HB panelinde linkin doğru pakette açıldığını görünce kalanlar gider
// (K 28.11: her HB mağazası için ayrı: hepsiburada ve hepsiburada2)
for (const store of ["hepsiburada", "hepsiburada2"]) {
  if (mode !== "apply" || !list.some((r: any) => r.orders.marketplace === store)) continue;
  const { count } = await db.from("order_invoices").select("order_id, orders!inner(marketplace)", { count: "exact", head: true }).eq("status", "uploaded").eq("orders.marketplace", store);
  if (!count) { let seen = false; list = list.filter((r: any) => r.orders.marketplace !== store || (!seen && (seen = true))); }
}
// Hepsiburada paketleri (sipariş no -> paket no): siparişlerin en eskisinden 2 gün önceden bugüne
// Mağaza başına ayrı bağlantı/paket listesi (hepsiburada, hepsiburada2)
const hbcBy = new Map<string, ReturnType<typeof hbClient>>(), hbPkBy = new Map<string, Map<string, HbPackage[]>>(), hbErrBy = new Map<string, string>();
for (const store of ["hepsiburada", "hepsiburada2"]) {
  const hbRows = list.filter((r: any) => r.orders.marketplace === store);
  if (!hbRows.length) continue;
  try {
    const c = hbClient({ id: store });
    hbcBy.set(store, c);
    const from = Math.min(...hbRows.map((r: any) => Date.parse(r.orders.ordered_at) || Date.now())) - 2 * 86400000;
    hbPkBy.set(store, await hbPackagesByOrder(c, from, Date.now()));
  } catch (e: any) { hbErrBy.set(store, String(e?.message ?? e).slice(0, 160)); }
}

const dir = mkdtempSync(join(tmpdir(), "fatura-"));
function toPdf(html: string): Uint8Array {
  const h = join(dir, "f.html"), p = join(dir, "f.pdf");
  writeFileSync(h, /<meta[^>]+charset/i.test(html) ? html : `<meta charset="utf-8">${html}`);
  rmSync(p, { force: true });
  execFileSync(CHROME, ["--headless=new", "--no-sandbox", "--disable-gpu", "--no-pdf-header-footer", `--print-to-pdf=${p}`, `file://${h}`], { stdio: "ignore", timeout: 60000 });
  const b = readFileSync(p);
  if (b.length < 1000 || b.length > 10 * 1024 * 1024 || b.subarray(0, 4).toString() !== "%PDF") throw new Error(`PDF geçersiz (${b.length} bayt)`);
  return new Uint8Array(b);
}

let uploaded = 0, already = 0, failed = 0;
try {
  if (list.length) await gib.login();
  for (const r of list as any[]) {
    const o = r.orders;
    const out: Out = { belge_no: r.belge_no, order_no: o.order_no, ok: false };
    report.push(out);
    try {
      // 1) sistem içi tutarlılık
      if (!r.ettn || !r.belge_no) throw new Error("ETTN / belge no yok");
      // Mükerrer denetimi (invoice-audit.ts) işaretlediyse: siparişin elle kesilmiş imzalı faturası da var, K hangisini iptal edeceğine karar verene kadar yüklenmez
      if (/^MÜKERRER/.test(r.error ?? "")) throw new Error("mükerrer fatura: portalda elle kesilmiş imzalı fatura da var, biri iptal edilmeden yüklenmez");
      if (!o.customer_name) throw new Error("alıcı adı sistemde yok (silinmiş olabilir): elle yükle");
      if (BAD_STATUS.test(o.status ?? "")) throw new Error(`sipariş durumu ${o.status}`);
      // Kurumsal (Trendyol rehberi): fatura müşterinin ödediği tutarla, şirket ünvanıyla kesilir; Trendyol indirimi ayrıca yansıtma faturası
      const corp = o.address?.invoice?.taxNumber ? o.address.invoice : null;
      if (o.buyer_type && o.buyer_type !== "bireysel" && !corp) throw new Error("kurumsal sipariş ama ünvan/VKN bilgisi yok: elle kontrol et");
      const disc = (l: any) => (corp || !mpDiscInInvoice(o.marketplace) ? 0 : Number(l.ty_discount) || 0);
      const tyDisc = (o.order_lines ?? []).reduce((a: number, l: any) => a + disc(l), 0);
      const expected = r2(Number(o.total) + tyDisc);
      if (Math.abs(Number(r.amount) - expected) > 0.01) throw new Error(`fatura tutarı ${Number(r.amount).toFixed(2)} ≠ sipariş ${expected.toFixed(2)}`);
      // KDV: faturadaki tutar, satırın / ürünün kayıtlı oranıyla aynı olmalı (K, 06.11). Oran kayıtlı değilse karşılaştırılamaz: rapora yazılır, engellemez.
      const lines: any[] = o.order_lines ?? [];
      let expectedVat = 0, unknownRate = 0;
      for (const l of lines) {
        const rate = l.vat_rate != null ? Number(l.vat_rate) : vatOf.get(l.product_id) ?? null;
        const gross = Number(l.qty) * Number(l.unit_price) + disc(l);
        if (rate == null) { unknownRate++; expectedVat += (gross * 20) / 120; } else expectedVat += (gross * rate) / (100 + rate);
      }
      if (r.vat != null && !unknownRate && Math.abs(Number(r.vat) - expectedVat) > 0.05) throw new Error(`KDV uyuşmuyor: faturada ${Number(r.vat).toFixed(2)}, ürün oranına göre ${expectedVat.toFixed(2)}`);
      // 2) GİB belgesi
      const html = await gib.invoiceHtml(r.ettn, true);
      const v = verifyInvoice({ html, ettn: r.ettn, belgeNo: r.belge_no, orderNo: o.order_no ?? "", amount: Number(r.amount), customerName: corp?.company ?? o.customer_name, vat: r.vat != null ? Number(r.vat) : null, lineTitles: lines.map((l) => invoiceItemName(String(l.title ?? ""))) }); // faturadaki ad gibi: Trendyol satırının sonundaki kod ve ", one size" eki atılır (03.12: 5 fatura bu yüzden takıldı)
      // Tanı yalnızca rapora (veritabanı; günlüğe yazılmaz), ilk 3 başarısız belge
      if (!v.ok && report.filter((x) => x.diag).length < 3) out.diag = invoiceDiag(html, corp?.company ?? o.customer_name);
      if (!v.ok) throw new Error(`GİB belgesi: ${v.problems.join(", ")}`);
      // 3) Pazaryeri paketi (canlı)
      let pkCount = 1, hbPkgs: HbPackage[] = [], hbHas = false;
      if (isHb(o.marketplace)) {
        const hbPk = hbPkBy.get(o.marketplace);
        if (!hbPk) throw new Error(`Hepsiburada paket listesi alınamadı: ${hbErrBy.get(o.marketplace) || "bilinmiyor"}`);
        hbPkgs = hbPk.get(String(o.order_no)) ?? [];
        if (!hbPkgs.length) throw new Error("Hepsiburada'da bu siparişin paketi yok (henüz paketlenmemiş olabilir)");
        const bad = hbPkgs.find((x) => HB_BAD.test(x.status));
        if (bad) throw new Error(`Hepsiburada paket durumu ${bad.status}`);
        // Tutar yalnızca paketlenmiş listede var (kargodaki/teslim edilen listede yok): varsa karşılaştırılır
        if (hbPkgs.every((x) => x.total != null)) {
          const sum = r2(hbPkgs.reduce((t, x) => t + (x.total ?? 0), 0));
          if (Math.abs(sum - Number(o.total)) > 0.01) throw new Error(`Hepsiburada paket tutarı ${sum.toFixed(2)} ≠ sistem ${Number(o.total).toFixed(2)}`);
        }
        pkCount = hbPkgs.length;
        hbHas = hbPkgs.every((x) => x.hasInvoice);
      } else {
        const pk = await ty.orderPackages!(String(o.order_no));
        await sleep(300);
        const p = pk.find((x) => x.packageId === String(o.package_id));
        if (!p) throw new Error(`Trendyol'da bu sipariş no altında paket ${o.package_id} yok`);
        if (BAD_STATUS.test(p.status)) throw new Error(`Trendyol paket durumu ${p.status}`);
        if (p.total == null || Math.abs(p.total - Number(o.total)) > 0.01) throw new Error(`Trendyol paket tutarı ${p.total ?? "?"} ≠ sistem ${Number(o.total).toFixed(2)}`);
        pkCount = pk.length;
      }
      // 4) PDF
      const pdf = toPdf(html);
      if (mode === "dry") { out.ok = true; out.result = hbHas ? "Hepsiburada'da pakete zaten fatura girilmiş: gönderilmez, yüklendi işaretlenir" : `uygun (${MP_NAME[o.marketplace]}, PDF ${Math.round(pdf.length / 1024)} KB${pkCount > 1 ? `, siparişte ${pkCount} paket` : ""}${unknownRate ? ", KDV oranı kayıtlı değil: %20 kesilmiş, kontrol et" : ""})`; continue; }
      if (isHb(o.marketplace) && hbHas) {
        // HB'de pakete zaten fatura girilmiş (elle yüklenmiş olabilir): ikinci link gönderilmez
        const now = new Date().toISOString();
        out.ok = true; out.result = "Hepsiburada'da bu pakete daha önce fatura girilmiş"; already++;
        await db.from("order_invoices").update({ status: "uploaded", uploaded_at: now, error: "Hepsiburada: pakete daha önce fatura girilmiş (elle yüklenmiş olabilir); Hepsiburada panelinden kontrol et", updated_at: now }).eq("order_id", r.order_id).eq("status", "signed");
        continue;
      }
      if (isHb(o.marketplace)) {
        // PDF sunucuya, token veritabanına; link açılıp PDF döndüğü doğrulanmadan HB'ye gönderilmez
        const token = /^[a-f0-9]{64}$/.test(r.file_token ?? "") ? r.file_token : randomBytes(32).toString("hex");
        mkdirSync(FILE_DIR, { recursive: true, mode: 0o750 });
        writeFileSync(join(FILE_DIR, `${token}.pdf`), pdf, { mode: 0o640 });
        if (token !== r.file_token) {
          const w = await db.from("order_invoices").update({ file_token: token, updated_at: new Date().toISOString() }).eq("order_id", r.order_id);
          if (w.error) throw new Error(`token kaydedilemedi: ${w.error.message}`);
        }
        const link = `${PUBLIC_BASE}/api/invoice-file/${token}`;
        const chk = await fetch(link, { signal: AbortSignal.timeout(30000) }).catch(() => null);
        const head = chk?.ok ? Buffer.from(await chk.arrayBuffer()).subarray(0, 4).toString() : "";
        if (head !== "%PDF") throw new Error(`fatura linki açılmıyor (${chk?.status ?? "bağlantı yok"}): panel güncel mi?`);
        for (const x of hbPkgs) { await hbSendInvoiceLink(hbcBy.get(o.marketplace)!, x.packageNumber, link); await sleep(300); }
        const now = new Date().toISOString();
        out.ok = true; out.result = `Hepsiburada'ya fatura linki gönderildi${hbPkgs.length > 1 ? ` (${hbPkgs.length} paket)` : ""}`; uploaded++;
        await db.from("order_invoices").update({ status: "uploaded", uploaded_at: now, error: null, updated_at: now }).eq("order_id", r.order_id).eq("status", "signed");
        continue;
      }
      const u = await ty.uploadInvoice!(String(o.package_id), pdf, r.belge_no);
      await sleep(300);
      const now = new Date().toISOString();
      if (!u.ok && !u.already) throw new Error(`Trendyol ${u.status}: ${u.message ?? ""}`);
      out.ok = true; out.result = u.ok ? "yüklendi" : "Trendyol'da bu pakete daha önce fatura yüklenmiş (409)";
      if (u.ok) uploaded++; else already++;
      await db.from("order_invoices").update({ status: "uploaded", uploaded_at: now, error: u.ok ? null : "Trendyol: pakete daha önce fatura yüklenmiş (409); Trendyol panelinden kontrol et", updated_at: now })
        .eq("order_id", r.order_id).eq("status", "signed");
    } catch (e: any) {
      failed++; out.reason = String(e?.message ?? e).slice(0, 200);
      if (mode === "apply") await db.from("order_invoices").update({ error: `${MP_NAME[o.marketplace] ?? "Pazaryeri"} yükleme: ${out.reason}`, updated_at: new Date().toISOString() }).eq("order_id", r.order_id);
    }
  }
} finally {
  await gib.logout().catch(() => null);
  rmSync(dir, { recursive: true, force: true });
}

const summary = { mode, at: new Date().toISOString(), total: report.length, ok: report.filter((x) => x.ok).length, uploaded, already, failed,
  run: process.env.GITHUB_RUN_ID ? `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null, rows: report };
const w = await db.from("app_state").upsert({ key: "invoice_upload_report", value: JSON.stringify(summary), updated_at: summary.at });
if (w.error) console.error(`Rapor yazılamadı: ${w.error.message}`);
console.log(JSON.stringify({ ...summary, rows: undefined }));
// Depo herkese açık: belge ve sipariş no günlüğe yazılmaz (K, 06.11); ayrıntı panelde (veritabanı raporu)
const reasons = new Map<string, number>();
for (const x of report) if (!x.ok) { const k = String(x.reason ?? "").replace(/\d[\d.,]*/g, "#"); reasons.set(k, (reasons.get(k) ?? 0) + 1); }
for (const [k, n] of reasons) console.log(`${n} fatura: ${k}`);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Fatura yükleme (${mode === "dry" ? "deneme" : "gerçek"})\n\nToplam ${summary.total} · uygun ${summary.ok} · yüklendi ${uploaded} · zaten vardı ${already} · atlandı/hata ${failed}\n\n${[...reasons].map(([k, n]) => `- ${n} fatura: ${k}`).join("\n")}\n`);
}
