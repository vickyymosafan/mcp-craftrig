import type { BrowserContext, Page } from 'playwright';
import type { CoreWebVitalsMetrics, KeyboardFocusIssue } from '../../domain/ports.js';

export const CWV_MAX_GOOD_LCP_MS = 2500;
export const CWV_MAX_GOOD_CLS = 0.1;

export const HYDRATION_WARNING_PATTERN =
  /Hydration failed|Text content did not match|did not match\.\s*Server:|There was an error while hydrating|Hydration completed but contains mismatches|Minified React error #(?:418|423|425)/i;

const CWV_INIT_SCRIPT = () => {
  const globalAny = window as unknown as Record<string, unknown>;
  const state = {
    lcpMs: null as number | null,
    clsScore: 0,
    hasClsObserver: false,
    longTaskCount: 0,
    maxLongTaskMs: 0
  };
  globalAny.__craftrigCwv = state;

  if (typeof PerformanceObserver === 'undefined') return;
  try {
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        state.lcpMs = Math.round(entry.startTime);
      }
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {
    // Unsupported observer type
  }
  try {
    new PerformanceObserver(list => {
      state.hasClsObserver = true;
      for (const entry of list.getEntries() as Array<PerformanceEntry & { value?: number; hadRecentInput?: boolean }>) {
        if (!entry.hadRecentInput && typeof entry.value === 'number') {
          state.clsScore += entry.value;
        }
      }
    }).observe({ type: 'layout-shift', buffered: true });
    state.hasClsObserver = true;
  } catch {
    // Unsupported observer type
  }
  try {
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        state.longTaskCount += 1;
        state.maxLongTaskMs = Math.max(state.maxLongTaskMs, Math.round(entry.duration));
      }
    }).observe({ type: 'longtask', buffered: true });
  } catch {
    // Unsupported observer type
  }
};

export async function installCwvTracker(context: BrowserContext): Promise<void> {
  await context.addInitScript(CWV_INIT_SCRIPT);
}

export async function collectCwvMetrics(page: Page): Promise<CoreWebVitalsMetrics> {
  return page
    .evaluate(async () => {
      // Allow pending paint & layout-shift observer callbacks to flush
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const raw = (window as unknown as Record<string, unknown>).__craftrigCwv as
        | { lcpMs: number | null; clsScore: number; hasClsObserver: boolean; longTaskCount: number; maxLongTaskMs: number }
        | undefined;

      let ttfbMs: number | null = null;
      try {
        const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
        if (nav && Number.isFinite(nav.responseStart) && nav.responseStart >= 0) {
          ttfbMs = Math.round(nav.responseStart);
        }
      } catch {
        ttfbMs = null;
      }

      const clsScore = raw?.hasClsObserver ? Math.round(raw.clsScore * 10000) / 10000 : null;
      return {
        lcpMs: raw?.lcpMs ?? null,
        clsScore,
        ttfbMs,
        longTaskCount: raw?.longTaskCount ?? 0,
        maxLongTaskMs: raw?.maxLongTaskMs ?? 0
      };
    })
    .catch(() => ({
      lcpMs: null,
      clsScore: null,
      ttfbMs: null,
      longTaskCount: 0,
      maxLongTaskMs: 0
    }));
}

