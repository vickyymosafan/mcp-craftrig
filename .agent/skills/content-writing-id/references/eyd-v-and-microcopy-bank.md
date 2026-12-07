# Bank Referensi UX Writing Bahasa Indonesia (EYD V & Anti-Slop)

Muat file ini hanya ketika menyusun pustaka microcopy, meninjau kepatuhan EYD V, atau merevisi kalimat yang terdengar seperti terjemahan kaku / klise AI.

## 1. Kamus Padanan Istilah UI (EYD V)

| Istilah Asing | Padanan UI Rekomendasi | Catatan Penggunaan |
| :--- | :--- | :--- |
| Sign in / Log in | **Masuk** | Gunakan konsisten di header, form, dan tombol |
| Sign up / Register | **Daftar** / **Buat akun** | Pilih satu istilah untuk seluruh aplikasi |
| Log out / Sign out | **Keluar** | Jelas dan ringkas |
| Password | **Kata sandi** | Gunakan *Ubah kata sandi*, *Lupa kata sandi?* |
| Download / Upload | **Unduh** / **Unggah** | Baku EYD V dan sudah sangat lazim |
| Link | **Tautan** | Contoh: *Salin tautan* |
| Save changes | **Simpan perubahan** | Lebih spesifik daripada *Simpan* atau *Kirim* |
| Cancel / Discard | **Batal** / **Buang perubahan** | Bedakan batal biasa vs membuang draf |
| Delete / Remove | **Hapus** / **Keluarkan** | *Hapus* untuk permanen, *Keluarkan* dari daftar/keranjang |
| Search / Filter | **Cari** / **Filter** | Sertakan objek di placeholder: *Cari produk atau merek...* |
| Settings | **Pengaturan** | Hindari campur *Setting* dan *Pengaturan* |
| Checkout | **Lanjut ke pembayaran** / **Checkout** | *Lanjut ke pembayaran* lebih inklusif untuk semua usia |
| Loading | **Memuat...** / **Menyiapkan data...** | Jelaskan proses nyata bila memakan > 1 detik |

---

## 2. Tabel Transformasi: Klise AI & Terjemahan Kaku → Copy Natural

| Pola Bermasalah (Hindari) | Penyebab | Perbaikan Natural & Spesifik |
| :--- | :--- | :--- |
| *"Di era digital yang serba cepat ini, bisnis Anda butuh solusi inovatif."* | Pembuka klise AI, kosong makna | *"Pantau stok dan pesanan dari semua cabang dalam satu layar."* |
| *"Membawa pengalaman belanja Anda ke tingkat selanjutnya."* | Terjemahan literal Inggris | *"Pilih ukuran, cek ketersediaan, dan selesaikan pesanan dalam hitungan detik."* |
| *"Merupakan bukti nyata dedikasi kami terhadap kualitas mahakarya."* | Hiperbola artifisial | *"Setiap jaket dijahit dengan katun twill 320 gsm dan melewati 12 titik pemeriksaan."* |
| *"Maaf, terjadi kesalahan sistem yang tidak terduga pada server kami."* | Kaku & tidak memberi solusi | *"Koneksi ke server terputus. Periksa jaringan internet, lalu coba lagi."* |
| *"Klik di sini untuk baca selengkapnya."* | Melanggar WCAG 2.4.4 (Link Purpose) | *"Baca panduan pengiriman dan pengembalian barang."* |
| *"Silakan mengisi formulir di bawah ini dengan data yang valid."* | Terlalu birokratis | *"Lengkapi nama dan email untuk menerima ringkasan pesanan."* |

---

## 3. Resep Pengganti Positif (Nol Jargon Teknis Visual di Konten)

Gunakan sudut pandang **manfaat produk, material, dan interaksi pengguna**:
- **E-Commerce / Fashion:** *"Putar tampilan produk untuk memeriksa potongan kerah, kancing, dan detail jahitan."*
- **Properti / Arsitektur:** *"Jelajahi denah ruangan, pencahayaan alami, dan proporsi furnitur secara menyeluruh."*
- **Otomotif / Produk Industri:** *"Bandingkan pilihan warna bodi, velg, dan kabin secara langsung sebelum memesan."*
- **SaaS / Analitik:** *"Pantau latensi p99, status klaster, dan anomali trafik secara real-time."*

---

## 4. Template Microcopy Siap-Adaptasi

### Empty State
- **Judul:** `Belum ada proyek tersimpan`
- **Deskripsi:** `Buat proyek pertama untuk mulai menyusun jadwal dan memantau progres tim.`
- **CTA:** `Buat proyek baru`

### Error Validasi Form (WCAG 3.3.1 & 3.3.3)
- **Email:** `Format email belum sesuai. Contoh: nama@perusahaan.id.`
- **Kata sandi:** `Gunakan minimal 8 karakter dengan kombinasi huruf dan angka.`
- **Jaringan:** `Perubahan belum tersimpan karena koneksi terputus. Coba simpan ulang.`

### Dialog Konfirmasi Destruktif
- **Judul:** `Hapus draf "Laporan Q4"?`
- **Deskripsi:** `Draf yang dihapus tidak dapat dipulihkan kembali.`
- **Aksi:** `Batal` (sekunder) | `Hapus draf` (destruktif spesifik)
