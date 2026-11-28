// Zorunlu özelliği ürün metninden çıkarma (başlık + açıklama). Saf fonksiyon, test edilir (attr-infer.test.ts).
// Sıra: evet/hayır özellikleri (anahtar kelime) > sayı + birim / aralık (mm, mAh, W, Hz, L) > metinde geçen değer adı > özellik adına göre tercih listesi.
// Kullanıcı kararları (22.10): garanti seçeneği "yok" olmayan kategoride İthalatçı Garantili + 2 Yıl; Menşei TR (tedarikçi varsayılanı).

export type AttrValue = { id: number; name: string };

const lo = (s: string) => s.replace(/İ/g, "i").replace(/I/g, "ı").toLocaleLowerCase("tr");
// Karşılaştırma biçimi: küçük harf, noktalama boşluk, "47 mm" -> "47mm", "7,5" -> "7.5"
const norm = (s: string) => " " + lo(s).replace(/(\d),(\d)/g, "$1.$2").replace(/[^0-9a-zçğıöşü.+]+/g, " ").replace(/(\d)\s+(mm|cm|mah|w|watt|hz|v|l|ml|gb|tb|inç|inch|yaş|lü|li|lı|lu)\b/g, "$1$2").replace(/\s+/g, " ").trim() + " ";
const has = (text: string, phrase: string) => text.includes(norm(phrase).trimEnd()); // sonu açık: Türkçe ekler (bebek -> bebekler)
const pick = (vals: AttrValue[], names: string[]) => names.map((n) => vals.find((v) => lo(v.name).trim() === lo(n))).find(Boolean) ?? null;

// Ürün/varyant kaydındaki özellik değeri (defaults) pazaryeri özellik adıyla: önce birebir ad, sonra eş anlamlı grup
// (panelde "Beden: 42" girilen ayakkabı Trendyol/HB'de "Numara"/"Ayakkabı Numarası"/"numara_variant_property" olabilir; renk de "Web Color" vb.)
// boyut/ebat: halı bedeni "80X150" -> Trendyol seçenek özelliği "Boyut/Ebat" ("80 x 150"; 13.11, 322 stoklu halı bu yüzden reddediliyordu)
const ATTR_GROUPS: [string, RegExp][] = [["beden", /beden|numara|size|ölçü|olcu|boyut|ebat/], ["renk", /renk|colou?r/]];
const groupOf = (name: string) => ATTR_GROUPS.find(([, re]) => re.test(lo(name)))?.[0] ?? null;
// Kayıttaki "A|B" seçenekleri + birleşik bedenin rakamlı parçaları: tedarikçi "B Siyah Süet / 36" yazıyor, liste "36" bekliyor (13.11, HB 309 ayakkabı).
// Yalnızca rakam içeren parça eklenir ("Siyah/Beyaz" renk parçalanmaz); serbest metne düşüşte asıl değer kullanılır.
export function matchOptions(def: string | undefined): string[] {
  const opts = String(def ?? "").split("|").map((x) => x.trim()).filter(Boolean);
  const parts = opts.flatMap((o) => (o.includes("/") ? o.split("/").map((x) => x.trim()).filter((x) => /\d/.test(x)).reverse() : []));
  return [...opts, ...parts.filter((p) => !opts.includes(p))];
}
export function defaultFor(defaults: Record<string, string> | undefined, ...names: (string | number | undefined)[]): string | undefined {
  const entries = Object.entries(defaults ?? {}).filter(([, v]) => v != null && String(v).trim() !== "");
  const keys = names.filter((n) => n != null).map((n) => lo(String(n)));
  const exact = entries.find(([k]) => keys.includes(lo(k)));
  if (exact) return exact[1];
  const g = keys.map(groupOf).find(Boolean);
  return g ? entries.find(([k]) => groupOf(k) === g)?.[1] : undefined;
}

