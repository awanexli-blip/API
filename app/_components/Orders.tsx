"use client";

import { useCallback, useEffect, useState } from "react";
import Icon from "./Icon";
import { tl, when, type Api, type Notify, type Row } from "./shared";
import { confirmDialog } from "./confirm-dialog";

const ST: Record<string, [string, string]> = {
  new: ["Yeni", "info"], ready: ["Hazırlanıyor", "info"], sent_to_supplier: ["Tedarikçiye iletildi", "info"], shipped: ["Kargoda", "ok"],
  delivered: ["Teslim edildi", "ok"], cancelled: ["İptal", ""], returned: ["İade", "partial"], problem: ["Sorunlu", "error"],
};
const MP: Record<string, string> = { trendyol: "Trendyol", hepsiburada: "Hepsiburada ÖzSaray", hepsiburada2: "Hepsiburada Mardoni", amazon: "Amazon" };
const PUSH: Record<string, string> = { pending: "Sırada", sending: "Gönderiliyor", done: "Bildirildi", failed: "Gönderilemedi" };
const PROVIDERS: [string, string][] = [["YKMP", "Yurtiçi"], ["ARASMP", "Aras"], ["MNGMP", "MNG / DHL eCommerce"], ["SURATMP", "Sürat"], ["PTTMP", "PTT"], ["HOROZMP", "Horoz"], ["TEXMP", "Trendyol Express"], ["KOLAYGELSINMP", "Kolay Gelsin"], ["CEVAMP", "Ceva"], ["SENDEOMP", "Sendeo"], ["UPSMP", "UPS"]];
// Sipariş kâr dökümü (orders.fin, KDV dahil TL)
function FinBox({ o }: { o: Row }) {
  const f = o.fin;
  if (!f) return <p className="muted" style={{ fontSize: 13 }}>{o.status === "cancelled" ? "İptal: kâr hesabına girmez." : "Kâr kalemleri bir sonraki senkronda hesaplanır."}</p>;
  const act = o.act_commission != null && o.status !== "returned";
  const comm = act ? Number(o.act_commission) : Number(f.commission ?? 0);
  const net = f.net == null ? null : Number(f.net) + (act ? (Number(f.commission) - Number(o.act_commission)) / 1.2 : 0);
  const vat = f.vat_due == null ? null : Number(f.vat_due) - (act ? (Number(o.act_commission) - Number(f.commission)) * 0.2 / 1.2 : 0);
  const rows: [string, number | null][] = o.status === "returned"
    ? [["İade masrafı (gidiş-dönüş kargo, paketleme)", -Number(f.return_loss ?? 0)]]
    : [["Satış geliri", Number(f.revenue ?? 0)], [`− Komisyon${act ? " (gerçek)" : f.commission_rate != null ? ` (%${(Number(f.commission_rate) * 100).toFixed(1)}, tahmini)` : ""}`, -comm], ["− Kargo", -Number(f.shipping ?? 0)], ["− Sabit gider", -Number(f.service ?? 0)], ["− Ürün maliyeti", f.cost == null ? null : -Number(f.cost)], ["− Ödenecek KDV", vat == null ? null : -vat]];
  return (
    <div style={{ fontSize: 13, marginTop: 8 }}>
      {rows.map(([l, v]) => <div key={l} className="row" style={{ justifyContent: "space-between" }}><span>{l}</span><span>{v == null ? "bilinmiyor" : tl(v)}</span></div>)}
      <div className="row" style={{ justifyContent: "space-between", fontWeight: 700, borderTop: "1px solid var(--line)", marginTop: 4, paddingTop: 4 }}><span>Net kâr</span><span style={{ color: net != null && net < 0 ? "var(--bad)" : "var(--ok)" }}>{net == null ? "hesaplanamadı" : tl(net)}</span></div>
      {f.stopaj ? <div className="muted">Stopaj %1: {tl(Number(f.stopaj))} (pazaryeri keser, gelir vergisinden düşülür)</div> : null}
    </div>
  );
}
const EV: Record<string, string> = { created: "Sipariş geldi", status: "Durum değişti", tracking: "Takip numarası geldi", note: "Not", supplier: "Tedarikçiye verildi" };

