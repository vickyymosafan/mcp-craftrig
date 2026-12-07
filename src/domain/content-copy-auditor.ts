export type ContentCopyIssueCategory =
  | 'forbidden-3d-copy'
  | 'placeholder-copy'
  | 'ai-cliche-copy'
  | 'generic-cta';

export interface VisibleTextSample {
  selector: string;
  tag: string;
  text: string;
}

export interface ContentCopyIssue {
  selector: string;
  category: ContentCopyIssueCategory;
  severity: 'error' | 'warning';
  matchedText: string;
  snippet: string;
  suggestion: string;
}

export interface ContentCopyAuditOptions {
  forbid3DCopy?: boolean | undefined;
}

export interface ContentCopyAuditResult {
  issues: ContentCopyIssue[];
  errorCount: number;
  warningCount: number;
  forbidden3DCount: number;
  placeholderCount: number;
  clicheCount: number;
}

const FORBIDDEN_3D_COPY_REGEX =
  /\b3\s*[-–—]?\s*d\b|\b(?:tiga|3)\s*[-–—]?\s*dimensi\b|\bthree\s*[-–—]?\s*dimensional\b|\bthree\.?js\b|\bwebgl2?\b/i;

const PLACEHOLDER_COPY_REGEX =
  /\blorem\s+ipsum\b|\bdolor\s+sit\s+amet\b|\bconsectetur\s+adipiscing\b|\b(?:TBD|FIXME)\b|\bTODO\s*:|\b(?:insert\s+text\s+here|placeholder\s+text|isi\s+teks\s+di\s+sini)\b/i;

const AI_CLICHE_PATTERNS: ReadonlyArray<{ regex: RegExp; suggestion: string }> = [
  {
    regex: /\bdi\s+era\s+digital\s+yang\s+serba\s+cepat\b/i,
    suggestion: 'Remove Indonesian AI cliché opener; lead directly with the user benefit or concrete product fact.'
  },
  {
    regex: /\b(?:merupakan\s+bukti\s+nyata|menyelami\s+lebih\s+dalam|mahakarya\s+digital|gerbang\s+menuju\s+masa\s+depan)\b/i,
    suggestion: 'Replace generic Indonesian hype phrase with specific materials, capabilities, or user outcomes.'
  },
  {
    regex: /\bmembawa\s+pengalaman\s+[^.!?\n]{0,30}\s+ke\s+tingkat\s+selanjutnya\b/i,
    suggestion: 'Avoid literal English-to-Indonesian translation ("next level"); state the concrete improvement naturally.'
  },
  {
    regex: /\bin\s+today['’]s\s+fast-paced\s+digital\s+world\b/i,
    suggestion: 'Remove generic AI cliché opener; lead with the concrete product value.'
  },
  {
    regex: /\b(?:delve\s+into|tapestry\s+of|unleash\s+your|supercharge\s+your|testament\s+to|seamless\s+synergy)\b/i,
    suggestion: 'Replace overused AI vocabulary with plain, specific English (WCAG 2.2 plain language).'
  },
  {
    regex: /\belevate\s+your\s+[^.!?\n]{0,25}\s+experience\b/i,
    suggestion: 'Replace vague "elevate your experience" copy with a specific user outcome.'
  }
];

const GENERIC_CTA_EXACT_REGEX =
  /^(?:click\s+here|klik\s+di\s+sini|read\s+more|baca\s+selengkapnya|learn\s+more|submit)$/i;

const INTERACTIVE_CTA_TAGS = new Set(['a', 'button']);

function buildSnippet(text: string, matchIndex: number, matchLength: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= 96) return normalized;
  const start = Math.max(0, matchIndex - 24);
  const end = Math.min(normalized.length, matchIndex + matchLength + 48);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < normalized.length ? '…' : '';
  return `${prefix}${normalized.slice(start, end).trim()}${suffix}`;
}

/**
 * Pure, zero-dependency, zero-LLM-token UI content copy auditor (Modules #13 & #17).
 * - Hard-blocks ("error") forbidden "3D" words/sentences in visible UI copy (when forbid3DCopy !== false)
 *   and placeholder text (Lorem ipsum / TBD / TODO:).
 * - Reports ("warning") Indonesian/English AI-slop clichés and non-descriptive WCAG 2.2 CTAs without false-positive blocks.
 */
export function auditContentCopy(
  samples: readonly VisibleTextSample[],
  options: ContentCopyAuditOptions = {}
): ContentCopyAuditResult {
  const forbid3DCopy = options.forbid3DCopy ?? true;
  const issues: ContentCopyIssue[] = [];
  const seenKeys = new Set<string>();

  const pushUnique = (issue: ContentCopyIssue): void => {
    const key = `${issue.category}|${issue.selector}|${issue.matchedText.toLowerCase()}`;
    if (seenKeys.has(key) || issues.length >= 40) return;
    seenKeys.add(key);
    issues.push(issue);
  };

  for (const sample of samples) {
    const text = sample.text.replace(/\s+/g, ' ').trim();
    if (!text) continue;

    if (forbid3DCopy) {
      const m3d = FORBIDDEN_3D_COPY_REGEX.exec(text);
      if (m3d) {
        pushUnique({
          selector: sample.selector,
          category: 'forbidden-3d-copy',
          severity: 'error',
          matchedText: m3d[0],
          snippet: buildSnippet(text, m3d.index, m3d[0].length),
          suggestion: 'Remove "3D" / "tiga dimensi" / "three-dimensional" / "WebGL" / "Three.js" from user-facing UI content; describe the real product benefit or craft instead.'
        });
      }
    }

    const mPlaceholder = PLACEHOLDER_COPY_REGEX.exec(text);
    if (mPlaceholder) {
      pushUnique({
        selector: sample.selector,
        category: 'placeholder-copy',
        severity: 'error',
        matchedText: mPlaceholder[0],
        snippet: buildSnippet(text, mPlaceholder.index, mPlaceholder[0].length),
        suggestion: 'Replace placeholder copy (Lorem ipsum / TBD / TODO) with authentic product copy.'
      });
    }

    for (const pattern of AI_CLICHE_PATTERNS) {
      const mCliche = pattern.regex.exec(text);
      if (mCliche) {
        pushUnique({
          selector: sample.selector,
          category: 'ai-cliche-copy',
          severity: 'warning',
          matchedText: mCliche[0],
          snippet: buildSnippet(text, mCliche.index, mCliche[0].length),
          suggestion: pattern.suggestion
        });
        break;
      }
    }

    if (INTERACTIVE_CTA_TAGS.has(sample.tag.toLowerCase()) && GENERIC_CTA_EXACT_REGEX.test(text)) {
      pushUnique({
        selector: sample.selector,
        category: 'generic-cta',
        severity: 'warning',
        matchedText: text,
        snippet: text,
        suggestion: 'Use a specific verb + object CTA label (e.g. "Simpan perubahan" / "Save changes") to satisfy WCAG 2.4.4.'
      });
    }
  }

  let errorCount = 0;
  let warningCount = 0;
  let forbidden3DCount = 0;
  let placeholderCount = 0;
  let clicheCount = 0;

  for (const issue of issues) {
    if (issue.severity === 'error') errorCount++;
    else warningCount++;
    if (issue.category === 'forbidden-3d-copy') forbidden3DCount++;
    else if (issue.category === 'placeholder-copy') placeholderCount++;
    else if (issue.category === 'ai-cliche-copy') clicheCount++;
  }

  return {
    issues,
    errorCount,
    warningCount,
    forbidden3DCount,
    placeholderCount,
    clicheCount
  };
}
