import type {
  BlueprintPresetId,
  InterviewMode,
  InterviewQuestion,
  InterviewSession
} from '../domain/blueprint.js';

export interface QuestionSpec extends InterviewQuestion {
  minMode: InterviewMode;
  condition?: (ctx: { session: InterviewSession; answerText: (id: string) => string }) => boolean;
}

export const MODE_RANK: Record<InterviewMode, number> = { quick: 1, standard: 2, deep: 3 };
export const COMPLETENESS_THRESHOLD: Record<InterviewMode, number> = { quick: 60, standard: 78, deep: 88 };

export const PRESET_SIGNALS: Array<{
  id: BlueprintPresetId;
  pattern: RegExp;
  defaultFeatures: string[];
  defaultRoutes: string[];
}> = [
  {
    id: 'ecommerce',
    pattern: /toko|e-?commerce|shop|store|produk|katalog|checkout|keranjang|cart|jual/i,
    defaultFeatures: ['Product Catalog & Filtering', 'Product Detail & Variants', 'Cart & Checkout Flow', 'Order & User Account'],
    defaultRoutes: ['/', '/products', '/products/[id]', '/cart', '/checkout']
  },
  {
    id: '3d-showroom',
    pattern: /3d|showroom|three\.?js|webgl|atelier|virtual try|configurator/i,
    defaultFeatures: ['Interactive 3D Showroom & Orbit Controls', 'Material / Color Variant Selector', 'Catalog & Specification Drawer'],
    defaultRoutes: ['/', '/showroom', '/catalog']
  },
  {
    id: 'saas-dashboard',
    pattern: /saas|dashboard|admin|crm|analytics|workspace|billing|team/i,
    defaultFeatures: ['Authentication & Workspace Switcher', 'Analytics Dashboard & KPIs', 'Core CRUD Management', 'Settings & Billing'],
    defaultRoutes: ['/', '/login', '/dashboard', '/settings']
  },
  {
    id: 'portfolio',
    pattern: /portfolio|portofolio|personal site|cv|resume|studio showcase/i,
    defaultFeatures: ['Hero & Identity Statement', 'Selected Works & Case Studies', 'About, Capabilities & Contact'],
    defaultRoutes: ['/', '/projects', '/about', '/contact']
  },
  {
    id: 'landing',
    pattern: /landing|company profile|profil perusahaan|launch page|waitlist/i,
    defaultFeatures: ['Hero Value Proposition', 'Features & Social Proof', 'Pricing / CTA & Lead Capture'],
    defaultRoutes: ['/']
  },
  {
    id: 'fullstack-app',
    pattern: /aplikasi|app|platform|portal|sistem|management/i,
    defaultFeatures: ['Authentication & User Roles', 'Core Domain Workflows', 'Data Persistence & API'],
    defaultRoutes: ['/', '/login', '/app']
  }
];

export function hasYesSignal(text: string): boolean {
  return /\b(ya|yes|perlu|butuh|pakai|use|include|enable|ada|true|three|3d|api|database|auth|login|payment|motion|animasi)\b/i.test(text) &&
    !/\b(tidak|no|tanpa|skip|none|belum perlu|statis saja)\b/i.test(text);
}

