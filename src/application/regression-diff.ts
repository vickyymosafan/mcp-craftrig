import type { EvidenceRecord } from '../domain/models.js';

export interface BrowserRegressionDiff {
  baselineRunId: string | null;
  trend: 'baseline' | 'improved' | 'regressed' | 'unchanged';
  fixedIssues: string[];
  newRegressions: string[];
  persistingIssues: string[];
  cwvDelta?: {
    lcpDeltaMs: number | null;
    clsDelta: number | null;
  };
}

interface StoredCaseSummary {
  route?: string;
  colorScheme?: string;
  viewport?: string;
  issues?: string[];
}

function extractNormalizedIssuesFromMetadata(metadata: Record<string, unknown>): string[] {
  const results = Array.isArray(metadata.results) ? (metadata.results as StoredCaseSummary[]) : [];
  const out = new Set<string>();
  for (const item of results) {
    const scope = item.colorScheme
      ? `${item.route ?? '/'}[${item.colorScheme}]@${item.viewport ?? 'default'}`
      : `${item.route ?? '/'}@${item.viewport ?? 'default'}`;
    for (const issue of item.issues ?? []) {
      if (typeof issue === 'string' && issue.trim()) {
        out.add(`${scope}: ${issue.trim()}`);
      }
    }
  }
  return [...out].sort();
}

export function flattenBrowserCaseIssues(
  cases: ReadonlyArray<{ route: string; colorScheme?: string; viewport: { name: string }; issues: readonly string[] }>
): string[] {
  const out = new Set<string>();
  for (const item of cases) {
    const scope = item.colorScheme
      ? `${item.route}[${item.colorScheme}]@${item.viewport.name}`
      : `${item.route}@${item.viewport.name}`;
    for (const issue of item.issues) {
      if (issue.trim()) out.add(`${scope}: ${issue.trim()}`);
    }
  }
  return [...out].sort();
}

export function computeBrowserRegressionDiff(
  previousEvidence: readonly EvidenceRecord[],
  auditType: 'responsive' | 'visual-a11y',
  currentIssues: readonly string[],
  currentCwv?: { maxLcpMs?: number | null; maxClsScore?: number | null }
): BrowserRegressionDiff {
  const matching = previousEvidence.filter(ev => {
    if (ev.kind !== 'browser-report') return false;
    const storedType = ev.metadata.auditType === 'visual-a11y' ? 'visual-a11y' : 'responsive';
    return storedType === auditType && Array.isArray(ev.metadata.results);
  });

  const baseline = matching.length > 0 ? matching[matching.length - 1] : undefined;
  if (!baseline) {
    return {
      baselineRunId: null,
      trend: 'baseline',
      fixedIssues: [],
      newRegressions: [...currentIssues],
      persistingIssues: []
    };
  }

  const prevSet = new Set(extractNormalizedIssuesFromMetadata(baseline.metadata));
  const currSet = new Set(currentIssues);

  const fixedIssues = [...prevSet].filter(issue => !currSet.has(issue)).sort();
  const newRegressions = [...currSet].filter(issue => !prevSet.has(issue)).sort();
  const persistingIssues = [...currSet].filter(issue => prevSet.has(issue)).sort();

  let trend: BrowserRegressionDiff['trend'] = 'unchanged';
  if (newRegressions.length > 0) {
    trend = 'regressed';
  } else if (fixedIssues.length > 0) {
    trend = 'improved';
  }

  const prevLcp = typeof baseline.metadata.maxLcpMs === 'number' ? baseline.metadata.maxLcpMs : null;
  const prevCls = typeof baseline.metadata.maxClsScore === 'number' ? baseline.metadata.maxClsScore : null;
  const currLcp = typeof currentCwv?.maxLcpMs === 'number' ? currentCwv.maxLcpMs : null;
  const currCls = typeof currentCwv?.maxClsScore === 'number' ? currentCwv.maxClsScore : null;

  const hasCwvDelta = (prevLcp !== null && currLcp !== null) || (prevCls !== null && currCls !== null);
  const cwvDelta = hasCwvDelta
    ? {
        lcpDeltaMs: prevLcp !== null && currLcp !== null ? Math.round(currLcp - prevLcp) : null,
        clsDelta: prevCls !== null && currCls !== null ? Math.round((currCls - prevCls) * 10000) / 10000 : null
      }
    : undefined;

  return {
    baselineRunId: typeof baseline.metadata.runId === 'string' ? baseline.metadata.runId : baseline.id,
    trend,
    fixedIssues,
    newRegressions,
    persistingIssues,
    ...(cwvDelta ? { cwvDelta } : {})
  };
}
