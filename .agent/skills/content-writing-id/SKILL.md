---
name: content-writing-id
description: Use when writing, auditing, or localizing Indonesian UI copy, landing pages, product descriptions, microcopy, error messages, empty states, or bilingual Indonesian content.
compatibility: Works with Agent Skills-compatible hosts and the Craftrig MCP server.
---

# Content Writing & UX Copywriting (Bahasa Indonesia — EYD V)

## Prinsip Inti
Tulis konten Bahasa Indonesia yang **jernih, alami, ringkas, dan berpusat pada manfaat pengguna** (selaras EYD Edisi V & WCAG 2.2 *Plain Language*). Tolak terjemahan kaku dari Bahasa Inggris, klise AI, dan jargon teknis visual pada teks antarmuka.

---

## 1. Aturan Keras: Nol Kata & Kalimat "3D" di Konten UI
**DILARANG KERAS** menuliskan kata, frasa, atau kalimat yang memuat `3D`, `3-D`, `tiga dimensi`, `3 dimensi`, `pengalaman 3D`, `dunia 3D`, `visual 3D`, `showroom 3D`, `interaktif 3D`, `WebGL`, atau `Three.js` pada seluruh teks yang dibaca pengguna (*headline*, subjudul, kartu fitur, badge, tombol CTA, menu navigasi, tooltip, *alt text*, meta SEO, maupun footer).

> Aturan ini diverifikasi otomatis oleh `localhost_audit_visual_a11y` (`forbid3DCopy: true`) dan memblokir kelulusan quality gate jika dilanggar.

**Resep Pengganti Positif (fokus pada produk, bahan, fitur, dan hasil nyata):**
- Fokuskan judul & subjudul pada **nilai produk atau tindakan pengguna**, bukan teknologi render di baliknya.
- Contoh pola yang tepat:
  - *"Inspeksi tekstur bahan dan detail jahitan dari setiap sudut."*
  - *"Pratinjau produk interaktif dengan pencahayaan realistis."*
  - *"Atur tata letak ruang dan lihat hasilnya secara langsung."*

---

## 2. Kaidah Bahasa Indonesia Alami (Selaras EYD Edisi V)
1. **Ragam Semi-Formal & Kalimat Aktif:** Gunakan kalimat langsung dan aktif. Untuk instruksi singkat UI, hilangkan kata ganti bila terdengar lebih luwes (*"Masukkan kata sandi untuk masuk"*, bukan *"Silakan masukkan sandi Anda guna melanjutkan autentikasi"*).
2. **Konsistensi Sapaan:** Tetapkan satu register per produk (`Anda` untuk enterprise/B2B/keuangan, `kamu` untuk konsumen/edukasi/lifestyle) dan jaga konsistensinya di seluruh halaman.
3. **Ketepatan Kata Depan & Awalan (EYD V):**
   - Kata depan tempat dipisah: `di halaman`, `di keranjang`, `ke beranda`, `dari katalog`.
   - Awalan kata kerja pasif dirangkai: `disimpan`, `dipilih`, `dikirim`, `diperbarui`.
4. **Padanan Baku yang Lazim Dipahami:** Prioritaskan `Masuk`, `Daftar`, `Keluar`, `Unduh`, `Unggah`, `Tautan`, `Kata sandi`, `Keranjang`, `Cari`, `Filter`. Pertahankan istilah asing hanya bila belum ada padanan lazim di domain produk (misalnya `API`, `Webhook`, `Email`, `Dashboard` bila memang standar audiens).
5. **Format Lokal Indonesia:**
   - Mata uang Rupiah **tanpa spasi** setelah `Rp` dan titik sebagai pemisah ribuan: `Rp149.000`, `Rp2.500.000`.
   - Tanggal lengkap untuk aksesibilitas pembaca layar: `17 Agustus 2026` (hindari format ambigu `08/12/26`).

---

## 3. Firewall Klise AI, Terjemahan Kaku & Placeholder
- **Pensiunkan frasa klise AI:** Hindari *"Di era digital yang serba cepat ini..."*, *"merupakan bukti nyata..."*, *"menyelami lebih dalam..."*, *"mahakarya digital..."*, *"solusi revolusioner..."*, *"gerbang menuju masa depan..."*.
- **Hindari terjemahan literal Inggris:** Jangan terjemahkan *"Take your workflow to the next level"* menjadi *"Bawa alur kerja Anda ke tingkat selanjutnya"*; tulis manfaat konkretnya (*"Selesaikan persetujuan dokumen dalam dua langkah"*).
- **Nol Placeholder:** Dilarang menyisakan `Lorem ipsum`, `TBD`, `TODO`, atau nama/angka palsu yang tidak kontekstual.

---

## 4. Microcopy Aksesibel (WCAG 2.2 Plain Language)
- **Label Tombol & Tautan Spesifik:** Gunakan kata kerja + objek (*"Simpan perubahan"*, *"Unduh faktur"*, *"Lihat detail pesanan"*). Hindari *"Klik di sini"*, *"Kirim"*, atau *"Baca selengkapnya"* tanpa konteks.
- **Pesan Error Empatik & Solutif (WCAG 3.3.1 / 3.3.3):** Nyatakan **apa yang terjadi + cara memperbaikinya** dalam 1–2 kalimat singkat (*"Format email belum sesuai. Gunakan format seperti nama@perusahaan.id."*).
- **Bebas Ketergantungan Sensorik (WCAG 1.4.1):** Jangan menulis *"Klik tombol hijau di kanan atas"*; sebut nama kontrolnya (*"Pilih tombol Simpan perubahan"*).

---

## 5. Paritas Bilingual (Saat Mendampingi `content-writing-en`)
Lakukan *transcreation* (menjaga maksud, manfaat, nada, dan alur error yang setara) — jangan menerjemahkan struktur kalimat Inggris kata demi kata. Pastikan panjang teks tombol/navigasi Indonesia tidak memecah layout mobile (`320px`).

---

## Referensi On-Demand (Progressive Disclosure)
Baca [eyd-v-and-microcopy-bank.md](references/eyd-v-and-microcopy-bank.md) **hanya saat** Anda membutuhkan kamus padanan EYD V lengkap, tabel transformasi klise AI → copy natural, atau template *empty state*, *error state*, dan *confirmation dialog*.