export const QUESTION_BANK: readonly QuestionSpec[] = [
  // 1. Goal & Audience
  {
    id: 'goal.audience',
    dimension: 'goal',
    minMode: 'quick',
    question: 'Siapa target pengguna utama dan hasil bisnis/produk terpenting yang ingin dicapai?',
    options: [
      '(Rekomendasi) End-user / konsumen umum dengan fokus konversi & UX cepat',
      'Klien B2B / profesional dengan fokus kredibilitas & detail data',
      'Tim internal / operasional dengan fokus produktivitas & kecepatan kerja'
    ],
    multiSelect: false,
    recommendedDefault: 'End-user / konsumen umum dengan fokus konversi & UX cepat',
    why: 'Menentukan hierarki informasi, tone copy, dan prioritas fitur antar-phase.',
    required: true,
    unlocks: ['scope.features']
  },
  // 2. Scope & Features (MoSCoW)
  {
    id: 'scope.features',
    dimension: 'scope',
    minMode: 'quick',
    question: 'Fitur inti (Must-Have) apa saja yang WAJIB selesai di semua phase (bukan hanya halaman depan)?',
    options: [
      '(Rekomendasi) Semua fitur inti sesuai jenis aplikasi (Fondasi -> Fitur Utama -> Alur Transaksi/Interaksi -> QA)',
      'MVP ramping: halaman utama + 1-2 alur fitur inti saja',
      'Full production: semua modul termasuk admin, manajemen data, dan polish lengkap'
    ],
    multiSelect: false,
    recommendedDefault: 'Semua fitur inti sesuai jenis aplikasi (Fondasi -> Fitur Utama -> Alur Transaksi/Interaksi -> QA)',
    why: 'Menjadi dasar penyusunan Multi-Phase DAG agar seluruh phase dikerjakan tuntas.',
    required: true,
    unlocks: ['pages.routes', 'scope.nongoals']
  },
  {
    id: 'scope.nongoals',
    dimension: 'scope',
    minMode: 'deep',
    question: 'Ada fitur yang secara eksplisit TIDAK termasuk (Non-Goals / Out of Scope) untuk versi ini?',
    options: [
      '(Rekomendasi) Tidak termasuk deployment otomatis produksi, native mobile app, dan multi-region infra',
      'Tidak termasuk CMS/Admin panel untuk versi pertama',
      'Tidak ada pengecualian khusus selain non-deployment otomatis'
    ],
    multiSelect: false,
    recommendedDefault: 'Tidak termasuk deployment otomatis produksi, native mobile app, dan multi-region infra',
    why: 'Mencegah scope creep dan membatasi pemanggilan skill yang tidak relevan.',
    required: false
  },
  // 3. Pages & User Journey
  {
    id: 'pages.routes',
    dimension: 'pages',
    minMode: 'quick',
    question: 'Halaman / route utama dan alur pengguna apa saja yang harus dibangun?',
    options: [
      '(Rekomendasi) Multi-halaman penuh sesuai preset aplikasi (Landing + Katalog/Fitur + Detail + Alur Utama)',
      'Single-page / landing terstruktur dengan section lengkap',
      'Dashboard multi-view dengan sidebar navigasi & halaman pengaturan'
    ],
    multiSelect: false,
    recommendedDefault: 'Multi-halaman penuh sesuai preset aplikasi (Landing + Katalog/Fitur + Detail + Alur Utama)',
    why: 'Menentukan daftar route untuk phase frontend dan matriks inspeksi Playwright.',
    required: true,
    unlocks: ['pages.edge_states']
  },
  {
    id: 'pages.edge_states',
    dimension: 'pages',
    minMode: 'deep',
    question: 'Bagaimana penanganan state kosong (empty state), loading, dan error di halaman utama?',
    options: [
      '(Rekomendasi) Skeleton loading + empty state informatif dengan CTA + error boundary/retry yang ramah',
      'Spinner loading sederhana + pesan teks error standar'
    ],
    multiSelect: false,
    recommendedDefault: 'Skeleton loading + empty state informatif dengan CTA + error boundary/retry yang ramah',
    why: 'Menghindari UI rusak saat data kosong atau request gagal.',
    required: false
  },
  // 4. Data, Backend & Auth
  {
    id: 'data_backend.architecture',
    dimension: 'data_backend',
    minMode: 'quick',
    question: 'Apakah proyek ini membutuhkan backend API, database, atau autentikasi pengguna?',
    options: [
      '(Rekomendasi) Frontend saja / data statis & mock terstruktur (tanpa backend/DB)',
      'Fullstack dengan REST/Route API + Database (Prisma/SQLite/PostgreSQL)',
      'Fullstack lengkap dengan API + Database + Autentikasi & Role (RBAC)'
    ],
    multiSelect: false,
    recommendedDefault: 'Frontend saja / data statis & mock terstruktur (tanpa backend/DB)',
    why: 'Mengontrol apakah skill backend-implementation, data, dan security-review diaktifkan atau dilewati (hemat token).',
    required: true,
    unlocks: ['data_backend.entities', 'integrations.external']
  },
  {
    id: 'data_backend.entities',
    dimension: 'data_backend',
    minMode: 'standard',
    condition: ({ answerText }) => hasYesSignal(answerText('data_backend.architecture')),
    question: 'Entitas data utama dan aturan autentikasi/izin apa yang dibutuhkan?',
    options: [
      '(Rekomendasi) User + entitas domain utama dengan validasi schema (Zod) dan session/JWT aman',
      'Multi-role (Admin & Customer/Member) dengan proteksi route dan audit log'
    ],
    multiSelect: false,
    recommendedDefault: 'User + entitas domain utama dengan validasi schema (Zod) dan session/JWT aman',
    why: 'Menentukan schema database, kontrak API, dan phase keamanan.',
    required: true
  },
  // 5. Design Direction & Theme
  {
    id: 'design.theme',
    dimension: 'design',
    minMode: 'quick',
    question: 'Mode tema (color scheme) apa yang diinginkan?',
    options: [
      '(Rekomendasi) Light + Dark fleksibel mengikuti sistem dengan toggle manual',
      'Light mode saja (clean editorial)',
      'Dark mode saja (cinematic / luxury showcase)'
    ],
    multiSelect: false,
    recommendedDefault: 'Light + Dark fleksibel mengikuti sistem dengan toggle manual',
    why: 'Menentukan token warna semantic (`light-dark()`) dan apakah audit kontras dijalankan di 1 atau 2 tema.',
    required: true,
    unlocks: ['design.direction']
  },
  {
    id: 'design.direction',
    dimension: 'design',
    minMode: 'standard',
    question: 'Pilih arah visual (design direction) yang paling cocok dengan brand kamu:',
    options: [
      '(Rekomendasi) Editorial Minimal — tipografi tajam, ruang napas lega, aksen hangat/netral',
      'Luxury Atelier / Cinematic — kontras kaya, material halus, fokus visual produk',
      'Modern SaaS / Swiss Grid — bento layout rapi, hirarki data jelas, high-craft'
    ],
    multiSelect: false,
    recommendedDefault: 'Editorial Minimal — tipografi tajam, ruang napas lega, aksen hangat/netral',
    why: 'Menghindari tampilan template AI generik dan mengunci kontrak desain sejak Phase 0.',
    required: true
  },
  // 6. 3D & Motion (Conditional / Token-Saving Gate!)
  {
    id: 'threejs_motion.need',
    dimension: 'threejs_motion',
    minMode: 'quick',
    question: 'Apakah membutuhkan visual 3D/Three.js atau animasi/motion khusus?',
    options: [
      '(Rekomendasi) Tidak perlu 3D; cukup micro-interaction CSS halus (hemat token & performa tinggi)',
      'Animasi / Motion kaya (scroll reveal, transisi interaktif), tanpa 3D',
      'Ya, butuh 3D WebGL / Three.js interaktif (showroom / objek 3D detail + PBR)'
    ],
    multiSelect: false,
    recommendedDefault: 'Tidak perlu 3D; cukup micro-interaction CSS halus (hemat token & performa tinggi)',
    why: 'Jika tidak butuh 3D/motion, skill threejs-shaders & motion-animation dilewati sepenuhnya.',
    required: true,
    unlocks: ['threejs_motion.detail']
  },
  {
    id: 'threejs_motion.detail',
    dimension: 'threejs_motion',
    minMode: 'standard',
    condition: ({ answerText }) => {
      const a = answerText('threejs_motion.need');
      return !/tidak perlu 3d|tanpa 3d|no 3d/i.test(a) && /3d|three|webgl|showroom/i.test(a);
    },
    question: 'Untuk bagian 3D Three.js, tingkat detail dan fallback perangkat seperti apa yang diharapkan?',
    options: [
      '(Rekomendasi) Multi-part sculpted PBR + RoomEnvironment IBL + seam detail + fallback 2D/low-tier GPU',
      'Model ringan interaktif (orbit + zoom) dengan prioritas FPS 60 di mobile'
    ],
    multiSelect: false,
    recommendedDefault: 'Multi-part sculpted PBR + RoomEnvironment IBL + seam detail + fallback 2D/low-tier GPU',
    why: 'Mengunci standar kualitas 3D dan kriteria audit WebGL sejak awal.',
    required: true
  },
  // 7. E-commerce specific adaptive branch
  {
    id: 'integrations.ecommerce',
    dimension: 'integrations',
    minMode: 'standard',
    condition: ({ session, answerText }) =>
      session.preset === 'ecommerce' || /toko|e-?commerce|checkout|payment|cart/i.test(`${session.initialIdea} ${answerText('scope.features')}`),
    question: 'Untuk alur belanja / e-commerce, cakupan pembayaran dan stok seperti apa?',
    options: [
      '(Rekomendasi) Cart + Checkout lengkap dengan simulasi/sandbox payment gateway & validasi stok lokal',
      'Integrasi payment gateway nyata (Stripe / Midtrans) dengan webhook terverifikasi',
      'Katalog & keranjang dengan checkout via WhatsApp / inquiry form'
    ],
    multiSelect: false,
    recommendedDefault: 'Cart + Checkout lengkap dengan simulasi/sandbox payment gateway & validasi stok lokal',
    why: 'Menentukan phase checkout, kontrak API pembayaran, dan level audit keamanan.',
    required: true
  },
  // 8. Responsive & Device Targets
  {
    id: 'responsive.targets',
    dimension: 'responsive',
    minMode: 'deep',
    question: 'Prioritas perangkat dan kebutuhan sentuh (touch) utama?',
    options: [
      '(Rekomendasi) Mobile-first penuh (320px–1920px+, target sentuh >= 44px, zero horizontal overflow)',
      'Desktop-first (dashboard/workspace) dengan dukungan tablet & mobile yang tetap rapi'
    ],
    multiSelect: false,
    recommendedDefault: 'Mobile-first penuh (320px–1920px+, target sentuh >= 44px, zero horizontal overflow)',
    why: 'Mengatur matriks viewport Playwright saat verifikasi otomatis.',
    required: false
  },
  // 9. Accessibility
  {
    id: 'accessibility.standard',
    dimension: 'accessibility',
    minMode: 'deep',
    question: 'Standar aksesibilitas dan kontras warna yang diterapkan?',
    options: [
      '(Rekomendasi) WCAG 2.2 AA (kontras >= 4.5:1 teks normal, navigasi keyboard, focus ring jelas, prefers-reduced-motion)',
      'WCAG 2.2 AAA (kontras tinggi >= 7:1 untuk teks utama)'
    ],
    multiSelect: false,
    recommendedDefault: 'WCAG 2.2 AA (kontras >= 4.5:1 teks normal, navigasi keyboard, focus ring jelas, prefers-reduced-motion)',
    why: 'Menjadi ambang gate otomatis pada `localhost_audit_visual_a11y`.',
    required: false
  },
  // 10. Performance
  {
    id: 'performance.budget',
    dimension: 'performance',
    minMode: 'deep',
    question: 'Target performa & Core Web Vitals yang dijadikan acuan?',
    options: [
      '(Rekomendasi) LCP <= 2.5s, CLS <= 0.1, zero console/network error, JS bundle efisien',
      'Ketat: LCP <= 1.8s, CLS <= 0.05, animasi stabil 60 FPS'
    ],
    multiSelect: false,
    recommendedDefault: 'LCP <= 2.5s, CLS <= 0.1, zero console/network error, JS bundle efisien',
    why: 'Mengubah target "cepat" menjadi metrik terukur untuk gate performa.',
    required: false
  },
  // 11. Content & Language
  {
    id: 'content.language',
    dimension: 'content',
    minMode: 'deep',
    question: 'Bahasa konten UI dan kebutuhan i18n?',
    options: [
      '(Rekomendasi) Bahasa Indonesia alami & profesional (1 bahasa)',
      'Bahasa Inggris profesional (1 bahasa)',
      'Bilingual (Indonesia + Inggris dengan language switcher)'
    ],
    multiSelect: false,
    recommendedDefault: 'Bahasa Indonesia alami & profesional (1 bahasa)',
    why: 'Menghindari teks placeholder campur aduk dan menentukan apakah perlu arsitektur i18n.',
    required: false
  },
  // 12. Integrations & Security Policy (conditional when backend/payments/auth)
  {
    id: 'integrations.external',
    dimension: 'integrations',
    minMode: 'deep',
    condition: ({ answerText }) => hasYesSignal(answerText('data_backend.architecture')) || /payment|stripe|midtrans/i.test(answerText('integrations.ecommerce')),
    question: 'Integrasi eksternal dan kebijakan keamanan data (env secrets, sanitasi input, rate limit)?',
    options: [
      '(Rekomendasi) Validasi Zod di semua boundary, secret hanya via .env (tidak di repo), proteksi XSS/CSRF/SQLi',
      'Standar keamanan + integrasi email/analytics pihak ketiga dengan consent'
    ],
    multiSelect: false,
    recommendedDefault: 'Validasi Zod di semua boundary, secret hanya via .env (tidak di repo), proteksi XSS/CSRF/SQLi',
    why: 'Mengunci acceptance criteria keamanan sebelum kode backend ditulis.',
    required: false
  },
  // 13. Acceptance Criteria / Definition of Done
  {
    id: 'acceptance.dod',
    dimension: 'acceptance',
    minMode: 'standard',
    question: 'Kriteria selesai (Definition of Done) apa yang wajib dipenuhi sebelum proyek dinyatakan tuntas?',
    options: [
      '(Rekomendasi) Semua phase lulus build/typecheck, zero error console, audit responsive & kontras light/dark PASS, semua REQ punya evidence',
      'Semua di atas + unit/integration test lulus untuk setiap fitur inti'
    ],
    multiSelect: false,
    recommendedDefault: 'Semua phase lulus build/typecheck, zero error console, audit responsive & kontras light/dark PASS, semua REQ punya evidence',
    why: 'Menjadi kontrak akhir quality gate Craftrig.',
    required: true
  },
  // 14. Autonomy Preference
  {
    id: 'autonomy.mode',
    dimension: 'autonomy',
    minMode: 'quick',
    question: 'Mode eksekusi autopilot setelah blueprint disetujui?',
    options: [
      '(Rekomendasi) Full-Auto — kerjakan semua phase sampai selesai & lulus QA tanpa berhenti (deploy tetap minta izin)',
      'Phase-Gate — berhenti sebentar di akhir setiap phase untuk review sebelum lanjut phase berikutnya'
    ],
    multiSelect: false,
    recommendedDefault: 'Full-Auto — kerjakan semua phase sampai selesai & lulus QA tanpa berhenti (deploy tetap minta izin)',
    why: 'Menentukan perilaku loop `craftrig_autopilot_next` antar-phase.',
    required: true
  }
];