export async function auditKeyboardFocusNavigation(page: Page, maxTabs = 15): Promise<KeyboardFocusIssue[]> {
  const interactiveCount = await page
    .evaluate(() => {
      const selector =
        'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
      const nodes = Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(el => {
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0.01 && r.width > 0 && r.height > 0 && !el.closest('[aria-hidden="true"], [inert]');
      });

      const active = document.activeElement as HTMLElement | null;
      if (active && active !== document.body) active.blur();

      const baseline = new WeakMap<
        Element,
        { outlineStyle: string; outlineWidth: string; boxShadow: string; borderColor: string; backgroundColor: string; textDecorationLine: string }
      >();
      for (const el of nodes) {
        const s = getComputedStyle(el);
        baseline.set(el, {
          outlineStyle: s.outlineStyle,
          outlineWidth: s.outlineWidth,
          boxShadow: s.boxShadow,
          borderColor: s.borderColor,
          backgroundColor: s.backgroundColor,
          textDecorationLine: s.textDecorationLine
        });
      }
      (window as unknown as Record<string, unknown>).__craftrigKbBase = baseline;
      return nodes.length;
    })
    .catch(() => 0);

  if (interactiveCount === 0) return [];

  const issues: KeyboardFocusIssue[] = [];
  const reportedKeys = new Set<string>();
  const steps = Math.min(maxTabs, Math.max(interactiveCount + 2, 4));

  let previousId = '';
  let consecutiveSame = 0;

  try {
    for (let step = 0; step < steps; step++) {
      await page.keyboard.press('Tab');
      const probe = await page
        .evaluate(() => {
          const el = document.activeElement as HTMLElement | null;
          if (!el || el === document.body || el === document.documentElement) {
            return { isDocument: true as const };
          }
          const describe = (node: Element) =>
            node.tagName.toLowerCase() +
            (node.id ? `#${node.id}` : '') +
            (node.classList.length ? `.${Array.from(node.classList).slice(0, 2).join('.')}` : '');

          const selector = describe(el);
          const rect = el.getBoundingClientRect();
          const identity = `${selector}@${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`;
          const s = getComputedStyle(el);
          const baselineMap = (window as unknown as Record<string, unknown>).__craftrigKbBase as
            | WeakMap<Element, { outlineStyle: string; outlineWidth: string; boxShadow: string; borderColor: string; backgroundColor: string; textDecorationLine: string }>
            | undefined;
          const base = baselineMap?.get(el);

          const hasOutline = s.outlineStyle !== 'none' && (parseFloat(s.outlineWidth) || 0) >= 1;
          const boxShadowChanged = s.boxShadow !== 'none' && (!base || s.boxShadow !== base.boxShadow);
          const borderChanged = Boolean(base && s.borderColor !== base.borderColor);
          const bgChanged = Boolean(base && s.backgroundColor !== base.backgroundColor);
          const decoChanged = Boolean(base && s.textDecorationLine !== base.textDecorationLine);
          const matchesFocusVisible = el.matches(':focus-visible');
          const missingFocusRing =
            matchesFocusVisible && !hasOutline && !boxShadowChanged && !borderChanged && !bgChanged && !decoChanged;

          let obscuredBy: string | null = null;
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          if (rect.width > 1 && rect.height > 1 && cx >= 0 && cy >= 0 && cx <= window.innerWidth && cy <= window.innerHeight) {
            const hit = document.elementFromPoint(cx, cy);
            if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
              obscuredBy = describe(hit);
            }
          }

          return {
            isDocument: false as const,
            selector,
            identity,
            missingFocusRing,
            obscuredBy
          };
        })
        .catch(() => ({ isDocument: true as const }));

      if (probe.isDocument) {
        previousId = '';
        consecutiveSame = 0;
        continue;
      }

      if (probe.identity === previousId) {
        consecutiveSame += 1;
        if (consecutiveSame >= 2 && interactiveCount >= 2) {
          const key = `trap:${probe.selector}`;
          if (!reportedKeys.has(key)) {
            reportedKeys.add(key);
            issues.push({
              selector: probe.selector,
              kind: 'keyboard-trap',
              detail: `Keyboard focus remained trapped on "${probe.selector}" across consecutive Tab presses (WCAG 2.1.2).`
            });
          }
          break;
        }
      } else {
        previousId = probe.identity;
        consecutiveSame = 0;
      }

      if (probe.missingFocusRing && issues.length < 20) {
        const key = `ring:${probe.identity}`;
        if (!reportedKeys.has(key)) {
          reportedKeys.add(key);
          issues.push({
            selector: probe.selector,
            kind: 'missing-focus-ring',
            detail: `Interactive element "${probe.selector}" received keyboard focus (:focus-visible) without a visible focus indicator (outline: none and no box-shadow/border/background change, WCAG 2.4.7).`
          });
        }
      }

      if (probe.obscuredBy && issues.length < 20) {
        const key = `obscured:${probe.identity}`;
        if (!reportedKeys.has(key)) {
          reportedKeys.add(key);
          issues.push({
            selector: probe.selector,
            kind: 'focus-obscured',
            detail: `Keyboard-focused element "${probe.selector}" is obscured by "${probe.obscuredBy}" (WCAG 2.4.11).`
          });
        }
      }
    }
  } finally {
    await page
      .evaluate(() => {
        delete (window as unknown as Record<string, unknown>).__craftrigKbBase;
        const active = document.activeElement as HTMLElement | null;
        if (active && active !== document.body) active.blur();
      })
      .catch(() => undefined);
  }

  return issues;
}
