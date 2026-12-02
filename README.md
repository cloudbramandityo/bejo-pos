<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://ai.google.dev/static/site-assets/images/share-ais-513315318.png" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/72b37ab8-0067-4169-ad03-3579d8ed03ec

## Deploy VPS Windows

Satu-satunya skrip deploy produksi ada di `deploy/deploy-vps.ps1` dan dijalankan di dalam VPS Windows sebagai Administrator:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File C:\bejo-pos\deploy\deploy-vps.ps1 -Force
```

Skrip mengunduh source `main`, menjalankan build, memperbarui Caddyfile, me-restart service, melakukan health check + rollback, lalu memverifikasi akses internet.

### Perlindungan data saat pembaruan

- Database PocketBase yang sudah berjalan tetap dipakai. Deploy biasa tidak
  menghapus koleksi, mengimpor ulang cadangan, atau mengganti password akun.
  Data yang sudah tersimpan di server tidak perlu diketik ulang.
- Sebelum source, konfigurasi, atau skema diperbarui, cadangan native PocketBase
  wajib dibuat dan diunduh. Arsip memuat database, kredensial native, dan lampiran;
  ukuran unduhan dan header database diperiksa. Berkas `data/` ikut disalin, dan `.env` dicadangkan
  dengan DPAPI Windows, bukan plaintext. Cadangan konfigurasi terikat Windows VPS
  yang sama. Folder cadangan dibatasi untuk SYSTEM, Administrator, dan pembuatnya.
- `BackupRoot` harus berada di luar folder aplikasi. Cadangan mendapat folder
  unik, checksum SHA-256, serta jumlah record sebelum/sesudah deploy; tidak
  dipangkas otomatis. S3 aktif membuat deploy berhenti karena arsip lokal penuh
  belum dapat dipastikan. Pastikan ruang disk cukup.
- Penyalinan mengecualikan folder runtime pada sisi source **dan** tujuan;
  `src/data/` tetap diperbarui, tetapi `.env*`, `data/`, dan `pb_data/` tidak
  ditimpa. Source lama tanpa pelindung data ditolak sebelum penyalinan, sehingga
  perubahan ini harus dipublikasikan lebih dulu sebelum deploy dari `main`.
- Setiap id record lama diperiksa kembali setelah skema dan setelah restart.
  Record hilang/tidak terbaca, cadangan gagal, versi salah, mode pengembangan,
  atau database tidak tersambung membuat deploy gagal, bukan dianggap sukses.
  Rollback hanya mengembalikan build; database tidak ditimpa otomatis.
- `finish-deploy.ps1` kini hanya meneruskan ke skrip deploy yang sama. Jalur lama
  yang menghapus koleksi dan mengimpor ulang sudah dihapus. `-SkipBuild` dan
  `-BackupFile` ditolak pada alias tersebut.
- Bundle server `dist/server.cjs` memakai `.env` production meski layanan lama
  tidak memiliki `NODE_ENV`. Mode pengembangan tetap harus memakai jalur terpisah.
- Hentikan input/perubahan data toko selama deploy dan jangan menghapus data
  Chrome/Edge. Cadangan server tidak mencakup pekerjaan perangkat yang belum
  terkirim atau berkas SPK yang berada di folder bersama di luar VPS.

Uji tanpa menyentuh service/database:
`powershell -NoProfile -ExecutionPolicy Bypass -File deploy\deploy-vps.ps1 -SelfTest`.
`npm run check:robustness` menjalankan uji ini pada Windows. Tes database nyata
juga membuka arsip cadangan, menjalankan `PRAGMA quick_check`, membandingkan hash
password serta isi/lampiran, dan memastikan login tetap berhasil setelah hardening.

## Catatan rekonsiliasi struk live (2026-11-07)

Rekonsiliasi nomor struk ganda sudah dijalankan terhadap PocketBase produksi (`https://bejodigitalprint.com/api/pb`) lewat `npm run sales:reconcile`: pratinjau dulu, lalu `--apply` setelah rencana ditinjau pemilik. Hasil terverifikasi baca-ulang:

- Record penjualan 633 → 329; 304 duplikat murni (isi sama persis) dihapus, 7 penjualan berbeda bernomor sama diberi nomor baru `BS2026/10/0159`–`BS2026/10/0165` (tidak ada penjualan nyata yang hilang), 319 penanda id disamakan.
- Verifikasi akhir: 0 nomor struk ganda tersisa.
- Bukti (cadangan seluruh record sebelum menulis, rencana, dan verifikasi) tersimpan di folder `backups/` perangkat yang menjalankan — sengaja tidak dilacak git: `sales-reconcile-backup-2026-11-07T04-42-40.json`, `sales-reconcile-plan-2026-11-07T04-40-34.json`, `sales-reconcile-verify-2026-11-07T04-42-40.json`.

