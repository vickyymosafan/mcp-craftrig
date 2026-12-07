import path from 'node:path';

const TS_JS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.astro']);
const CSS_EXTENSIONS = new Set(['.css', '.scss', '.sass', '.less']);
const PYTHON_EXTENSIONS = new Set(['.py']);

const TS_EXPORT_PATTERNS: ReadonlyArray<{ kind: string; regex: RegExp }> = [
  { kind: 'fn', regex: /^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/gm },
  { kind: 'class', regex: /^\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/gm },
  { kind: 'interface', regex: /^\s*export\s+interface\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/gm },
  { kind: 'type', regex: /^\s*export\s+type\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/gm },
  { kind: 'enum', regex: /^\s*export\s+(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/gm },
  { kind: 'const', regex: /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/gm }
];

const CSS_CUSTOM_PROP_REGEX = /^\s*(--[a-zA-Z0-9_-]{2,48})\s*:/gm;
const PYTHON_SYMBOL_PATTERNS: ReadonlyArray<{ kind: string; regex: RegExp }> = [
  { kind: 'class', regex: /^class\s+([A-Za-z][A-Za-z0-9_]*)\b/gm },
  { kind: 'fn', regex: /^(?:async\s+)?def\s+([A-Za-z][A-Za-z0-9_]*)\s*\(/gm }
];

/**
 * Pure, zero-dependency, bounded public symbol extractor for grounding downstream subagent packets.
 * Returns concise symbol labels (e.g. "fn buildCompactPacket", "interface TaskNode", "--surface-card")
 * so downstream agents see real disk-verified exports without reading every upstream file.
 */
export function extractExportedSymbols(
  sourceText: string,
  filePath: string,
  maxSymbols = 15
): string[] {
  if (!sourceText || maxSymbols <= 0) return [];
  const ext = path.extname(filePath).toLowerCase();
  const symbols: string[] = [];
  const seen = new Set<string>();

  const push = (label: string): boolean => {
    if (seen.has(label)) return false;
    seen.add(label);
    symbols.push(label);
    return symbols.length >= maxSymbols;
  };

  if (TS_JS_EXTENSIONS.has(ext)) {
    for (const { kind, regex } of TS_EXPORT_PATTERNS) {
      regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(sourceText)) !== null) {
        const name = match[1];
        if (name && push(`${kind} ${name}`)) return symbols;
      }
    }
    return symbols;
  }

  if (CSS_EXTENSIONS.has(ext)) {
    CSS_CUSTOM_PROP_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = CSS_CUSTOM_PROP_REGEX.exec(sourceText)) !== null) {
      const token = match[1];
      if (token && push(token)) return symbols;
    }
    return symbols;
  }

  if (PYTHON_EXTENSIONS.has(ext)) {
    for (const { kind, regex } of PYTHON_SYMBOL_PATTERNS) {
      regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(sourceText)) !== null) {
        const name = match[1];
        if (name && !name.startsWith('_') && push(`${kind} ${name}`)) return symbols;
      }
    }
    return symbols;
  }

  return symbols;
}