// Var/Yok, Evet/Hayır özellikleri: hangi kelimeler "var" demek
const YESNO: [RegExp, string[]][] = [
  [/mikrofon/, ["mikrofon", "mikrofonlu", "mic"]],
  [/gürültü|anc/, ["anc", "aktif gürültü", "gürültü önleme", "gürültü engelleme", "noise cancel"]],
  [/suya|su geçir|tere/, ["suya dayanıklı", "su geçirmez", "ipx4", "ipx5", "ipx6", "ipx7", "ip67", "ip68", "waterproof", "tere dayanıklı", "su sıçramasına"]],
  [/çoklu bağlantı/, ["çoklu bağlantı", "çift cihaz", "multipoint", "aynı anda 2"]],
  [/pil ile/, ["pilli", "pil ile", "pille çalışır", "pil dahil", "aa pil", "aaa pil", "kalem pil", "düğme pil"]],
  [/otomatik kapanma/, ["otomatik kapanma", "oto kapanma", "otomatik kapanır"]],
  [/dijital ekran|lcd ekran|^ekran/, ["dijital", "lcd", "led ekran", "ekranlı", "göstergeli"]],
  [/uygulama/, ["uygulama", "app ", "akıllı telefon ile"]],
  [/wi-?fi/, ["wifi", "wi fi", "kablosuz ağ"]],
  [/dim/, ["dimmer", "dim özellik", "ışık ayarlı", "kademeli ışık"]],
  [/şarj/, ["şarjlı", "şarj edilebilir", "usb şarj"]],
];

