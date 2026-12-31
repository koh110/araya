/**
 * tail 表示向けの秘密情報 redaction。
 *
 * Araya 本体の redactor (`packages/araya/src/infrastructure/redaction.ts`) は
 * process 環境変数の秘密値を基準にしているため、plugin は standalone package で
 * あり本体から import できない。代わりに既知の token 形式と key=value 形式の
 * 秘密らしき値をパターンでマスクする。
 */

const REDACTED = '[REDACTED]'

const PATTERNS: ReadonlyArray<{ pattern: RegExp; replace: string }> = [
  // OpenAI / Anthropic 風 API key
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replace: REDACTED },
  { pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, replace: REDACTED },
  // GitHub token (classic: ghp_/gho_/ghu_/ghs_/ghr_, fine-grained: github_pat_)
  { pattern: /\bgh[opusr]_[A-Za-z0-9]{20,}\b/g, replace: REDACTED },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replace: REDACTED },
  // AWS access key id (AKIA=通常 / ASIA=一時) は 20 文字固定
  { pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: REDACTED },
  // PEM private key ブロックは中身ごと丸ごと (複数行) マスク
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replace: REDACTED,
  },
  // Discord webhook URL の末尾 token を含む URL 全体をマスク
  {
    pattern: /https:\/\/(?:discord\.com|discordapp\.com)\/api\/webhooks\/\d{10,}\/[A-Za-z0-9_-]+/g,
    replace: REDACTED,
  },
  // Slack token
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replace: REDACTED },
  // JWT
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replace: REDACTED },
  // Authorization header / Bearer token
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}=*/gi, replace: `Bearer ${REDACTED}` },
  // 秘密らしき env 名への代入
  {
    pattern:
      /\b((?:[A-Za-z0-9_]*(?:token|password|passwd|secret|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_]*)\s*[=:]\s*)(["']?)([^\s"',;]{6,})\2/gi,
    replace: `$1$2${REDACTED}$2`,
  },
  // URL の userinfo (user:password@host)
  { pattern: /\/\/([^/\s@]+)@/g, replace: `//${REDACTED}@` },
]

export function redactSecrets(text: string) {
  let out = text
  for (const { pattern, replace } of PATTERNS) {
    out = out.replace(pattern, replace)
  }
  return out
}

export function truncate(text: string, maxLength: number) {
  if (text.length <= maxLength) {
    return text
  }
  return `${text.slice(0, Math.max(0, maxLength - 1))}…`
}