## Run Locally

**Prerequisites:**  Node.js


1. Pasang dependensi: `npm ci`.
2. Jalankan `npx playwright install chromium`, lalu `npm run test:database`.
   Perintah ini menyiapkan PocketBase 0.28.1 Windows/Linux x64 di
   `.development-pocketbase/` dan membuat `.env.development.local` dengan
   kredensial baru bila berkas belum ada. Konfigurasi yang sudah ada tidak ditimpa;
   kredensialnya harus milik database pengujian, bukan production.
3. Untuk menjalankan database setelah pengujian, jalankan executable PocketBase
   dari `.development-pocketbase/` dengan argumen
   `serve --http=127.0.0.1:8090 --dir=.development-pocketbase/pb_data`.
   Jalankan dari root proyek; gunakan executable sesuai sistem operasi.
4. Atur password DEVELOPER lokal melalui input tersembunyi:
   `node scripts/set-dev-password.mjs --env .env.development.local --prompt --no-backup --min-length 10`.
   Password production tidak diubah oleh perintah ini.
5. Jalankan `npm run dev`, lalu buka `http://127.0.0.1:3000`.

Perintah development tidak membaca `.env` production, menolak URL server non-lokal,
dan hanya mendengarkan di loopback. Vite development tidak memuat `.env` production.
Data invoice dan token Shopee pengujian disimpan di `.development-data/`, bukan `data/`.
Jika PocketBase lokal belum tersedia, aplikasi tidak beralih ke database production.
Database pengujian tidak membawa data toko atau akun staf production. Akun penguji
sementara dibuat saat tes dan dihapus setelahnya; password DEVELOPER tidak dibuat
atau dirotasi otomatis.

## Pemeriksaan ketahanan

- `npm run check:robustness`: isolasi konfigurasi, antrean penuh/kuota, hasil simpan,
  pembacaan berurutan, penolakan langganan, kanal sepanjang sesi untuk setiap domain
  bersama, dan batas HTTP tepat di ambang serta satu byte di atasnya.
- `npx playwright install chromium` lalu `npm run test:browser`: tes browser memakai
  server lokal terpisah di port 3100 dan jawaban layanan buatan, tanpa database production.
- CI di [.github/workflows/checks.yml](.github/workflows/checks.yml) menjalankan
  pemeriksaan kode, regresi, build, tes browser buatan, dan tes database nyata.
- `npm run test:database`: dua sesi login nyata memeriksa buat/ubah/hapus produk
  (batas 5 detik), pengaturan usaha, penyesuaian dua pelanggan, pajak tanpa membuka
  tabnya, direktori staf, serta pengiriman ulang setelah jaringan pulih. Pada
  Windows, cadangan native dan isian lama juga diuji; pelanggan historis tetap
  terlihat setelah aplikasi dibuka ulang.
  Port 8090 dan 3100 harus kosong. Proses yang dimulai tes dihentikan sesudahnya.
  Rekaman trace dimatikan untuk tes ini; kredensial dan database tidak masuk git.

## Data bersama v4.16.0

Semua 37 domain cadangan yang punya jalur server dipantau sepanjang sesi.
Pengaturan laporan keuangan, preferensi SI BEJO AI, dan penyesuaian tagihan pelanggan
kini ikut tersimpan di server. Penyesuaian disimpan per pelanggan agar perubahan
dua pelanggan tidak saling menimpa.

Salinan logo asli dan pengaturan printer tetap per perangkat; logo yang diterbitkan
tetap ikut Info Toko. Izin folder dan kredensial tidak disebarkan lewat cadangan.
Kiriman server tidak ditulis balik, dan pekerjaan dalam antrean tetap ditampilkan
saat catatan server belum memuatnya.
Pembacaan awal tidak mengirim billing kosong ke server. Penyiapan data awal
menunggu sesi login yang sah. Pelanggan agen hanya disesuaikan ketika operator
menyimpan agen; membuka aplikasi tidak menghapus pelanggan historis, dan nomor
telepon sama tidak dianggap izin menghapus duplikat. Penambahan tahun pajak dari
perangkat lain hanya menyiapkan isian perangkat, tanpa mengirim balik.

Antrean kirim maksimal 500 target. Saat penuh, perubahan baru ditolak dari antrean
dengan pemberitahuan; perubahan lama tidak dipangkas. Penolakan server yang tidak
bisa dicoba ulang tetap berada di antrean beserta alasannya sampai target disimpan
ulang dengan data yang benar. Jangan menghapus data perangkat saat ada perubahan
yang belum terkirim.
