import type { LoopInjectSummary } from "./types.ts";

export function injectAuthorizerLabel(authorizedBy: string | null): string {
  if (authorizedBy === "human") {
    return "人間";
  }
  if (authorizedBy === "mode_active") {
    return "mode=active";
  }
  return "承認元不明";
}

export function injectDeliveryLabel(request: LoopInjectSummary): string {
  const authorizer = injectAuthorizerLabel(request.authorizedBy);
  const attempts = request.attempts === null ? "不明" : `${request.attempts}回`;
  switch (request.status) {
    case "pending":
      return `main 会話へ未配送 · ${authorizer}が承認済み · 試行 ${attempts}`;
    case "failed":
      return `main 会話への配送失敗 · ${authorizer}が承認済み · 試行 ${attempts}`;
    case "injected":
      return `main 会話へ配送済み ${request.injectedAt ?? "時刻不明"}`;
    default:
      return `Inject 状態不明（${request.status || "不明"}） · ${authorizer}が承認済み · 試行 ${attempts}`;
  }
}