// Özellik adına göre tercih (değer listesinde ilk bulunan seçilir)
function preferred(name: string, text: string): string[] {
  const n = lo(name);
  if (/^dil$/.test(n)) return ["Türkçe", "Evrensel Dil"];
  if (/^yaş$/.test(n)) {
    // Yalnızca "yaş" yazıyorsa: "1+1 Set" gibi adet ifadeleri yaş sayılmaz (K, 10.11)
    const m = /(\d{1,2})\s*(?:\+\s*)?yaş/.exec(text);
    return m ? [`${m[1]} Yaş`, `${m[1]}+ Yaş`, `${m[1]} Yaş +`, "Tüm Yaşlar"] : ["Tüm Yaşlar", "3 Yaş", "3+ Yaş"];
  }
  if (/frekans/.test(n)) return ["50 Hz", "50/60 Hz", "60 Hz / 50 Hz", "50-60 Hz"];
  if (/voltaj|gerilim/.test(n)) return ["220 V", "220-240 V", "230 V", "220V", "220 - 240 V", "220-240V"];
  if (/kutu durumu/.test(n)) return /kutu/.test(text) ? ["Kutulu", "Kutu var"] : ["Kutu yok", "Kutusuz"];
  if (/garanti tipi/.test(n)) return ["İthalatçı Garantili", "Distribütör Garantili", "Resmi Distribütör Garantili"];
  if (/garanti süresi/.test(n)) return ["2 Yıl", "24 Ay", "1 Yıl", "12 Ay"];
  if (/paket içeriği|adet/.test(n)) {
    const m = /(\d{1,3})\s*(?:adet|'?l[iıuü]\b|parça)/.exec(text);
    const c = m ? Number(m[1]) : 1;
    return c <= 1 ? ["Tekli", "1 Adet", "1'li", "1"] : [`${c}'li`, `${c}'lı`, `${c}'lu`, `${c}'lü`, `${c} Adet`, `${c}`];
  }
  if (/çalışma tipi|güç kaynağı/.test(n)) {
    if (/solar|güneş enerji/.test(text)) return ["Solar", "Güneş Enerjili"];
    if (/şarj|usb/.test(text)) return ["Şarjlı", "Şarj Edilebilir", "USB", "Adaptörlü"];
    if (/pil/.test(text)) return ["Pilli", "Pil"];
    if (/fiş|elektrik|220/.test(text)) return ["Elektrikli", "Adaptörlü", "Kablolu"];
    return [];
  }
  if (/^model$/.test(n)) {
    if (/şarj|usb/.test(text)) return ["Kablosuz -Şarj Edilebilir", "Kablosuz - Şarj Edilebilir", "Şarjlı"];
    if (/pil/.test(text)) return ["Kablosuz-Pilli", "Kablosuz - Pilli", "Pilli"];
    if (/kablo|fiş|priz/.test(text)) return ["Kablolu"];
    return [];
  }
  if (/mevsim/.test(n)) return ["4 Mevsim", "Yaz", "3 Mevsim"];
  return [];
}

// Sayı + birim (değer listesi "47 mm", "20000 ve üzeri", "11500 - 20000", "0,5 L" gibi)
function numeric(name: string, vals: AttrValue[], text: string): AttrValue | null {
  const n = lo(name);
  const unit = /mah/.test(n) ? "mah" : /watt|\(w\)|güç/.test(n) ? "w" : /çap|mm/.test(n) ? "mm" : /hacim|kapasite/.test(n) ? "l" : /hafıza|depolama/.test(n) ? "gb" : /ekran boyut|inç/.test(n) ? "inç" : null;
  if (!unit) return null;
  const nums: number[] = [];
  const re = unit === "l" ? /(\d+(?:\.\d+)?)(ml|l)\b/g : new RegExp(`(\\d+(?:\\.\\d+)?)(${unit === "w" ? "w|watt" : unit})\\b`, "g");
  for (const m of text.matchAll(re)) nums.push(unit === "l" && m[2] === "ml" ? Number(m[1]) / 1000 : Number(m[1]));
  if (!nums.length) return null;
  const x = Math.max(...nums);
  const parsed = vals.map((v) => {
    const s = lo(v.name).replace(/,/g, ".");
    const r = /(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)/.exec(s);
    if (r) return { v, lo: Number(r[1]), hi: Number(r[2]) };
    const up = /(\d+(?:\.\d+)?)\s*(?:ve üzeri|ve üstü|\+)/.exec(s);
    if (up) return { v, lo: Number(up[1]), hi: Infinity };
    const below = /(\d+(?:\.\d+)?)\s*\S*\s*altı/.exec(s);
    if (below) return { v, lo: 0, hi: Number(below[1]) };
    const one = /^(\d+(?:\.\d+)?)/.exec(s.trim());
    return one ? { v, lo: Number(one[1]), hi: Number(one[1]) } : null;
  }).filter((p): p is { v: AttrValue; lo: number; hi: number } => !!p);
  const exact = parsed.find((p) => p.lo === x && p.hi === x);
  if (exact) return exact.v;
  const inRange = parsed.filter((p) => p.lo !== p.hi && x >= p.lo && x <= p.hi).sort((a, b) => (a.hi - a.lo) - (b.hi - b.lo))[0];
  if (inRange) return inRange.v;
  const near = parsed.filter((p) => p.lo === p.hi && Math.abs(p.lo - x) <= x * 0.1).sort((a, b) => Math.abs(a.lo - x) - Math.abs(b.lo - x))[0];
  return near?.v ?? null;
}

// Yaş grubu ve cinsiyet (K, 06.11: kadın elbisesi "Yaş Grubu: Çocuk" gittiği için Trendyol'da Çocuk Elbise altında çıktı): yalnızca BAŞLIK ve TEDARİKÇİ KATEGORİSİNDEN.
// Açıklamadaki tek bir kelime ("çocuklarınız için hediye") belirleyici değil; ipucu yoksa yetişkin / unisex, "Çocuk" varsayılmaz.
const segsOf = (c: string) => String(c ?? "").split(/>{1,3}|\//).map((x) => x.trim()).filter(Boolean);
export function ageGroupOf(title: string, category = ""): "Bebek" | "Çocuk" | "Yetişkin" {
  const t = norm(title), segs = segsOf(category), c = norm(segs.join(" ")), tail = norm(segs.slice(-2).join(" "));
  // "Oyuncak Bebek": bebek ürünü değil, oyuncak. Tedarikçide "Hobi" altındaki blok setleri de oyuncak
  if (/oyuncak|oyun set|hobi/.test(c) || / oyuncak| puzzle| yapboz| blok set| lego| peluş| oyun set| oyun hamur| oyunu /.test(t)) return "Çocuk";
  if (/ (kadın|bayan|erkek|bay|yetişkin) /.test(t) && !/ (çocuk|bebek)/.test(t)) return "Yetişkin";
  if (/ bebek/.test(t) || / bebek/.test(tail)) return "Bebek";
  if (/ çocuk| okul| kreş| anaokul/.test(t) || / çocuk/.test(c)) return "Çocuk";
  return "Yetişkin";
}
export function genderOf(title: string, category = ""): "Kadın" | "Erkek" | "Kız Çocuk" | "Erkek Çocuk" | "Unisex" {
  const read = (x: string) => {
    if (/ kız çocu| kız bebek| kız(lar|ım|ınız)? /.test(x)) return "Kız Çocuk" as const;
    if (/ erkek çocu| erkek bebek| oğlan/.test(x)) return "Erkek Çocuk" as const;
    const k = / (kadın|bayan)/.test(x), e = / erkek/.test(x) || / bay bayan /.test(x);
    return k && e ? "Unisex" as const : k ? "Kadın" as const : e ? "Erkek" as const : null;
  };
  return read(norm(title)) ?? read(norm(segsOf(category).slice(-3).join(" "))) ?? "Unisex";
}
const AGE_NAMES: Record<string, string[]> = { "Bebek": ["Bebek", "Bebek & Çocuk", "Çocuk"], "Çocuk": ["Çocuk", "Bebek & Çocuk", "Genç"], "Yetişkin": ["Yetişkin", "Unisex"] };
const GENDER_NAMES: Record<string, string[]> = { "Kadın": ["Kadın / Kız", "Kadın", "Unisex"], "Erkek": ["Erkek", "Unisex"], "Kız Çocuk": ["Kız Çocuk", "Kız Bebek", "Kadın / Kız", "Kadın", "Unisex"], "Erkek Çocuk": ["Erkek Çocuk", "Erkek Bebek", "Erkek", "Unisex"], "Unisex": ["Unisex"] };
export const ageValue = (vals: AttrValue[], title: string, category = "") => pick(vals, AGE_NAMES[ageGroupOf(title, category)]);
export const genderValue = (vals: AttrValue[], title: string, category = "") => pick(vals, GENDER_NAMES[genderOf(title, category)]);
// Onarım (worker/attr-fix.ts): yalnızca GERÇEKTEN yanlış olan düzeltilir. Yetişkin ürün "Çocuk/Bebek/Genç" görünüyorsa Yetişkin; kadın ürünü "Erkek" (ya da tersi) görünüyorsa
// doğrusu; yetişkin ürüne çocuk cinsiyeti yazılmışsa Unisex / doğrusu. "Kadın" ile "Kadın / Kız" aynı sayılır (ikisi de geçerli, Hepsiburada "Kadın" kullanır); Unisex hata değildir,
// yalnızca başlık açıkça kadın/erkek diyorsa değişir. Trendyol değer adı döner.
export function wantedAudience(title: string, category: string, attrs: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const age = ageGroupOf(title, category), curAge = String(attrs["Yaş Grubu"] ?? "");
  // Kostüm / parti ürününde yaş metinden anlaşılmaz (çocuk kostümü de olabilir): kayıtlı değer korunur
  if (curAge && age === "Yetişkin" && /çocuk|bebek|genç/i.test(curAge) && !/kostüm|parti|okul|kırtasiye/i.test(`${title} ${category}`)) out["Yaş Grubu"] = "Yetişkin";
  const cur = String(attrs["Cinsiyet"] ?? "");
  if (cur) {
    const fromTitle = genderOf(title), g = genderOf(title, category);
    const isF = /kadın|kız/i.test(cur), isM = /erkek/i.test(cur), isChild = /çocuk|bebek/i.test(cur);
    const ty = (x: string) => (x === "Kadın" || x === "Kız Çocuk" ? "Kadın / Kız" : x === "Erkek" || x === "Erkek Çocuk" ? "Erkek" : "Unisex");
    if (/unisex/i.test(cur)) { if (fromTitle !== "Unisex") out["Cinsiyet"] = ty(fromTitle); }
    else if (isM && (g === "Kadın" || g === "Kız Çocuk" || g === "Unisex")) out["Cinsiyet"] = ty(g);
    else if (isF && (g === "Erkek" || g === "Erkek Çocuk")) out["Cinsiyet"] = "Erkek";
    else if (isChild && age === "Yetişkin") out["Cinsiyet"] = ty(g);
  }
  return out;
}

// Elektrikli ürün mü (K, 06.11: aromatik uçucu yağa "Voltaj 220-240 V, Frekans 50 Hz, Garanti 2 Yıl" yazıldı): yanlış kategori seçilince zorunlu elektrik özellikleri varsayılanla doluyordu.
// Elektrik kanıtı başlık, açıklama ya da tedarikçi kategorisinde olmalı. "Difüzör", "nemlendirici" tek başına kanıt değil (uçucu yağ "oda difüzörü" diye satılıyor).
const ELECTRIC = /elektr|şarj|sarj|usb|\bpil(li|le|i)?\b|batarya|\bwatt\b|\d\s?w\b|volt|\b220\b|makine|makina|motor|ısıtıcı|isitici|\bütü|\bfön\b|\bled\b|lamba|ampul|kablo|adaptör|\bpriz|hoparlör|kulaklık|bluetooth|süpürge|blender|mikser|rondo|tost|fritöz|kettle|\bfan\b|vantilatör|klima|düzleştirici|maşa|tıraş|epilatör|ipl\b|cihaz|sensör|kumanda|dijital|akıllı|buhar/iu;
export const isElectric = (title: string, description = "", category = "") => ELECTRIC.test(`${title} ${description.slice(0, 3000)} ${category}`.replace(/İ/g, "i").replace(/I/g, "ı").toLocaleLowerCase("tr"));
const ELECTRIC_ATTR = /^(voltaj|frekans|gerilim|garanti süresi|garanti tipi)$/;
export const isElectricAttr = (name: string) => ELECTRIC_ATTR.test(lo(name).trim());

// Telefon modeli (K, 10.11: Hepsiburada kılıf ürünleri; alan serbest metin): başlıktaki marka + model. Sayı içermeyen ya da marka yoksa boş (uydurma yok).
const PHONE_BRAND = /(?<![\p{L}\d])(iphone|samsung|galaxy|xiaomi|redmi|poco|vivo|oppo|realme|huawei|honor|tecno|infinix|general mobile|omix|reeder|nokia|oneplus|pixel|tcl|casper)(?![\p{L}])/iu;
const PHONE_TOKEN = /^(?:[a-z]{0,3}\d{1,4}[a-z+]{0,3}|pro|max|plus|mini|ultra|fe|lite|note|edge|neo|se|air|5g|4g|prime|galaxy|reno|spark|camon|pova|hot|smart|zero|magic|nova|mate|redmi|poco|gm|gt|go|play|power|find|flip|fold|[escatx])$/i;
export function phoneModelOf(title: string): string | null {
  const t = String(title ?? "").replace(/\s+/g, " ").trim();
  const m = PHONE_BRAND.exec(t);
  if (!m) return null;
  const out = [m[0]];
  for (const w of t.slice(m.index + m[0].length).trim().split(" ")) { if (!PHONE_TOKEN.test(w)) break; out.push(w); }
  return out.length > 1 && out.slice(1).some((w) => /\d/.test(w)) ? out.join(" ").slice(0, 40) : null;
}
// Bebek/oyuncak ürününde metinde yazan ay ("0-3 aylık", "+6 ay", "12-36 ay"): özellik buna uymalı (K, 10.11: 0-3 aylık biberon "+1 Yaş" gitmişti). Garanti/taksit süresi yaş sayılmaz.
const MONTH_RE = /(?<![\d.])\+? ?(\d{1,2})(?: (\d{1,2}))? ?\+? ?ay(?:lık|lik)?(?= )(?! (?:garanti|taksit|kullanım|ömür|süre))/;
export function monthAge(title: string, description = "", category = ""): { from: number; to: number | null } | null {
  if (!/bebek|oyuncak|biberon|emzik|mama|çocuk|flatör|puzzle|peluş/.test(lo(`${title} ${category}`))) return null;
  const m = MONTH_RE.exec(norm(`${title} ${description.slice(0, 3000)}`));
  if (!m || Number(m[1]) > 48) return null;
  const to = m[2] != null && Number(m[2]) > Number(m[1]) ? Number(m[2]) : null;
  return { from: Number(m[1]), to };
}
export function monthAgeNames({ from: a, to: b }: { from: number; to: number | null }): string[] {
  const exact = b != null ? [`${a}-${b} Ay`, `${a} - ${b} Ay`] : [`${a}+ Ay`, `+${a} Ay`, `${a} Ay +`];
  const year = a < 12 ? ["0 - 1 Yaş", "0-1 Yaş"] : a < 24 ? ["1 - 2 Yaş", "1-2 Yaş", "1+ Yaş", "+1 Yaş"] : a < 36 ? ["2 - 3 Yaş", "2-3 Yaş", "2+ Yaş", "+2 Yaş"] : [];
  return [...exact, ...year];
}

// Metinde açıkça yazan yaş ("3+ yaş", "+6 yaş", "3 yaş ve üzeri", "3-6 yaş"); yazmıyorsa null
function ageRangeNames(text: string): string[] {
  const r = /(?<![\d.])(\d{1,2}) (\d{1,2}) ?yaş/.exec(text); // norm tireyi boşluğa çevirir
  if (r && Number(r[1]) < Number(r[2])) return [`${r[1]} - ${r[2]} Yaş`];
  const m = /(?:\+ ?(\d{1,2}) ?yaş|(\d{1,2}) ?(?:\+ ?yaş|yaş ?\+|yaş ve üzeri|yaş üzeri))/.exec(text);
  const a = m?.[1] ?? m?.[2];
  return a ? [`${a}+ Yaş`, `+${a} Yaş`] : [];
}
function toyVehicle(t: string): string[] {
  const rows: [RegExp, string[]][] = [[/ helikopter| uçak/, ["Oyuncak Helikopter ve Uçak"]], [/ kamyon| iş makinesi| kepçe| ekskavatör| damperli/, ["Oyuncak Kamyon ve İş Makinesi", "Oyuncak Kamyon Ve İş Makinası"]], [/ tır /, ["Oyuncak Tır"]], [/ traktör/, ["Oyuncak Traktör"]], [/ tren/, ["Oyuncak Tren"]], [/ motosiklet| motor /, ["Oyuncak Motosiklet"]], [/ tank/, ["Oyuncak Tank"]], [/ gemi/, ["Oyuncak Gemi"]], [/ otobüs| minibüs/, ["Oyuncak Otobüs ve Minibüs"]], [/ ambulans/, ["Oyuncak Ambulans"]], [/ polis/, ["Oyuncak Polis Arabası"]], [/ araba| araç| 1:\d/, ["Oyuncak Araba"]]];
  return rows.find(([re]) => re.test(t))?.[1] ?? [];
}

export function inferAttribute(name: string, vals: AttrValue[], title: string, description = "", category = ""): AttrValue | null {
  // Elektrikli olmayan üründe varsayılan voltaj/frekans/garanti yok: boş kalır, ilan "zorunlu özellik" diye gönderilmez (yanlış kategori işareti)
  if (isElectricAttr(name) && !isElectric(title, description, category)) return null;
  if (/yaş grubu/.test(lo(name))) return vals.length ? ageValue(vals, title, category) : null;
  // Ay yazan üründe yıl değeri seçilmez ve "yaş yazmayan oyuncak 3+" kuralı uygulanmaz; listede karşılığı yoksa boş kalır
  if (/^yaş$|yaş aralığı/.test(lo(name))) { const mo = monthAge(title, description, category); if (mo) return pick(vals, monthAgeNames(mo)); }
  if (/^cinsiyet/.test(lo(name))) return vals.length ? genderValue(vals, title, category) : null;
  // Hepsiburada zorunlu alanları (K, 10.11): yalnızca üründen belli olan değer; belli değilse boş kalır, ürün gönderilmez
  if (/yaş aralığı/.test(lo(name))) {
    const written = pick(vals, ageRangeNames(norm(`${title} ${description.slice(0, 3000)}`)));
    if (written) return written;
    // K kararı (10.11): üründe yaş yazmayan oyuncak "3+ Yaş"; bebek / okul öncesi oyuncağında yazılmaz (0-3 yaş ürünü)
    const c = norm(category), t = norm(title);
    return (/oyuncak|oyun set/.test(c) || / oyuncak/.test(t)) && !/bebek oyunca|okul öncesi|0 ?24 ?ay/.test(`${c} ${t}`) ? pick(vals, ["3+ Yaş", "+3 Yaş", "3 Yaş +"]) : null;
  }
  // Bebek türü yalnızca başlıkta açıkça yazıyorsa (K 28.11: uydurma yok): "bez bebek", "et bebek", "kadife", manken/Barbie/Ken (model bebek)
  if (/bebek türü/.test(lo(name))) { const t = norm(title); return pick(vals, / bez bebek/.test(t) ? ["Bez Bebek"] : / et bebek/.test(t) ? ["Et Bebek"] : / kadife/.test(t) ? ["Kadife Bebek"] : / barbie| manken| ken /.test(t) ? ["Model Bebek", "Model Bebekler"] : []); }
  if (/oyuncak araç türü/.test(lo(name))) return pick(vals, toyVehicle(norm(title)));
  if (/peluş tipi/.test(lo(name))) return pick(vals, ["Oyuncak Peluşlar"]);
  if (/vantilatör tipi/.test(lo(name))) { const t = norm(title); return pick(vals, / boyun/.test(t) ? ["Boyun"] : / usb/.test(t) ? ["USB"] : / masaüstü/.test(t) ? ["Masaüstü"] : / mini/.test(t) ? ["Mini Fan"] : / ayaklı/.test(t) ? ["Ayaklı"] : []); }
  if (!vals.length) return null;
  const t = norm(title), all = norm(`${title} ${description.slice(0, 3000)}`);
  const n = lo(name);
  // 1) Var/Yok, Evet/Hayır
  const names = new Set(vals.map((v) => lo(v.name).trim()));
  const yesNo = names.has("var") && names.has("yok") ? ["Var", "Yok"] : names.has("evet") && names.has("hayır") ? ["Evet", "Hayır"] : null;
  if (yesNo && vals.length <= 3) {
    const kw = YESNO.find(([re]) => re.test(n))?.[1] ?? n.replace(/\(.*?\)|\?|mı|mi|var mı/g, " ").split(/\s+/).filter((w) => w.length > 3);
    const yes = kw.some((k) => has(all, k));
    return pick(vals, [yes ? yesNo[0] : yesNo[1]]);
  }
  // 2) Sayı + birim
  const num = numeric(name, vals, all);
  if (num) return num;
  // 3) Değer adı metinde geçiyor (önce başlık, sonra açıklama; en uzun eşleşme). Çok kısa ve genel değerler hariç.
  const generic = /^(var|yok|evet|hayır|diğer|standart|yok değil|belirtilmemiş)$/;
  const usable = vals.filter((v) => { const s = lo(v.name).trim(); return s.length >= 3 && !generic.test(s) && !/^\d+$/.test(s); });
  for (const text of [t, all]) {
    const hit = usable.filter((v) => text.includes(norm(v.name))).sort((a, b) => b.name.length - a.name.length)[0];
    if (hit) return hit;
  }
  // 4) Özellik adına göre tercih listesi
  return pick(vals, preferred(name, all));
}

// Serbest metne izin veren özellikte (değer listesi yok/uymuyor) metinden yazılabilecek değer
export function inferCustom(name: string, title: string, description = "", category = ""): string | null {
  if (/telefon modeli/i.test(name)) return phoneModelOf(title);
  if (isElectricAttr(name) && !isElectric(title, description, category)) return null;
  const n = lo(name), all = norm(`${title} ${description.slice(0, 3000)}`);
  if (/paket içeriği/.test(n)) { const m = /(\d{1,3})\s*(?:adet|parça)/.exec(all); return `${m ? Number(m[1]) : 1} Adet`; }
  if (/garanti süresi/.test(n)) return "2 Yıl";
  if (/garanti tipi/.test(n)) return "İthalatçı Garantili";
  if (/frekans/.test(n)) return "50 Hz";
  if (/voltaj|gerilim/.test(n)) return "220 V";
  return null;
}
