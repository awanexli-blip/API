-- Pazaryerine (mağazaya) özel tedarikçi akışı (K 14.12): Bezos her mağazaya ayrı XML ve ayrı iskonto verir.
-- Hepsiburada Mardoni (hepsiburada2) yalnızca kendi Bezos bağlantısındaki ürünleri satar; maliyet ve stok o bağlantıdan gelir.
-- Ayar: app_state 'mp_source:<pazaryeri>' = {"supplier":"bezos","url_env":"BEZOS_MARDONI_XML"} (bağlantı yalnızca sunucu env'inde).
-- Bu tablo doluysa o pazaryeri yalnızca buradaki varyantları gönderir; fiyat buradaki maliyetle, stok buradaki stokla hesaplanır.
create table if not exists mp_variant_source (
  marketplace text not null,
  variant_id uuid not null references product_variants(id) on delete cascade,
  product_id uuid not null references products(id) on delete cascade,
  sku text not null,
  cost_price numeric not null,   -- KDV dahil (ürün maliyetiyle aynı anlam: XML KDV hariç fiyat * (1 + kdv))
  stock integer not null default 0,
  active boolean not null default true,  -- XML durum=0 ise false (satışa kapalı)
  seen_at timestamptz not null default now(),
  primary key (marketplace, variant_id)
);
create index if not exists mp_variant_source_product on mp_variant_source (marketplace, product_id);
alter table mp_variant_source enable row level security;