// Tedarikçiye elle sipariş (Toptancım paneli): alıcı + adres + ürün kodları kopyalanır, "Verdim" ile işaretlenir, takip no girilir.
// Pazaryerine hiçbir şey yazılmaz. Alıcı bilgisi biten siparişte 30 gün sonra silinir.
function SupplierBox({ api, notify, det, reload }: { api: Api; notify: Notify; det: Row; reload: () => Promise<void> }) {
  const o = det.order;
  const [track, setTrack] = useState(o.supplier_tracking ?? "");
  const [cargo, setCargo] = useState(o.supplier_cargo ?? "");
  const [provider, setProvider] = useState(o.tracking_push_provider ?? "");
  const [note, setNote] = useState(o.supplier_note ?? "");
  const [busy, setBusy] = useState(false);
  const a = o.address ?? {};
  const text = [
    `Alıcı: ${o.customer_name ?? "-"}`,
    `Adres: ${[a.fullAddress, a.neighborhood, a.district, a.city, a.postalCode].filter(Boolean).join(", ") || "-"}`,
    ...det.lines.map((l: Row) => `Ürün: ${l.qty} adet · ${l.title}${l.supplier_sku ? ` · Tedarikçi kodu: ${l.supplier_sku}` : ""}`),
    `Sipariş no: ${o.order_no ?? ""}`,
    ...(o.tracking_no ? [`Kargo kodu (${MP[o.marketplace] ?? o.marketplace}): ${o.cargo_provider ? o.cargo_provider + " " : ""}${o.tracking_no}`] : []),
  ].join("\n");
  async function put(body: Row, ok: string) {
    setBusy(true);
    try { await api("/api/orders", { method: "PUT", body: JSON.stringify({ id: o.id, ...body }) }); notify("good", ok); await reload(); } catch (e: any) { notify("err", e.message); } finally { setBusy(false); }
  }
  const closed = ["cancelled", "returned", "delivered"].includes(o.status);
  return (
    <div style={{ borderTop: "1px solid var(--line)", marginTop: 12, paddingTop: 10 }}>
      <h4 style={{ margin: "0 0 6px" }}>Tedarikçiye ilet</h4>
      {o.pii_purged_at ? <p className="muted" style={{ fontSize: 13 }}>Alıcı bilgisi saklama süresi dolduğu için silindi.</p> : (
        <>
          <pre style={{ whiteSpace: "pre-wrap", fontSize: 13, background: "var(--panel)", padding: 8, borderRadius: 8, margin: 0, overflowWrap: "anywhere" }}>{text}</pre>
          <div className="row" style={{ gap: 8, marginTop: 8, flexWrap: "wrap" }}>
            <button className="btn ghost" onClick={() => navigator.clipboard.writeText(text).then(() => notify("good", "Kopyalandı"), () => notify("err", "Kopyalanamadı: metni elle seç"))}>Kopyala</button>
            {o.status !== "sent_to_supplier" && !closed && o.status !== "shipped" && <button className="btn primary" disabled={busy} onClick={() => put({ action: "supplier_sent", note }, "Tedarikçiye verildi olarak işaretlendi")}>Tedarikçiye sipariş verdim</button>}
            {o.sent_to_supplier_at && <span className="muted" style={{ fontSize: 13 }}>Verildi: {when(o.sent_to_supplier_at)}</span>}
          </div>
        </>
      )}
      <div className="row" style={{ gap: 8, marginTop: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
        <label className="f" style={{ flex: "1 1 160px" }}>Tedarikçinin takip no'su<input value={track} onChange={(e) => setTrack(e.target.value)} placeholder="tedarikçinin verdiği" /></label>
        <label className="f" style={{ flex: "1 1 120px" }}>Kargo<input value={cargo} onChange={(e) => setCargo(e.target.value)} placeholder="ör. Yurtiçi" /></label>
        <button className="btn" disabled={busy || !track.trim()} onClick={() => put({ action: "tracking", tracking_no: track, cargo }, "Tedarikçinin takip numarası kaydedildi")}>Kaydet</button>
      </div>
      {o.marketplace === "trendyol" && o.supplier_tracking && !closed && (
        <div style={{ marginTop: 8, padding: 8, borderRadius: 8, background: "var(--panel)" }}>
          <div style={{ fontSize: 13 }}>
            Tedarikçi <b>kendi kargo anlaşmasıyla</b> gönderdiyse takip kodunu Trendyol'a bildir (Trendyol'un verdiği kargo koduyla gönderdiyse gerekmez).
            Paket "Hazırlanıyor" durumunda olmalı; kargoya verildikten sonra değiştirilemez.
          </div>
          <div className="row" style={{ gap: 8, marginTop: 6, flexWrap: "wrap" }}>
            <select value={provider} onChange={(e) => setProvider(e.target.value)} aria-label="Kargo firması"><option value="">Kargo firması</option>{PROVIDERS.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
            <button className="btn" disabled={busy || !provider || o.tracking_push === "pending" || o.tracking_push === "sending"} onClick={async () => { if (await confirmDialog(`Takip no ${o.supplier_tracking} Trendyol'a bildirilecek. Onaylıyor musun?`)) put({ action: "push_tracking", provider }, "Bildirim sıraya alındı; bir sonraki senkronda gönderilir"); }}>Trendyol'a bildir</button>
            {o.tracking_push && <span className={`pill ${o.tracking_push === "done" ? "ok" : o.tracking_push === "failed" ? "error" : "info"}`}>{PUSH[o.tracking_push] ?? o.tracking_push}</span>}
          </div>
          {o.tracking_push === "failed" && o.tracking_push_error && <div style={{ fontSize: 12, color: "var(--bad)", marginTop: 4 }}>{o.tracking_push_error}</div>}
        </div>
      )}
      <label className="f" style={{ marginTop: 8 }}>Not (tedarikçi sipariş no vb.)<input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} /></label>
      <button className="btn ghost" style={{ marginTop: 6 }} disabled={busy} onClick={() => put({ action: "note", note }, "Not kaydedildi")}>Notu kaydet</button>
    </div>
  );
}

// Siparişler (Faz 6 F3, salt okunur): pazaryerlerinden 15 dakikada bir çekilir. Müşteri adı/adresi şimdilik saklanmıyor.
export default function Orders({ api, notify }: { api: Api; notify: Notify }) {
  const [d, setD] = useState<Row | null>(null);
  const [f, setF] = useState({ mp: "", status: "", attention: false, days: 30, q: "", page: 0 });
  const [qText, setQText] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [det, setDet] = useState<Row | null>(null);
  const load = useCallback(() => {
    const p = new URLSearchParams({ mp: f.mp, status: f.status, attention: f.attention ? "1" : "", days: String(f.days), q: f.q, page: String(f.page) });
    return api(`/api/orders?${p}`).then(setD).catch((e) => notify("err", e.message));
  }, [api, notify, f]);
  useEffect(() => { load(); }, [load]);
  const set = (x: Partial<typeof f>) => setF((o) => ({ ...o, page: 0, ...x }));
  async function show(id: string) {
    if (open === id) { setOpen(null); return; }
    setOpen(id); setDet(null);
    try { setDet(await api(`/api/orders?id=${id}`)); } catch (e: any) { notify("err", e.message); setOpen(null); }
  }

  if (!d) return <p className="muted">Yükleniyor...</p>;
  const s = d.summary;
  const pages = Math.ceil(d.total / 50);
  return (
    <>
      <div className="card">
        <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
          Trendyol ve Hepsiburada siparişleri 15 dakikada bir çekilir. <b>Net kâr</b> sipariş anındaki maliyet, komisyon, kargo, sabit gider ve KDV farkıyla hesaplanır;
          pazaryeri hakedişi gelince gerçek komisyonla düzeltilir, iadede gidiş-dönüş kargo zarar olarak yazılır. Alıcı adı ve adresi yalnızca tedarikçiye sipariş vermek için tutulur, biten siparişte 30 gün sonra silinir. Dönem raporu: <b>Satış raporu</b>.
        </p>
        <div className="kpis" style={{ marginBottom: 0 }}>
          <div className="kpi"><div className="label">Sipariş ({f.days} gün)</div><div className="value">{s.orders}</div><div className="hint">iptal/iade hariç</div></div>
          <div className="kpi"><div className="label">Ciro</div><div className="value">{tl(s.revenue)}</div></div>
          <div className="kpi"><div className="label">Tahmini net kâr</div><div className="value" style={{ color: s.net < 0 ? "var(--bad)" : undefined }}>{tl(s.net)}</div><div className="hint">{s.netKnown} siparişte maliyet biliniyor</div></div>
          <button className="kpi" style={{ textAlign: "left", cursor: "pointer" }} onClick={() => set({ attention: !f.attention })} aria-pressed={f.attention}>
            <div className="label">Dikkat gerektiren</div><div className="value" style={{ color: s.attention ? "var(--warn)" : undefined }}>{s.attention}</div><div className="hint">{f.attention ? "filtre açık" : "listele"}</div>
          </button>
        </div>
      </div>

      <div className="card">
        <div className="row" style={{ gap: 8, flexWrap: "wrap", justifyContent: "space-between" }}>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <select value={f.mp} onChange={(e) => set({ mp: e.target.value })} aria-label="Pazaryeri"><option value="">Tüm pazaryerleri</option>{Object.entries(MP).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
            <select value={f.status} onChange={(e) => set({ status: e.target.value })} aria-label="Durum"><option value="">Tüm durumlar</option>{Object.entries(ST).map(([k, [v]]) => <option key={k} value={k}>{v}{s.byStatus[k] ? ` (${s.byStatus[k]})` : ""}</option>)}</select>
            <select value={f.days} onChange={(e) => set({ days: Number(e.target.value) })} aria-label="Dönem">{[1, 7, 14, 30, 90].map((n) => <option key={n} value={n}>Son {n} gün</option>)}</select>
            <form className="row" style={{ gap: 6 }} onSubmit={(e) => { e.preventDefault(); set({ q: qText.trim() }); }}>
              <input type="search" placeholder="Sipariş / takip no" value={qText} onChange={(e) => setQText(e.target.value)} />
              <button className="btn ghost" type="submit"><Icon name="search" size={16} />Ara</button>
            </form>
          </div>
          <button className="btn ghost" onClick={load}><Icon name="refresh" size={16} />Yenile</button>
        </div>

        {d.items.length === 0 ? <div className="empty"><Icon name="box" size={28} /><p>Bu filtrede sipariş yok. Siparişler ilk senkrondan sonra gelir.</p></div> : d.items.map((o: Row) => {
          const [label, tone] = ST[o.status] ?? [o.status, ""];
          const late = o.ship_deadline && !["shipped", "delivered", "cancelled", "returned"].includes(o.status) && Date.parse(o.ship_deadline) < Date.now() + 24 * 3600 * 1000;
          return (
            <div key={o.id} style={{ borderTop: "1px solid var(--line)", padding: "10px 0" }}>
              <button className="row" onClick={() => show(o.id)} style={{ width: "100%", background: "none", border: 0, padding: 0, color: "inherit", textAlign: "left", cursor: "pointer", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }} aria-expanded={open === o.id}>
                <div style={{ minWidth: 0 }}>
                  <b>{MP[o.marketplace] ?? o.marketplace} · {o.order_no || "—"}</b> <span className={`pill ${tone}`}>{label}</span>
                  {o.needs_attention && <span className="pill partial" style={{ marginLeft: 4 }}>dikkat</span>}
                  {late && <span className="pill error" style={{ marginLeft: 4 }}>kargo süresi yaklaşıyor</span>}
                  <div className="muted" style={{ fontSize: 12 }}>{when(o.ordered_at)}{o.city ? ` · ${o.city}` : ""}{o.marketplace_status ? ` · ${o.marketplace_status}` : ""}{o.tracking_no ? ` · ${o.cargo_provider ?? "kargo"} ${o.tracking_no}` : ""}{o.return_reason ? ` · iade: ${o.return_reason}` : ""}</div>
                  {o.needs_attention && o.attention_reason && <div style={{ fontSize: 12, color: "var(--warn)" }}>{o.attention_reason}</div>}
                </div>
                <div style={{ textAlign: "right" }}>
                  <b>{tl(Number(o.total ?? 0))}</b>
                  <div className="muted" style={{ fontSize: 12 }}>{o.est_net != null ? <>net ~<span style={{ color: o.est_net < 0 ? "var(--bad)" : undefined }}>{tl(Number(o.est_net))}</span></> : "kâr hesaplanamadı"}</div>
                </div>
              </button>
              {open === o.id && (
                <div className="card" style={{ marginTop: 8, marginBottom: 0, background: "var(--panel-2)" }}>
                  {!det ? <p className="muted">Yükleniyor...</p> : (
                    <>
                      {det.lines.map((l: Row) => (
                        <div key={l.line_no} className="row" style={{ justifyContent: "space-between", fontSize: 13, padding: "4px 0", flexWrap: "wrap", gap: 6 }}>
                          <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{l.qty} × {l.title} <span className="muted">({l.listing_key})</span></span>
                          <span className="muted">{tl(Number(l.unit_price ?? 0))}{l.cost_snapshot != null ? ` · maliyet ${tl(Number(l.cost_snapshot))}` : " · maliyet yok"}{l.commission_rate != null ? ` · komisyon %${(Number(l.commission_rate) * 100).toFixed(1)}` : ""}{Number(l.discount) > 0 ? ` · indirim ${tl(Number(l.discount))}${Number(l.ty_discount) > 0 ? ` (pazaryeri karşılıyor ${tl(Number(l.ty_discount))})` : " (senden)"}` : ""}</span>
                        </div>
                      ))}
                      <FinBox o={det.order} />
                      {o.return_reason && <p style={{ fontSize: 13, margin: "8px 0 0", color: "var(--warn)" }}>İade nedeni: {o.return_reason}</p>}
                      {o.ship_deadline && <p style={{ fontSize: 13, margin: "8px 0 0" }}>Kargoya son teslim: <b>{when(o.ship_deadline)}</b></p>}
                      <h4 style={{ margin: "12px 0 4px" }}>Zaman çizelgesi</h4>
                      {det.events.map((e: Row, i: number) => (
                        <div key={i} style={{ fontSize: 13 }} className="muted">{when(e.at)} · {EV[e.kind] ?? e.kind}{e.detail?.to ? `: ${e.detail.from ?? "—"} → ${e.detail.to}` : ""}{e.detail?.cargo ? ` (${e.detail.cargo})` : ""}</div>
                      ))}
                      <SupplierBox api={api} notify={notify} det={det} reload={async () => { setDet(await api(`/api/orders?id=${o.id}`)); load(); }} />
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {pages > 1 && (
          <div className="row" style={{ justifyContent: "center", gap: 8, marginTop: 10 }}>
            <button className="btn ghost" disabled={f.page === 0} onClick={() => setF({ ...f, page: f.page - 1 })}>Önceki</button>
            <span className="muted" style={{ fontSize: 13 }}>{f.page + 1} / {pages}</span>
            <button className="btn ghost" disabled={f.page + 1 >= pages} onClick={() => setF({ ...f, page: f.page + 1 })}>Sonraki</button>
          </div>
        )}
      </div>
    </>
  );
}
