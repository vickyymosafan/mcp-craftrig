export interface SecretLeakFinding {
  path: string;
  ruleId: string;
  line: number;
  redactedMatch: string;
  severity: 'critical';
}

interface SecretRule {
  id: string;
  pattern: RegExp;
}

const SECRET_RULES: readonly SecretRule[] = [
  { id: 'aws-access-key', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: 'github-pat', pattern: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/g },
  { id: 'stripe-live-key', pattern: /\bsk_live_[A-Za-z0-9]{16,}\b/g },
  { id: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'openai-api-key', pattern: /\bsk-proj-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'anthropic-api-key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'private-key-block', pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g }
];

const PLACEHOLDER_HINT = /(?:YOUR_|EXAMPLE|PLACEHOLDER|DUMMY|FAKE|REPLACE_ME|INSERT_|SAMPLE_KEY|xxxx)/i;

const SENSITIVE_FILE_ALLOWLIST = /(?:^|\/)\.env\.(?:example|sample|template|dist|test)$/i;
const SENSITIVE_FILE_PATTERN = /(?:^|\/)(?:\.env(?:\.[^/]+)?|id_rsa|id_ed25519)$|\.(?:pem|p12|pfx|key)$/i;

export function isSensitiveSecretFilePath(relativePath: string): boolean {
  const posix = relativePath.replace(/\\/g, '/').trim();
  if (!posix || SENSITIVE_FILE_ALLOWLIST.test(posix)) return false;
  return SENSITIVE_FILE_PATTERN.test(posix);
}

function redactSecret(raw: string): string {
  if (raw.startsWith('-----BEGIN')) return '-----BEGIN [REDACTED] PRIVATE KEY-----';
  if (raw.length <= 10) return '****';
  return `${raw.slice(0, 4)}****${raw.slice(-4)}`;
}

export function scanTextForSecrets(relativePath: string, content: string, maxFindings = 10): SecretLeakFinding[] {
  const findings: SecretLeakFinding[] = [];
  if (!content) return findings;

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i]!;
    if (!lineText || lineText.length > 4000) continue;
    for (const rule of SECRET_RULES) {
      rule.pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.pattern.exec(lineText)) !== null) {
        const token = match[0];
        if (PLACEHOLDER_HINT.test(token)) continue;
        findings.push({
          path: relativePath,
          ruleId: rule.id,
          line: i + 1,
          redactedMatch: redactSecret(token),
          severity: 'critical'
        });
        if (findings.length >= maxFindings) return findings;
      }
    }
  }

  return findings;
}
