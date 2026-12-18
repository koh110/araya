// 判断待ちコンテンツのGitHub参照lint。
// 人間は判断待ちカードから参照先を即座にたどれる必要があるため、
// bareな #番号 や owner/repo#番号 は追跡不能な参照として扱う。
// フルURLとURL付きMarkdownリンクは追跡可能とみなす。非ブロック: 警告のみを返す。

// Markdownリンクはbare URLより先にマスクする（リンクテキスト内の #番号 を
// リンク先URLのマスクより先に消さないと誤検出する）。
const TRACEABLE_PATTERNS: readonly RegExp[] = [
  /\[[^\]\n]*\]\(https?:[^)\n]*\)/gu,
  /https?:\/\/[^\s<>)\]"`]+/gu,
];

const UNTRACEABLE_REFERENCE_PATTERN = /(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+/gu;

export type UntraceableGitHubReference = {
  field: string;
  tokens: string[];
}

export type DecisionReferenceContent = {
  question: string;
  context: string;
  choices: ReadonlyArray<{ label: string; reply: string }>;
}

export function findUntraceableGitHubReferences(text: string): string[] {
  let masked = text;
  for (const pattern of TRACEABLE_PATTERNS) {
    masked = masked.replace(pattern, (match) => {return " ".repeat(match.length)});
  }
  return [...new Set([...masked.matchAll(UNTRACEABLE_REFERENCE_PATTERN)].map((match) => {return match[0]}))];
}

export function lintDecisionReferences(content: DecisionReferenceContent): UntraceableGitHubReference[] {
  const fields: Array<{ field: string; text: string }> = [
    { field: "question", text: content.question },
    { field: "context", text: content.context },
  ];
  content.choices.forEach((choice, index) => {
    fields.push({ field: `choices[${index}].label`, text: choice.label });
    fields.push({ field: `choices[${index}].reply`, text: choice.reply });
  });
  const findings: UntraceableGitHubReference[] = [];
  for (const { field, text } of fields) {
    const tokens = findUntraceableGitHubReferences(text);
    if (tokens.length > 0) findings.push({ field, tokens });
  }
  return findings;
}

export function describeUntraceableReferences(findings: readonly UntraceableGitHubReference[]): string {
  return findings.map((finding) => {return `${finding.field}: ${finding.tokens.join(", ")}`}).join(" / ");
}

export const FULL_URL_REFERENCE_GUIDANCE =
  "GitHub参照（Issue・PR・run・commit・fileなど）は、読者がそのまま開けるフルURL（例: https://github.com/<owner>/<repo>/pull/<n> 、…/actions/runs/<id> 、…/commit/<sha> ）で必ず書くこと。番号やkeyだけにはしないこと。";