import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type {
  BrowserInspectorPort,
  ColorSchemeMode,
  InteractionScenarioInput,
  InteractionScenarioReport,
  ResponsiveInspectionInput,
  ResponsiveInspectionReport,
  ResponsiveViewportResult,
  ThemeToggleVerification,
  ViewportProfile,
  VisualA11yAuditInput,
  VisualA11yAuditReport,
  VisualA11yCaseResult
} from '../../domain/ports.js';
import { assertLocalhostUrl } from '../security/workspace-guard.js';
import { auditContentCopy } from '../../domain/content-copy-auditor.js';
import { writeFileAtomicIfChanged } from '../persistence/atomic-file-writer.js';
import { computeMetricsHash, saveContentAddressedBlob } from '../persistence/evidence-store.js';
import { evaluateDomVisualA11y, extractAxeFindings } from './visual-a11y-evaluator.js';
import { auditWebGLCanvases, installWebGLTracker, WEBGL_SHADER_WARNING_PATTERN } from './webgl-audit.js';
import {
  auditKeyboardFocusNavigation,
  collectCwvMetrics,
  CWV_MAX_GOOD_CLS,
  CWV_MAX_GOOD_LCP_MS,
  HYDRATION_WARNING_PATTERN,
  installCwvTracker
} from './cwv-and-keyboard-audit.js';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

async function captureLeanScreenshot(
  page: { screenshot(options: { type: 'jpeg'; quality: number; fullPage: boolean; animations?: 'disabled' | 'allow' }): Promise<Buffer> },
  evidenceDirectory: string,
  disableAnimations = true
): Promise<{ path: string; bytes: number } | null> {
  try {
    const buffer = await page.screenshot({
      type: 'jpeg',
      quality: 70,
      fullPage: true,
      ...(disableAnimations ? { animations: 'disabled' as const } : {})
    });
    const saved = await saveContentAddressedBlob(evidenceDirectory, buffer, '.jpg');
    return { path: saved.path, bytes: saved.bytes };
  } catch {
    return null;
  }
}

async function installLoopbackGuard(
  context: import('playwright').BrowserContext,
  baseOrigin: string
): Promise<void> {
  await context.route('**/*', async routeRequest => {
    if (!routeRequest.request().isNavigationRequest()) {
      await routeRequest.continue();
      return;
    }
    try {
      const target = new URL(routeRequest.request().url());
      if (!LOOPBACK_HOSTS.has(target.hostname) || target.origin !== baseOrigin) {
        await routeRequest.abort('blockedbyclient');
        return;
      }
      await routeRequest.continue();
    } catch {
      await routeRequest.abort('blockedbyclient');
    }
  });
}

async function collectCdpMetrics(
  context: import('playwright').BrowserContext,
  page: import('playwright').Page
): Promise<ResponsiveViewportResult['cdpMetrics']> {
  try {
    const cdp = await context.newCDPSession(page);
    try {
      await cdp.send('Performance.enable').catch(() => {});
      const perfData = await cdp.send('Performance.getMetrics').catch(() => null);
      if (!perfData?.metrics) return null;
      const m = new Map(perfData.metrics.map(x => [x.name, x.value]));
      return {
        jsHeapUsedSize: m.get('JSHeapUsedSize'),
        jsHeapTotalSize: m.get('JSHeapTotalSize'),
        nodes: m.get('Nodes'),
        layoutCount: m.get('LayoutCount'),
        recalcStyleCount: m.get('RecalcStyleCount')
      };
    } finally {
      await cdp.detach().catch(() => {});
    }
  } catch {
    return null;
  }
}

async function navigateAndSettle(
  page: import('playwright').Page,
  targetUrl: string,
  baseOrigin: string,
  timeoutMs: number
): Promise<{ response: import('playwright').Response | null; finalUrl: string }> {
  const response = await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await page.waitForLoadState('networkidle', { timeout: Math.min(timeoutMs, 3000) }).catch(() => undefined);
  await page.evaluate(async () => {
    if ('fonts' in document) {
      await Promise.race([document.fonts.ready, new Promise(resolve => setTimeout(resolve, 1500))]);
    }
  });
  const finalUrl = new URL(page.url());
  if (finalUrl.origin !== baseOrigin) {
    throw new Error(`Navigation escaped localhost origin: ${finalUrl.origin}`);
  }
  return { response, finalUrl: finalUrl.href };
}

interface PageListenerBucket {
  consoleErrors: string[];
  shaderWarnings: string[];
  hydrationWarnings: string[];
  pageErrors: string[];
  failedRequests: string[];
  httpErrors: Array<{ status: number; url: string }>;
  reset: () => void;
  snapshot: () => {
    consoleErrors: string[];
    shaderWarnings: string[];
    hydrationWarnings: string[];
    pageErrors: string[];
    failedRequests: string[];
    httpErrors: Array<{ status: number; url: string }>;
  };
}

function attachPageListeners(
  page: import('playwright').Page,
  options: { trackNetwork?: boolean; trackShaders?: boolean } = {}
): PageListenerBucket {
  const consoleErrors: string[] = [];
  const shaderWarnings: string[] = [];
  const hydrationWarnings: string[] = [];
  const pageErrors: string[] = [];
  const failedRequests: string[] = [];
  const httpErrors: Array<{ status: number; url: string }> = [];

  page.on('console', message => {
    const text = message.text();
    const type = message.type();
    if (type === 'error') consoleErrors.push(text);
    if ((type === 'error' || type === 'warning') && HYDRATION_WARNING_PATTERN.test(text)) {
      hydrationWarnings.push(text);
    }
    if (
      options.trackShaders &&
      (type === 'error' || type === 'warning') &&
      WEBGL_SHADER_WARNING_PATTERN.test(text)
    ) {
      shaderWarnings.push(text);
    }
  });
  page.on('pageerror', error => pageErrors.push(error.message));

  if (options.trackNetwork) {
    page.on('requestfailed', request =>
      failedRequests.push(`${request.method()} ${request.url()} :: ${request.failure()?.errorText ?? 'unknown'}`)
    );
    page.on('response', response => {
      if (response.status() >= 400) httpErrors.push({ status: response.status(), url: response.url() });
    });
  }

  return {
    consoleErrors,
    shaderWarnings,
    hydrationWarnings,
    pageErrors,
    failedRequests,
    httpErrors,
    reset() {
      consoleErrors.length = 0;
      shaderWarnings.length = 0;
      hydrationWarnings.length = 0;
      pageErrors.length = 0;
      failedRequests.length = 0;
      httpErrors.length = 0;
    },
    snapshot() {
      return {
        consoleErrors: [...consoleErrors],
        shaderWarnings: [...shaderWarnings],
        hydrationWarnings: [...hydrationWarnings],
        pageErrors: [...pageErrors],
        failedRequests: [...failedRequests],
        httpErrors: [...httpErrors]
      };
    }
  };
}

