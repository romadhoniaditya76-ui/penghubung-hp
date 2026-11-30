# PhoneConnect

Aplikasi Express dan Socket.IO untuk memasangkan browser ponsel dengan komputer, lalu bertukar teks clipboard. Berbagi layar tersedia hanya pada browser non-Android yang benar-benar mendukung `getDisplayMedia()`.

## Menjalankan aplikasi

1. Gunakan Node.js 18 atau lebih baru.
2. Jalankan `npm install`.
3. Jalankan `npm start`.
4. Buka `http://localhost:3000` di komputer, lalu pilih **Buat kode pairing**.
5. Buka alamat LAN server di ponsel atau pindai QR, masukkan kode, lalu tunggu persetujuan di komputer.

Perangkat harus dapat menjangkau server PhoneConnect pada jaringan yang sama. Izinkan koneksi masuk ke port server melalui firewall lokal jika diperlukan.

### Variabel lingkungan

- `PORT`: port HTTP, default `3000`.
- `HOST`: alamat bind, default `0.0.0.0` agar perangkat lain di jaringan dapat mengakses server. Atur ke `127.0.0.1` untuk akses lokal saja.

Alamat LAN ditentukan melalui endpoint `/api/mobile-url`. Clipboard browser biasanya memerlukan HTTPS atau localhost; alamat LAN HTTP pada ponsel mungkin tidak memberi akses ke Clipboard API.

## Alur pairing dan clipboard

1. Komputer membuat kode enam digit.
2. Ponsel mengirim permintaan menggunakan kode tersebut. Pairing belum aktif dan data belum diteruskan.
3. Komputer memilih **Setujui** atau **Tolak**. Setelah disetujui, ponsel dapat bertukar teks clipboard.
4. Sinkronisasi clipboard otomatis bersifat opsional dan bergantung pada izin browser serta halaman yang aktif. Tombol **Kirim clipboard sekarang** dapat digunakan sebagai jalur manual. Teks dibatasi hingga 10.000 karakter.
5. Keluar atau putusnya salah satu perangkat mengakhiri koneksi aktif. Jika ponsel keluar, kode di komputer tetap menunggu perangkat lain; komputer dapat membuat kode baru untuk menggantinya. Kode yang belum digunakan kedaluwarsa setelah 10 menit; pairing dan limiter disimpan di memori dan hilang saat server dimulai ulang.

## Batasan browser dan platform

- Chrome untuk Android dan Firefox untuk Android tidak mendukung berbagi layar nyata dari halaman web. `getDisplayMedia()` dapat terdefinisi tetapi ditolak pada platform tersebut; mendeteksi keberadaan API saja tidak cukup. PhoneConnect mendeteksi Android dan menjelaskan keterbatasan ini, bukan menyebutnya sebagai izin yang dibatalkan.
- Pairing dan sinkronisasi clipboard tetap dapat digunakan di browser Android setelah komputer menyetujui pairing.
- Untuk menangkap layar Android, gunakan scrcpy atau aplikasi pendamping yang memang mendukungnya. PhoneConnect tidak dapat mengirim sentuhan atau gestur jarak jauh.
- Pada browser non-Android yang menyediakan `getDisplayMedia()`, pengguna tetap harus memulai dan menyetujui dialog berbagi layar. Dukungan dan izin bergantung pada browser.
- WebRTC mengirim video langsung antarperangkat setelah sinyal Socket.IO diteruskan server. STUN bawaan membantu penemuan jaringan, tetapi konfigurasi jaringan tertentu dapat menghalangi koneksi langsung.
- Clipboard hanya untuk teks dan akses otomatis memerlukan konteks aman, izin browser, serta halaman yang aktif/fokus. Polling otomatis berhenti saat halaman tersembunyi atau tidak fokus.

## Pengujian

Jalankan `npm test` untuk tes logika kode pairing, limiter, kedaluwarsa, dan validasi sinyal.

## Peringatan keamanan

PhoneConnect tidak menyediakan akun atau autentikasi pengguna. Kode pairing, batas jumlah sesi, rate limit, validasi sinyal, serta header keamanan dasar membantu membatasi penyalahgunaan, tetapi bukan pengganti autentikasi. Jangan mengekspos server ke internet atau jaringan yang tidak tepercaya tanpa menambahkan autentikasi, HTTPS, dan kontrol akses yang sesuai. Clipboard diteruskan melalui server; jangan berbagi teks sensitif melalui sesi yang tidak tepercaya.
