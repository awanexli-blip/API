-- İkinci Hepsiburada mağazası (K 28.11, "Hepsiburada Mardoni", kimlik: hepsiburada2). Ayar satırı hepsiburada'dan kopya, HEPSİ KAPALI:
-- enabled/auto_sync/auto_create/sales_paused = false (canlı yazma yok), zero_unlinked = false (mağazada K'nın kendi ilanları olabilir, bağlantısız ilan sıfırlanmasın).
-- Ana oturum HB2_* kimliğini sunucuya yazıp "enabled" açana kadar senkron "panelde kapalı" diye biter. Tekrar çalıştırmak güvenlidir (ON CONFLICT DO NOTHING).
-- Kategori/özellik/komisyon verisi platform geneli: category_map / mp_categories hepsiburada satırlarından okunur (kod: worker/core/mp-family.ts catalogMp).
-- Not: sunucudaki canlı SQL fonksiyonlarında (listing_mp_status_apply p_mp parametreli, listing_err_group, xsup_*) hepsiburada2'yi bozacak sabit yok;
-- xsup_* (en ucuz kaynak düzeni, kapalı) yalnızca hepsiburada/pazarama için çalışır, hepsiburada2 bilerek kapsam dışı.
insert into public.marketplace_settings
select (jsonb_populate_record(null::public.marketplace_settings,
  to_jsonb(s) || jsonb_build_object('marketplace', 'hepsiburada2', 'enabled', false, 'auto_sync', false, 'auto_create', false,
                                    'sales_paused', false, 'zero_unlinked', false, 'updated_at', now()))).*
from public.marketplace_settings s
where s.marketplace = 'hepsiburada'
on conflict (marketplace) do nothing;