const DEFAULT_VISUAL_A11Y_VIEWPORTS: ViewportProfile[] = [
  { name: 'laptop-1280', width: 1280, height: 800, isMobile: false, hasTouch: false, deviceScaleFactor: 1 },
  { name: 'mobile-390', width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }
];

const DEFAULT_VIEWPORTS: ViewportProfile[] = [
  { name: 'small-mobile-320', width: 320, height: 740, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  { name: 'mobile-360', width: 360, height: 800, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  { name: 'mobile-375', width: 375, height: 812, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  { name: 'mobile-390', width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  { name: 'mobile-414', width: 414, height: 896, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  { name: 'large-mobile-430', width: 430, height: 932, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  { name: 'tablet-768-portrait', width: 768, height: 1024, isMobile: false, hasTouch: true, deviceScaleFactor: 2 },
  { name: 'mobile-844-landscape', width: 844, height: 390, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  { name: 'tablet-1024-landscape', width: 1024, height: 768, isMobile: false, hasTouch: true, deviceScaleFactor: 2 },
  { name: 'laptop-1280', width: 1280, height: 800, isMobile: false, hasTouch: false, deviceScaleFactor: 1 },
  { name: 'laptop-1366', width: 1366, height: 768, isMobile: false, hasTouch: false, deviceScaleFactor: 1 },
  { name: 'desktop-1440', width: 1440, height: 900, isMobile: false, hasTouch: false, deviceScaleFactor: 1 },
  { name: 'wide-desktop-1920', width: 1920, height: 1080, isMobile: false, hasTouch: false, deviceScaleFactor: 1 }
];

function safeRoute(route: string): string {
  if (!route.startsWith('/') || route.startsWith('//') || route.includes('\\')) {
    throw new Error(`Route must be a local absolute path beginning with /: ${route}`);
  }
  return route;
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'page';
}

const PERFORMANCE_ARGS = [
  '--disable-background-networking',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-sync',
  '--disable-translate',
  '--disable-extensions',
  '--disable-default-apps',
  '--no-first-run',
  '--no-default-browser-check',
  '--no-pings'
];

async function launchSmartBrowser(chromium: typeof import('playwright').chromium) {
  const preferred = process.env.PLAYWRIGHT_CHANNEL;
  const candidates: Array<string | undefined> = [preferred, 'chrome', 'msedge', undefined].filter(
    (c, i, a): c is string | undefined => a.indexOf(c) === i
  );

  let lastError: unknown;
  for (const channel of candidates) {
    try {
      return await chromium.launch({
        ...(channel ? { channel } : {}),
        headless: true,
        args: PERFORMANCE_ARGS
      });
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Failed to launch Chromium browser.');
}

class SharedBrowserPool {
  private browserPromise: Promise<import('playwright').Browser> | null = null;
  private activeCount = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private semaphoreAvailable = 4;
  private readonly waitingQueue: Array<() => void> = [];

  async runWithBrowser<T>(
    chromium: typeof import('playwright').chromium,
    fn: (browser: import('playwright').Browser) => Promise<T>
  ): Promise<T> {
    await this.waitSemaphore();
    let acquiredBrowser = false;
    try {
      const browser = await this.getBrowser(chromium);
      acquiredBrowser = true;
      return await fn(browser);
    } finally {
      if (acquiredBrowser) {
        this.releaseBrowser();
      }
      this.releaseSemaphore();
    }
  }

  private waitSemaphore(): Promise<void> {
    if (this.semaphoreAvailable > 0) {
      this.semaphoreAvailable--;
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      this.waitingQueue.push(() => {
        this.semaphoreAvailable--;
        resolve();
      });
    });
  }

  private releaseSemaphore(): void {
    this.semaphoreAvailable++;
    const next = this.waitingQueue.shift();
    if (next) next();
  }

  private launchTrackedBrowser(chromium: typeof import('playwright').chromium): Promise<import('playwright').Browser> {
    const promise = launchSmartBrowser(chromium).catch(err => {
      if (this.browserPromise === promise) {
        this.browserPromise = null;
      }
      throw err;
    });
    this.browserPromise = promise;
    return promise;
  }

  private async getBrowser(chromium: typeof import('playwright').chromium): Promise<import('playwright').Browser> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    if (!this.browserPromise) {
      this.launchTrackedBrowser(chromium);
    }

    let browser = await this.browserPromise!;
    if (!browser.isConnected()) {
      browser = await this.launchTrackedBrowser(chromium);
    }

    this.activeCount++;
    return browser;
  }

  private releaseBrowser(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    if (this.activeCount === 0 && this.browserPromise) {
      this.idleTimer = setTimeout(async () => {
        if (this.activeCount === 0 && this.browserPromise) {
          const promise = this.browserPromise;
          this.browserPromise = null;
          try {
            const browser = await promise;
            await browser.close();
          } catch {
            // ignore
          }
        }
      }, 20000);
      this.idleTimer.unref?.();
    }
  }
}

const sharedPool = new SharedBrowserPool();

async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      const item = items[index];
      if (item !== undefined) {
        results[index] = await fn(item, index);
      }
    }
  });
  await Promise.all(workers);
  return results;
}

export class PlaywrightInspector implements BrowserInspectorPort {
  async discoverRoutes(baseUrl: string, timeoutMs: number) {
    const base = assertLocalhostUrl(baseUrl);
    const { chromium } = await import('playwright');
    return sharedPool.runWithBrowser(chromium, async browser => {
      const context = await browser.newContext();
      try {
        await installLoopbackGuard(context, base.origin);
        const page = await context.newPage();
        await page.goto(base.href, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
        const hrefs = await page.locator('a[href]').evaluateAll(anchors =>
          anchors.map(anchor => (anchor as HTMLAnchorElement).href)
        );
        const routes = new Set<string>(['/']);
        for (const href of hrefs) {
          try {
            const target = new URL(href);
            if (target.origin !== base.origin) continue;
            routes.add(`${target.pathname}${target.search}`);
          } catch {
            /* Ignore malformed links. */
          }
        }
        return { baseUrl: base.href, routes: [...routes].sort(), discoveredAt: new Date().toISOString() };
      } finally {
        await context.close();
      }
    });
  }

  async inspectResponsive(input: ResponsiveInspectionInput): Promise<ResponsiveInspectionReport> {
    const base = assertLocalhostUrl(input.baseUrl);
    const runId = randomUUID();
    const startedAt = new Date().toISOString();
    const routes = input.routes.length ? input.routes : ['/'];
    const profiles = input.viewports.length ? input.viewports : DEFAULT_VIEWPORTS;
    const evidenceDirectory = path.resolve(input.evidenceDirectory);
    await mkdir(evidenceDirectory, { recursive: true });
    const { chromium } = await import('playwright');

    return sharedPool.runWithBrowser(chromium, async browser => {
      const validatedRoutes = routes.map(routeValue => {
        const route = safeRoute(routeValue);
        const targetUrl = new URL(route, base);
        if (targetUrl.origin !== base.origin) throw new Error('Route escaped the configured localhost origin.');
        return { route, targetUrl };
      });

      // Group viewports by identical device emulation signature (isMobile, hasTouch, deviceScaleFactor).
      // For the 13 default profiles, this cuts cold BrowserContext creation from 13 -> 3 per route
      // while preserving exact mobile/touch/DPR emulation and leveraging warm HTTP cache.
      interface ResponsiveCaseTask {
        orderIndex: number;
        route: string;
        targetUrl: URL;
        viewport: ViewportProfile;
      }
      const groupBuckets = new Map<string, { sample: ViewportProfile; cases: ResponsiveCaseTask[] }>();
      let orderIndex = 0;
      for (const { route, targetUrl } of validatedRoutes) {
        for (const viewport of profiles) {
          const deviceKey = `${route}::${viewport.isMobile ? 1 : 0}:${viewport.hasTouch ? 1 : 0}:${viewport.deviceScaleFactor}`;
          let bucket = groupBuckets.get(deviceKey);
          if (!bucket) {
            bucket = { sample: viewport, cases: [] };
            groupBuckets.set(deviceKey, bucket);
          }
          bucket.cases.push({ orderIndex: orderIndex++, route, targetUrl, viewport });
        }
      }

      const orderedResults = new Array<ResponsiveViewportResult>(orderIndex);
      const captureMode = input.captureScreenshots ?? 'failures-only';

      await mapConcurrent([...groupBuckets.values()], 3, async group => {
        const context = await browser.newContext({
          viewport: { width: group.sample.width, height: group.sample.height },
          screen: { width: group.sample.width, height: group.sample.height },
          isMobile: group.sample.isMobile,
          hasTouch: group.sample.hasTouch,
          deviceScaleFactor: group.sample.deviceScaleFactor,
          serviceWorkers: 'block',
          bypassCSP: true
        });
        await context.tracing.start({ screenshots: true, snapshots: false });
        await installLoopbackGuard(context, base.origin);
        await installWebGLTracker(context);
        await installCwvTracker(context);

        let page = await context.newPage();
        let listeners = attachPageListeners(page, { trackNetwork: true, trackShaders: true });

        try {
          for (const item of group.cases) {
            const { route, targetUrl, viewport } = item;
            if (page.isClosed()) {
              page = await context.newPage();
              listeners = attachPageListeners(page, { trackNetwork: true, trackShaders: true });
            }
            listeners.reset();
            await context.tracing.startChunk();

            const caseDirectory = path.join(evidenceDirectory, runId, slug(route), viewport.name);
            let screenshotPath: string | null = null;
            let screenshotBytes = 0;
            let finalUrl = targetUrl.href;
            let metrics = {
              documentWidth: viewport.width,
              viewportWidth: viewport.width,
              horizontalOverflow: 0,
              overflowElements: [] as Array<{ selector: string; scrollWidth: number; clientWidth: number }>,
              outOfBoundsElements: [] as Array<{ selector: string; left: number; right: number; width: number }>,
              brokenImages: [] as string[],
              bodyOverflowXHidden: false,
              backdropFilterCount: 0
            };
            const issues: string[] = [];
            let cdpMetrics: ResponsiveViewportResult['cdpMetrics'] = null;
            let cwvMetrics: ResponsiveViewportResult['cwvMetrics'] = null;
            let tracePath: string | null = null;

            try {
              await page.setViewportSize({ width: viewport.width, height: viewport.height });
              const nav = await navigateAndSettle(page, targetUrl.href, base.origin, input.timeoutMs);
              finalUrl = nav.finalUrl;
              if (nav.response && nav.response.status() >= 400) issues.push(`Route returned HTTP ${nav.response.status()}.`);
              cdpMetrics = await collectCdpMetrics(context, page);

              metrics = await page.evaluate(({ allowedSelectors, expectedViewportWidth }: { allowedSelectors: string[]; expectedViewportWidth: number }) => {
                const doc = document.documentElement;
                const hasViewportMeta = Boolean(document.querySelector('meta[name="viewport"]'));
                const viewportWidth = hasViewportMeta
                  ? Math.min(window.innerWidth, expectedViewportWidth)
                  : window.innerWidth;
                const documentWidth = Math.max(
                  doc.scrollWidth,
                  document.body?.scrollWidth ?? 0,
                  hasViewportMeta ? window.innerWidth : 0
                );
                const isAllowed = (element: Element) =>
                  allowedSelectors.some(selector => {
                    try {
                      return element.matches(selector) || Boolean(element.closest(selector));
                    } catch {
                      return false;
                    }
                  });
                const describe = (el: Element) =>
                  el.tagName.toLowerCase() +
                  (el.id ? `#${el.id}` : '') +
                  (el.classList.length ? `.${Array.from(el.classList).slice(0, 2).join('.')}` : '');
                const hasBackdropFilter = (s: CSSStyleDeclaration) => {
                  const bf = s.backdropFilter || (s as unknown as Record<string, string>).webkitBackdropFilter;
                  return Boolean(bf && bf !== 'none');
                };

                const overflowElements: Array<{ selector: string; scrollWidth: number; clientWidth: number }> = [];
                const outOfBoundsElements: Array<{ selector: string; left: number; right: number; width: number }> = [];
                const brokenImages: string[] = [];

                const bodyStyle = document.body ? getComputedStyle(document.body) : null;
                const docStyle = getComputedStyle(doc);
                const bodyOverflowXHidden = bodyStyle?.overflowX === 'hidden' || docStyle.overflowX === 'hidden';
                let backdropFilterCount =
                  (hasBackdropFilter(docStyle) ? 1 : 0) + (bodyStyle && hasBackdropFilter(bodyStyle) ? 1 : 0);

                for (const element of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
                  const style = getComputedStyle(element);
                  if (hasBackdropFilter(style)) backdropFilterCount++;

                  if (element.tagName === 'IMG') {
                    const img = element as HTMLImageElement;
                    if (img.complete && img.naturalWidth === 0 && brokenImages.length < 10) {
                      brokenImages.push(img.currentSrc || img.src || img.getAttribute('src') || 'unknown');
                    }
                  }

                  if (isAllowed(element)) continue;
                  if (
                    style.display === 'none' ||
                    style.visibility === 'hidden' ||
                    Number(style.opacity) === 0 ||
                    element.closest('[aria-hidden="true"], [inert]')
                  ) {
                    continue;
                  }
                  const rect = element.getBoundingClientRect();
                  if (rect.width <= 0 || rect.height <= 0) continue;
                  if (element.scrollWidth > element.clientWidth + 3 && ['auto', 'scroll'].includes(style.overflowX)) {
                    if (overflowElements.length < 30) {
                      overflowElements.push({
                        selector: describe(element),
                        scrollWidth: element.scrollWidth,
                        clientWidth: element.clientWidth
                      });
                    }
                  }
                  if (rect.left < -2 || rect.right > viewportWidth + 2) {
                    if (outOfBoundsElements.length < 30) {
                      outOfBoundsElements.push({
                        selector: describe(element),
                        left: Math.round(rect.left),
                        right: Math.round(rect.right),
                        width: Math.round(rect.width)
                      });
                    }
                  }
                }

                return {
                  documentWidth,
                  viewportWidth,
                  horizontalOverflow: Math.max(0, documentWidth - viewportWidth),
                  overflowElements,
                  outOfBoundsElements,
                  brokenImages,
                  bodyOverflowXHidden,
                  backdropFilterCount
                };
              }, { allowedSelectors: input.allowedOverflowSelectors, expectedViewportWidth: viewport.width });

              const { consoleErrors, shaderWarnings, hydrationWarnings, pageErrors, failedRequests, httpErrors } = listeners.snapshot();
              cwvMetrics = await collectCwvMetrics(page);
              if (metrics.horizontalOverflow > 1) issues.push(`Document has ${metrics.horizontalOverflow}px horizontal overflow.`);
              if (metrics.bodyOverflowXHidden) issues.push('Smoothness defect: <body> or <html> has overflow-x: hidden which breaks compositor fast-path scrolling; use overflow-x: clip instead.');
              if (metrics.backdropFilterCount > 8) issues.push(`Performance defect: ${metrics.backdropFilterCount} elements with backdrop-filter detected; excessive blur on scrolling elements exhausts GPU fillrate.`);
              if (metrics.outOfBoundsElements.length > 0) issues.push(`${metrics.outOfBoundsElements.length} visible element(s) extend beyond the viewport bounds.`);
              if (metrics.brokenImages.length > 0) issues.push(`${metrics.brokenImages.length} image(s) failed to load / broken: ${metrics.brokenImages.slice(0, 3).join(', ')}`);
              if (consoleErrors.length) issues.push(`${consoleErrors.length} browser console error(s).`);
              if (hydrationWarnings.length) issues.push(`${hydrationWarnings.length} hydration mismatch warning(s) detected.`);
              if (pageErrors.length) issues.push(`${pageErrors.length} uncaught page error(s).`);
              if (httpErrors.some(h => new URL(h.url).origin === base.origin)) issues.push('One or more same-origin requests returned HTTP 4xx/5xx.');
              const localFailedRequests = failedRequests.filter(value => {
                try { return new URL(value.match(/https?:\/\/\S+/)?.[0] ?? '').origin === base.origin; } catch { return false; }
              });
              if (localFailedRequests.length) issues.push(`${localFailedRequests.length} same-origin request(s) failed.`);

              const webglAudit = await auditWebGLCanvases(page, shaderWarnings);
              for (const webglIssue of webglAudit.issues) issues.push(webglIssue);
              if (issues.length > 0 || captureMode === 'all') {
                const shot = await captureLeanScreenshot(page, evidenceDirectory, true);
                if (shot) { screenshotPath = shot.path; screenshotBytes = shot.bytes; }
              }
            } catch (error) {
              issues.push(error instanceof Error ? error.message : String(error));
              const shot = await captureLeanScreenshot(page, evidenceDirectory, false);
              if (shot) { screenshotPath = shot.path; screenshotBytes = shot.bytes; }
            } finally {
              if (issues.length > 0) {
                await mkdir(caseDirectory, { recursive: true });
                tracePath = path.join(caseDirectory, 'trace.zip');
                await context.tracing.stopChunk({ path: tracePath }).catch(() => {});
              } else {
                await context.tracing.stopChunk().catch(() => {});
              }
            }

            const snap = listeners.snapshot();
            const passed = issues.length === 0;
            const metricsHash = computeMetricsHash({
              route,
              viewport: viewport.name,
              documentWidth: metrics.documentWidth,
              viewportWidth: metrics.viewportWidth,
              horizontalOverflow: metrics.horizontalOverflow,
              passed,
              issues
            });
            orderedResults[item.orderIndex] = {
              route,
              viewport,
              finalUrl,
              documentWidth: metrics.documentWidth,
              viewportWidth: metrics.viewportWidth,
              horizontalOverflow: metrics.horizontalOverflow,
              overflowElements: metrics.overflowElements,
              outOfBoundsElements: metrics.outOfBoundsElements,
              consoleErrors: snap.consoleErrors,
              hydrationWarnings: snap.hydrationWarnings,
              cwvMetrics,
              pageErrors: snap.pageErrors,
              failedRequests: snap.failedRequests,
              httpErrors: snap.httpErrors,
              screenshotPath,
              screenshotBytes,
              metricsHash,
              tracePath,
              cdpMetrics,
              passed,
              issues
            };
          }
        } finally {
          await context.tracing.stop().catch(() => {});
          await context.close();
        }
      });

      const finishedAt = new Date().toISOString();
      const passedCases = orderedResults.filter(item => item.passed).length;
      const report: ResponsiveInspectionReport = {
        runId, baseUrl: base.href, startedAt, finishedAt, routeCount: routes.length, viewportCount: profiles.length,
        totalCases: orderedResults.length, passedCases, failedCases: orderedResults.length - passedCases,
        overallStatus: passedCases === orderedResults.length ? 'pass' : 'fail', results: orderedResults,
        reportPath: path.join(evidenceDirectory, runId, 'responsive-report.json')
      };
      await writeFileAtomicIfChanged(report.reportPath, JSON.stringify(report, null, 2), { skipIfUnchanged: true });
      return report;
    });
  }

  async runInteractionScenario(input: InteractionScenarioInput): Promise<InteractionScenarioReport> {
    const base = assertLocalhostUrl(input.baseUrl);
    const route = safeRoute(input.route);
    const target = new URL(route, base);
    if (target.origin !== base.origin) throw new Error('Interaction route escaped the configured localhost origin.');
    const runId = randomUUID();
    const startedAt = new Date().toISOString();
    const { chromium } = await import('playwright');
    const steps: InteractionScenarioReport['steps'] = [];
    const directory = path.join(path.resolve(input.evidenceDirectory), runId);
    await mkdir(directory, { recursive: true });
    const captureMode = input.captureScreenshots ?? 'failures-only';
    let screenshotPath: string | null = null;
    let screenshotBytes = 0;

    return sharedPool.runWithBrowser(chromium, async browser => {
      const context = await browser.newContext({ serviceWorkers: 'block', bypassCSP: true });
      const page = await context.newPage();
      const { consoleErrors, pageErrors, failedRequests, httpErrors } = attachPageListeners(page, {
        trackNetwork: true
      });
      try {
        await installLoopbackGuard(context, base.origin);
        await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: input.timeoutMs });
        for (const action of input.actions) {
          try {
            const locator = page.locator(action.selector).first();
            const timeout = action.timeoutMs ?? input.timeoutMs;
            if (!input.allowRiskyActions) {
              const targetDescription = await locator.evaluate(element =>
                [
                  element.textContent,
                  element.getAttribute('aria-label'),
                  element.getAttribute('name'),
                  element.getAttribute('type'),
                  element.getAttribute('data-testid')
                ].filter(Boolean).join(' ')
              ).catch(() => '');
              if (/delete|remove|purchase|checkout|pay|submit|logout|sign.?out/i.test(`${action.selector} ${targetDescription}`)) {
                throw new Error('Potentially destructive target blocked. Set allowRiskyActions=true only for an isolated test environment.');
              }
            }
            switch (action.action) {
              case 'click': await locator.click({ timeout }); break;
              case 'fill': await locator.fill(action.value ?? '', { timeout }); break;
              case 'check': await locator.check({ timeout }); break;
              case 'uncheck': await locator.uncheck({ timeout }); break;
              case 'select': await locator.selectOption(action.value ?? '', { timeout }); break;
              case 'press': await locator.press(action.value ?? 'Enter', { timeout }); break;
              case 'expect-visible': await locator.waitFor({ state: 'visible', timeout }); break;
              case 'expect-text': {
                const text = await locator.textContent({ timeout });
                if (!text?.includes(action.value ?? '')) throw new Error(`Expected text not found: ${action.value ?? ''}`);
                break;
              }
            }
            steps.push({ action: action.action, selector: action.selector, status: 'pass' });
          } catch (error) {
            steps.push({ action: action.action, selector: action.selector, status: 'fail', error: error instanceof Error ? error.message : String(error) });
          }
        }
        const hasStepFailure = steps.some(step => step.status !== 'pass') || consoleErrors.length > 0 || pageErrors.length > 0;
        if (hasStepFailure || captureMode === 'all') {
          const shot = await captureLeanScreenshot(page, path.resolve(input.evidenceDirectory), false);
          if (shot) { screenshotPath = shot.path; screenshotBytes = shot.bytes; }
        }
      } finally {
        await context.close();
      }
      const finishedAt = new Date().toISOString();
      const localHttpErrors = httpErrors.filter(item => new URL(item.url).origin === base.origin);
      const localFailedRequests = failedRequests.filter(value => {
        try { return new URL(value.match(/https?:\/\/\S+/)?.[0] ?? '').origin === base.origin; } catch { return false; }
      });
      const passed =
        steps.every(step => step.status === 'pass') &&
        consoleErrors.length === 0 &&
        pageErrors.length === 0 &&
        localHttpErrors.length === 0 &&
        localFailedRequests.length === 0;
      const metricsHash = computeMetricsHash({ route, passed, steps });
      const report: InteractionScenarioReport = {
        runId, route, passed, startedAt, finishedAt, steps, consoleErrors, pageErrors, failedRequests, httpErrors,
        screenshotPath, screenshotBytes, metricsHash, reportPath: path.join(directory, 'interaction-report.json')
      };
      await writeFileAtomicIfChanged(report.reportPath, JSON.stringify(report, null, 2), { skipIfUnchanged: true });
      return report;
    });
  }

  async auditVisualA11y(input: VisualA11yAuditInput): Promise<VisualA11yAuditReport> {
    const base = assertLocalhostUrl(input.baseUrl);
    const runId = randomUUID();
    const startedAt = new Date().toISOString();
    const routes = input.routes.length ? input.routes : ['/'];
    const colorSchemes: ColorSchemeMode[] = input.colorSchemes.length ? [...new Set(input.colorSchemes)] : ['light', 'dark'];
    const profiles = input.viewports.length ? input.viewports : DEFAULT_VISUAL_A11Y_VIEWPORTS;
    const evidenceDirectory = path.resolve(input.evidenceDirectory);
    await mkdir(evidenceDirectory, { recursive: true });

    const { chromium } = await import('playwright');
    const { AxeBuilder } = await import('@axe-core/playwright');

    return sharedPool.runWithBrowser(chromium, async browser => {
      interface VisualGroupTask {
        route: string;
        targetUrl: URL;
        viewport: ViewportProfile;
        schemeCases: Array<{ orderIndex: number; colorScheme: ColorSchemeMode }>;
      }

      const groups: VisualGroupTask[] = [];
      let orderIndex = 0;
      for (const routeValue of routes) {
        const route = safeRoute(routeValue);
        const targetUrl = new URL(route, base);
        if (targetUrl.origin !== base.origin) throw new Error('Route escaped the configured localhost origin.');

        const indexByViewportScheme = new Map<string, number>();
        for (const colorScheme of colorSchemes) {
          for (const viewport of profiles) {
            indexByViewportScheme.set(`${colorScheme}::${viewport.name}`, orderIndex++);
          }
        }
        for (const viewport of profiles) {
          groups.push({
            route,
            targetUrl,
            viewport,
            schemeCases: colorSchemes.map(colorScheme => ({
              orderIndex: indexByViewportScheme.get(`${colorScheme}::${viewport.name}`)!,
              colorScheme
            }))
          });
        }
      }

      const orderedResults = new Array<VisualA11yCaseResult>(orderIndex);
      const captureMode = input.captureScreenshots ?? 'failures-only';
      let themeToggleCheck: ThemeToggleVerification | null = null;

      // Reuse 1 BrowserContext per (route, viewport) across light -> dark via page.emulateMedia + tracing chunks
      await mapConcurrent(groups, 2, async ({ route, targetUrl, viewport, schemeCases }) => {
        const context = await browser.newContext({
          viewport: { width: viewport.width, height: viewport.height },
          screen: { width: viewport.width, height: viewport.height },
          isMobile: viewport.isMobile,
          hasTouch: viewport.hasTouch,
          deviceScaleFactor: viewport.deviceScaleFactor,
          colorScheme: schemeCases[0]?.colorScheme ?? 'light',
          serviceWorkers: 'block',
          bypassCSP: true
        });
        await context.tracing.start({ screenshots: true, snapshots: false });
        await installLoopbackGuard(context, base.origin);
        await installWebGLTracker(context);
        await installCwvTracker(context);

        let page = await context.newPage();
        let listeners = attachPageListeners(page, { trackShaders: true });

        try {
          for (const { orderIndex: idx, colorScheme } of schemeCases) {
            if (page.isClosed()) {
              page = await context.newPage();
              listeners = attachPageListeners(page, { trackShaders: true });
            }
            listeners.reset();
            await context.tracing.startChunk();

            const caseDirectory = path.join(evidenceDirectory, runId, slug(route), colorScheme, viewport.name);
            await mkdir(caseDirectory, { recursive: true });
            let screenshotPath: string | null = null;
            let screenshotBytes = 0;
            let finalUrl = targetUrl.href;
            const ariaSnapshotPath = path.join(caseDirectory, 'aria-snapshot.yml');

            const issues: string[] = [];
            let axeViolations: VisualA11yCaseResult['axeViolations'] = [];
            let contrastIssues: VisualA11yCaseResult['contrastIssues'] = [];
            let incompleteContrast: VisualA11yCaseResult['incompleteContrast'] = [];
            let typographyIssues: VisualA11yCaseResult['typographyIssues'] = [];
            let targetSizeIssues: VisualA11yCaseResult['targetSizeIssues'] = [];
            let occlusionIssues: VisualA11yCaseResult['occlusionIssues'] = [];
            let polarityIssues: VisualA11yCaseResult['polarityIssues'] = [];
            let reducedMotionHiddenCount = 0;
            let fontErrors: string[] = [];
            let clsScore: number | null = null;
            let lcpMs: number | null = null;
            let ttfbMs: number | null = null;
            let longTaskCount = 0;
            let keyboardFocusIssues: NonNullable<VisualA11yCaseResult['keyboardFocusIssues']> = [];
            let contentCopyIssues: NonNullable<VisualA11yCaseResult['contentCopyIssues']> = [];
            let cdpMetrics: VisualA11yCaseResult['cdpMetrics'] = null;
            let tracePath: string | null = null;

            try {
              await page.emulateMedia({ colorScheme, reducedMotion: 'no-preference' });
              const nav = await navigateAndSettle(page, targetUrl.href, base.origin, input.timeoutMs);
              finalUrl = nav.finalUrl;
              if (nav.response && nav.response.status() >= 400) issues.push(`Route returned HTTP ${nav.response.status()}.`);
              cdpMetrics = await collectCdpMetrics(context, page);

              const axeResults = await new AxeBuilder({ page: page as any })
                .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
                .analyze();
              const extracted = extractAxeFindings(axeResults as any);
              axeViolations = extracted.axeViolations;

              const domMetrics = await page.evaluate(evaluateDomVisualA11y, {
                colorScheme,
                expectedSectionPolarity: input.expectedSectionPolarity
              });

              contrastIssues = [...extracted.axeContrastIssues, ...domMetrics.contrastIssues];
              incompleteContrast = extracted.incompleteContrast;
              typographyIssues = domMetrics.typographyIssues;
              targetSizeIssues = domMetrics.targetSizeIssues;
              occlusionIssues = domMetrics.occlusionIssues;
              polarityIssues = domMetrics.polarityIssues;
              fontErrors = domMetrics.fontErrors;
              const copyAudit = auditContentCopy(domMetrics.visibleTextSamples, {
                forbid3DCopy: input.forbid3DCopy ?? true
              });
              contentCopyIssues = copyAudit.issues;

              const cwv = await collectCwvMetrics(page);
              clsScore = cwv.clsScore;
              lcpMs = cwv.lcpMs;
              ttfbMs = cwv.ttfbMs;
              longTaskCount = cwv.longTaskCount;

              const ariaYaml = await page.locator('body').ariaSnapshot({ mode: 'ai', boxes: true }).catch(() => '');
              await writeFileAtomicIfChanged(ariaSnapshotPath, ariaYaml || '# ariaSnapshot unavailable', { skipIfUnchanged: true });

              // Run keyboard Tab & visible focus-ring audit on non-mobile viewports (or sole profile)
              if (!viewport.isMobile || profiles.length === 1) {
                keyboardFocusIssues = await auditKeyboardFocusNavigation(page, 15);
              }

              if (input.testReducedMotion) {
                await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
                await page.waitForTimeout(100);
                reducedMotionHiddenCount = await page.evaluate(() => {
                  let hidden = 0;
                  for (const el of Array.from(document.querySelectorAll<HTMLElement>('h1, h2, main > section, [data-reveal]'))) {
                    const s = getComputedStyle(el);
                    const rect = el.getBoundingClientRect();
                    if (s.display !== 'none' && rect.height > 10 && (Number(s.opacity) === 0 || s.visibility === 'hidden')) {
                      hidden++;
                    }
                  }
                  return hidden;
                });
              }

              const { consoleErrors, shaderWarnings, hydrationWarnings, pageErrors } = listeners.snapshot();
              const webglAudit = await auditWebGLCanvases(page, shaderWarnings);
              for (const webglIssue of webglAudit.issues) issues.push(`[${colorScheme}] ${webglIssue}`);

              if (axeViolations.length > 0) issues.push(`[${colorScheme}] ${axeViolations.length} axe-core WCAG violation rule(s).`);
              if (domMetrics.contrastIssues.length > 0) issues.push(`[${colorScheme}] ${domMetrics.contrastIssues.length} rendered low-contrast/invisible text pair(s).`);
              if (occlusionIssues.length > 0) issues.push(`[${colorScheme}] ${occlusionIssues.length} interactive control(s) occluded by another layer.`);
              if (targetSizeIssues.length > 0) issues.push(`[${colorScheme}] ${targetSizeIssues.length} interactive target(s) smaller than 24x24 CSS px.`);
              if (polarityIssues.length > 0) issues.push(`[${colorScheme}] ${polarityIssues.length} section(s) violated expected follow-active-theme polarity.`);
              if (typographyIssues.some(item => item.kind === 'clipped-text' || item.kind === 'tiny-text')) {
                issues.push(`[${colorScheme}] Typography clipping or sub-11px text detected.`);
              }
              if (fontErrors.length > 0) issues.push(`[${colorScheme}] Webfont load errors: ${fontErrors.join(', ')}`);
              if (reducedMotionHiddenCount > 0) issues.push(`[${colorScheme}] ${reducedMotionHiddenCount} primary section/heading(s) remained hidden under prefers-reduced-motion: reduce.`);
              if (lcpMs !== null && lcpMs > CWV_MAX_GOOD_LCP_MS) {
                issues.push(`[${colorScheme}] Core Web Vitals defect: LCP ${lcpMs}ms exceeds ${CWV_MAX_GOOD_LCP_MS}ms budget.`);
              }
              if (clsScore !== null && clsScore > CWV_MAX_GOOD_CLS) {
                issues.push(`[${colorScheme}] Core Web Vitals defect: CLS ${clsScore} exceeds ${CWV_MAX_GOOD_CLS} budget.`);
              }
              if (keyboardFocusIssues.length > 0) {
                issues.push(`[${colorScheme}] ${keyboardFocusIssues.length} keyboard focus/trap defect(s): ${keyboardFocusIssues[0]!.kind} on ${keyboardFocusIssues[0]!.selector}.`);
              }
              if (hydrationWarnings.length > 0) {
                issues.push(`[${colorScheme}] ${hydrationWarnings.length} hydration mismatch warning(s) detected.`);
              }
              const copyErrors = contentCopyIssues.filter(item => item.severity === 'error');
              if (copyErrors.length > 0) {
                const firstErr = copyErrors[0]!;
                issues.push(
                  `[${colorScheme}] ${copyErrors.length} forbidden content copy defect(s): ${firstErr.category} ("${firstErr.matchedText}") on ${firstErr.selector}.`
                );
              }
              if (consoleErrors.length > 0) issues.push(`[${colorScheme}] ${consoleErrors.length} console error(s).`);
              if (pageErrors.length > 0) issues.push(`[${colorScheme}] ${pageErrors.length} uncaught page error(s).`);

              if (issues.length > 0 || captureMode === 'all') {
                if (input.testReducedMotion) {
                  await page.emulateMedia({ colorScheme, reducedMotion: 'no-preference' }).catch(() => undefined);
                }
                const shot = await captureLeanScreenshot(page, evidenceDirectory, true);
                if (shot) { screenshotPath = shot.path; screenshotBytes = shot.bytes; }
              }
            } catch (error) {
              issues.push(error instanceof Error ? error.message : String(error));
              const shot = await captureLeanScreenshot(page, evidenceDirectory, false);
              if (shot) { screenshotPath = shot.path; screenshotBytes = shot.bytes; }
              await writeFileAtomicIfChanged(ariaSnapshotPath, '# ariaSnapshot skipped due to error', { skipIfUnchanged: true }).catch(() => undefined);
            } finally {
              if (issues.length > 0) {
                tracePath = path.join(caseDirectory, 'trace.zip');
                await context.tracing.stopChunk({ path: tracePath }).catch(() => {});
              } else {
                await context.tracing.stopChunk().catch(() => {});
              }
            }

            const snap = listeners.snapshot();
            const passed = issues.length === 0;
            const metricsHash = computeMetricsHash({
              route,
              colorScheme,
              viewport: viewport.name,
              axeViolations: axeViolations.length,
              contrastIssues: contrastIssues.length,
              typographyIssues: typographyIssues.length,
              targetSizeIssues: targetSizeIssues.length,
              occlusionIssues: occlusionIssues.length,
              polarityIssues: polarityIssues.length,
              reducedMotionHiddenCount,
              passed
            });
            orderedResults[idx] = {
              route,
              colorScheme,
              viewport,
              finalUrl,
              axeViolations,
              contrastIssues,
              incompleteContrast,
              typographyIssues,
              targetSizeIssues,
              occlusionIssues,
              polarityIssues,
              reducedMotionHiddenCount,
              fontErrors,
              clsScore,
              lcpMs,
              ttfbMs,
              longTaskCount,
              keyboardFocusIssues,
              hydrationWarnings: snap.hydrationWarnings,
              contentCopyIssues,
              ariaSnapshotPath,
              screenshotPath,
              screenshotBytes,
              metricsHash,
              tracePath,
              cdpMetrics,
              consoleErrors: snap.consoleErrors,
              pageErrors: snap.pageErrors,
              passed,
              issues
            };
          }
        } finally {
          await context.tracing.stop().catch(() => {});
          await context.close();
        }
      });

      if (input.themeToggleSelector) {
        const toggleContext = await browser.newContext({ colorScheme: colorSchemes[0] ?? 'light', serviceWorkers: 'block', bypassCSP: true });
        try {
          await installLoopbackGuard(toggleContext, base.origin);
          const togglePage = await toggleContext.newPage();
          const firstUrl = new URL(safeRoute(routes[0] ?? '/'), base);
          await togglePage.goto(firstUrl.href, { waitUntil: 'domcontentloaded', timeout: input.timeoutMs });
          const readThemeState = () => togglePage.evaluate(() => {
            const root = document.documentElement;
            const bodyBg = getComputedStyle(document.body).backgroundColor;
            return JSON.stringify({
              dataTheme: root.getAttribute('data-theme'),
              className: root.className,
              colorScheme: getComputedStyle(root).colorScheme,
              bodyBg
            });
          });
          const beforeState = await readThemeState();
          await togglePage.locator(input.themeToggleSelector).first().click({ timeout: input.timeoutMs });
          await togglePage.waitForTimeout(150);
          const afterState = await readThemeState();
          const changed = beforeState !== afterState;
          themeToggleCheck = {
            tested: true,
            selector: input.themeToggleSelector,
            changed,
            beforeState,
            afterState,
            detail: changed
              ? 'Theme toggle updated root theme state or computed background.'
              : 'Theme toggle click produced no observable DOM or background change.'
          };
        } catch (error) {
          themeToggleCheck = {
            tested: true,
            selector: input.themeToggleSelector,
            changed: false,
            beforeState: 'unknown',
            afterState: 'unknown',
            detail: `Theme toggle test failed: ${error instanceof Error ? error.message : String(error)}`
          };
        } finally {
          await toggleContext.close();
        }
      }

      const finishedAt = new Date().toISOString();
      const passedCases = orderedResults.filter(item => item.passed).length;
      const totalContrastViolations = orderedResults.reduce((sum, item) => sum + item.contrastIssues.length, 0);
      const totalAxeViolations = orderedResults.reduce((sum, item) => sum + item.axeViolations.length, 0);
      const totalIncompleteContrast = orderedResults.reduce((sum, item) => sum + item.incompleteContrast.length, 0);
      const totalKeyboardFocusIssues = orderedResults.reduce((sum, item) => sum + (item.keyboardFocusIssues?.length ?? 0), 0);
      const totalHydrationWarnings = orderedResults.reduce((sum, item) => sum + (item.hydrationWarnings?.length ?? 0), 0);
      const totalContentCopyErrors = orderedResults.reduce(
        (sum, item) => sum + (item.contentCopyIssues?.filter(c => c.severity === 'error').length ?? 0),
        0
      );
      const totalContentCopyWarnings = orderedResults.reduce(
        (sum, item) => sum + (item.contentCopyIssues?.filter(c => c.severity === 'warning').length ?? 0),
        0
      );
      const lcpValues = orderedResults.map(item => item.lcpMs).filter((v): v is number => typeof v === 'number');
      const clsValues = orderedResults.map(item => item.clsScore).filter((v): v is number => typeof v === 'number');
      const maxLcpMs = lcpValues.length > 0 ? Math.max(...lcpValues) : null;
      const maxClsScore = clsValues.length > 0 ? Math.max(...clsValues) : null;
      const toggleFailed = themeToggleCheck !== null && !themeToggleCheck.changed;
      const report: VisualA11yAuditReport = {
        runId,
        baseUrl: base.href,
        startedAt,
        finishedAt,
        testedColorSchemes: colorSchemes,
        totalCases: orderedResults.length,
        passedCases,
        failedCases: orderedResults.length - passedCases,
        totalContrastViolations,
        totalAxeViolations,
        totalIncompleteContrast,
        maxLcpMs,
        maxClsScore,
        totalKeyboardFocusIssues,
        totalHydrationWarnings,
        totalContentCopyErrors,
        totalContentCopyWarnings,
        themeToggleCheck,
        overallStatus: passedCases === orderedResults.length && !toggleFailed ? 'pass' : 'fail',
        results: orderedResults,
        reportPath: path.join(evidenceDirectory, runId, 'visual-a11y-report.json')
      };
      await writeFileAtomicIfChanged(report.reportPath, JSON.stringify(report, null, 2), { skipIfUnchanged: true });
      return report;
    });
  }
}

export { DEFAULT_VIEWPORTS };
