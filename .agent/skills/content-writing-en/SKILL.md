---
name: content-writing-en
description: Use when writing, auditing, or localizing English UI copy, landing pages, product descriptions, microcopy, error messages, empty states, or bilingual English content.
compatibility: Works with Agent Skills-compatible hosts and the Craftrig MCP server.
---

# Content Writing & UX Copywriting (English — Plain Language & WCAG 2.2)

## Core Principle
Write English product copy and UI microcopy that is **crisp, scannable, benefit-driven, and human** (aligned with WCAG 2.2 Plain Language). Eliminate generic AI clichés, vague filler, and rendering-engine jargon from user-facing text.

---

## 1. Hard Rule: Zero "3D" Words or Sentences in UI Content
**NEVER** include `3D`, `3-D`, `three-dimensional`, `3D experience`, `3D world`, `3D showcase`, `explore in 3D`, `immersive 3D`, `WebGL`, or `Three.js` in any user-facing text (headlines, subheadings, feature cards, badges, CTA buttons, navigation links, tooltips, alt text, SEO metadata, or footer copy).

> This rule is deterministically enforced by `localhost_audit_visual_a11y` (`forbid3DCopy: true`) and blocks quality-gate approval on any violation.

**Positive Replacement Recipe (lead with product craft, utility, or outcome):**
- Describe **what the user sees, feels, or accomplishes** rather than the underlying graphics technology.
- Clean patterns:
  - *"Inspect every seam, fabric weave, and finish from every angle."*
  - *"Preview finishes and lighting live before placing your order."*
  - *"Configure layouts and verify room proportions in real time."*

---

## 2. Crisp, Benefit-Driven English Copywriting
1. **Front-Load Value:** Lead headings and list items with the concrete outcome or action (*"Track p99 latency in real time"*, not *"Our advanced engine lets you..."*).
2. **Active Voice & Sentence Case:** Use active verbs and consistent sentence case across headings, tabs, buttons, and labels (*"Save changes"*, *"Payment methods"*).
3. **Specificity Over Superlatives:** Replace empty adjectives (*"revolutionary"*, *"world-class"*, *"cutting-edge"*) with verifiable facts, materials, timings, or workflows (*"Deploys in 14 seconds"*, *"320 gsm brushed twill"*).
4. **Concise Scan Budget:** Keep hero headlines to 4–9 words, subheadings to 1–2 short sentences, and button labels to 1–3 words.

---

## 3. AI-Slop & Placeholder Firewall
- **Retire overused AI clichés:** Never write *"In today's fast-paced digital world"*, *"Delve into"*, *"Tapestry of"*, *"Supercharge your"*, *"Unleash your"*, *"Elevate your ... experience"*, *"Testament to"*, *"Seamless synergy"*, or *"Game-changing"*.
- **Zero Placeholders:** Never ship `Lorem ipsum`, `TBD`, `TODO:`, or generic dummy names/metrics.

---

## 4. Accessible UX Microcopy (WCAG 2.2)
- **Descriptive Action Labels (WCAG 2.4.4):** Use verb + noun (*"Download receipt"*, *"Create workspace"*, *"Read shipping policy"*). Never use bare *"Click here"*, *"Submit"*, or standalone *"Read more"*.
- **Constructive Error Recovery (WCAG 3.3.1 / 3.3.3):** State **what went wrong + the exact fix** in plain English (*"Enter a valid email address, such as name@company.com."*).
- **Sensory-Independent Instructions (WCAG 1.4.1):** Never rely solely on color or position (*"Click the green button on the right"* → *"Select Save changes"*).
- **Unambiguous Dates & Numbers:** Use readable dates (*"August 17, 2026"*) and explicit currency formatting (`$49 / month`).

---

## 5. Bilingual Parity (When Paired with `content-writing-id`)
Transcreate for natural idiom in both languages while keeping functional intent, CTA clarity, and error recovery identical across EN and ID.

---

## On-Demand Reference (Progressive Disclosure)
Read [ux-microcopy-and-anti-slop-bank.md](references/ux-microcopy-and-anti-slop-bank.md) **only when** you need AI-slop rewrite tables, WCAG 2.2 microcopy templates (empty states, error recovery, destructive dialogs), or EN ↔ ID parity patterns.
