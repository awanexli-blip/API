-- Kalkan ürünleri otomatik arşivleme (K 28.11 "sunucuyu yükseltemem, gereksiz şeyleri kaldıralım").
-- Bezos 141 bin / Toptancım 43 bin kayıt, XML'lerinde 11 bin / 16 bin: kalanlar aylardır XML'de yok, stok 0, ama "active" ve her sorguyu
-- yoruyor; içe aktarmanın "XML bir anda küçüldü" denetimi de kalıcı 28 bin "kalkan" yüzünden işe yaramıyordu.
-- Kural: XML'de olmayan + 14 gündür değişmeyen + stok ve rezerve 0 + yayında/gönderilmiş ilanı yok -> archived, bu tabloya yazılır.
-- Geri dönüş: ürün XML'e geri gelirse (yalnızca bu tablodaki, otomatik arşivlenenler; elle silinenler değil) yeniden active.
-- Hiçbir satır silinmez.

create table if not exists public.product_auto_archive (
  product_id uuid primary key references public.products(id) on delete cascade,
  source text not null,
  prev_status text not null,
  archived_at timestamptz not null default now(),
  restored_at timestamptz
);
create index if not exists product_auto_archive_open_idx on public.product_auto_archive (source) where restored_at is null;
alter table public.product_auto_archive enable row level security;

create or replace function public.auto_archive_stale(p_source text, p_ids uuid[], p_days int default 14)
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  with c as (
    select p.id, p.status from products p
    where p.id = any(p_ids) and p.source = p_source and p.status in ('active', 'draft')
      and p.updated_at < now() - make_interval(days => greatest(p_days, 7))
      and not exists (select 1 from product_variants v where v.product_id = p.id
                      and (coalesce(v.stock, 0) > 0 or coalesce(v.reserved, 0) > 0 or v.updated_at >= now() - make_interval(days => greatest(p_days, 7))))
      and not exists (select 1 from product_variants v join marketplace_listings l on l.variant_id = v.id
                      where v.product_id = p.id and l.status in ('live', 'sent', 'queued', 'pending_approval'))
  ), ins as (
    insert into product_auto_archive (product_id, source, prev_status)
    select id, p_source, status from c
    on conflict (product_id) do update set archived_at = now(), restored_at = null, prev_status = excluded.prev_status
    returning product_id
  )
  update products p set status = 'archived' from ins where p.id = ins.product_id;
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.auto_archive_restore(p_source text, p_skus text[])
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  with r as (
    update products p set status = a.prev_status, updated_at = now()
    from product_auto_archive a
    where a.product_id = p.id and a.source = p_source and a.restored_at is null
      and p.status = 'archived' and p.sku = any(p_skus)
    returning p.id
  )
  update product_auto_archive a set restored_at = now() from r where a.product_id = r.id;
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function public.auto_archive_stale(text, uuid[], int) from public, anon, authenticated;
revoke all on function public.auto_archive_restore(text, text[]) from public, anon, authenticated;
grant execute on function public.auto_archive_stale(text, uuid[], int) to service_role;
grant execute on function public.auto_archive_restore(text, text[]) to service_role;
