# English UX Microcopy & Anti-Slop Reference Bank

Load this file only when drafting full microcopy libraries, auditing AI clichés, or aligning EN ↔ ID bilingual parity.

## 1. AI-Slop & Hype → Crisp Product Copy Rewrites

| Weak / AI-Slop Copy (Avoid) | Issue | Crisp Human Replacement |
| :--- | :--- | :--- |
| *"In today's fast-paced digital world, unleash your team's full potential."* | Cliché opener + vague hype | *"Review pull requests and release notes in one shared timeline."* |
| *"Delve into a seamless tapestry of elevated commerce."* | Overused AI vocabulary | *"Compare fabric weights, fits, and sizing before you check out."* |
| *"Supercharge your workflow with our game-changing platform."* | Empty superlative | *"Cut weekly reporting time from three hours to five minutes."* |
| *"An unexpected system error has occurred. Please try again later."* | Robotic, unhelpful | *"We couldn't save your changes because the connection dropped. Reconnect and try again."* |
| *"Click here to learn more."* | Fails WCAG 2.4.4 (Link Purpose) | *"Read the API rate-limit guide."* |
| *"Submit"* | Vague CTA | *"Request demo"* / *"Create account"* / *"Publish post"* |

---

## 2. Positive Product-Focused Copy Patterns (Zero Rendering Jargon)

Lead with tangible craft, ergonomics, or measurable results:
- **Apparel / Physical Goods:** *"Rotate the product preview to inspect stitching, matte hardware, and tailored cuffs."*
- **Interior / Architecture:** *"Walk through floor plans, daylight angles, and room clearances before finalizing materials."*
- **Hardware / Industrial:** *"Inspect port placement, chassis tolerances, and finish options from every angle."*
- **Developer / SaaS Tools:** *"Inspect live request traces, p99 latency spikes, and failing routes without leaving your editor."*

---

## 3. WCAG 2.2 Microcopy Templates

### Empty State
- **Heading:** `No invoices yet`
- **Body:** `Create your first invoice to track due dates and payment status automatically.`
- **Primary CTA:** `Create invoice`

### Inline Form Validation (WCAG 3.3.1 & 3.3.3)
- **Email:** `Enter a valid email address, such as name@company.com.`
- **Password:** `Use at least 8 characters with one letter and one number.`
- **Required field:** `Enter a project name to continue.`

### Destructive Confirmation Dialog
- **Heading:** `Delete "Q4 Forecast"?`
- **Body:** `This removes the document permanently and cannot be undone.`
- **Actions:** `Cancel` (secondary) | `Delete document` (destructive, specific)

---

## 4. EN ↔ ID Bilingual Parity Check

| Surface | Natural English | Natural Indonesian (EYD V) |
| :--- | :--- | :--- |
| Primary Auth | `Sign in` / `Create account` | `Masuk` / `Buat akun` |
| Save CTA | `Save changes` | `Simpan perubahan` |
| Network Error | `Connection lost. Check your internet and try again.` | `Koneksi terputus. Periksa jaringan internet, lalu coba lagi.` |
| Cart Action | `Add to bag` | `Tambah ke keranjang` |
| Destructive CTA | `Delete project` | `Hapus proyek` |
