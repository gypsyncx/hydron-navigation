# Hydron Navigation

Her cihazda (iPhone, Android, tablet, bilgisayar) tarayıcıdan çalışan, ana ekrana eklenebilen deniz seyir uygulaması (PWA).

## Çalıştırma
```bash
npm install
npm run dev      # geliştirme: http://localhost:5173
npm run build    # yayın paketi: dist/
npm run preview  # yayın paketini dene
```
Telefonda denemek için aynı Wi-Fi'da `npm run dev -- --host` çalıştırıp telefondan bilgisayarın IP adresini açın.
Not: GPS (Adım 2) için tarayıcılar HTTPS ister.

## Veri kaynakları
- Altlık harita: OpenFreeMap (OpenStreetMap verisi)
- Deniz işaretleri: OpenSeaMap

Resmi seyir haritalarının (ENC) yerine geçmez.
