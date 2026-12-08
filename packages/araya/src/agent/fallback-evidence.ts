const RETRYABLE_STATUS = new Set([401, 403, 408, 425, 429, 500, 502, 503, 504]);
const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
]);
const MODEL_CODES = new Set(["model_not_found", "model_not_loaded", "model_unavailable"]);

function codeOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const code: unknown = Reflect.get(value, "code");
  return typeof code === "string" ? code : undefined;
}

async function readErrorCode(response: Response): Promise<string | undefined> {
  if (!response.body || !response.headers.get("content-type")?.includes("json")) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  const timer = setTimeout(() => {
    void reader.cancel().catch(() => {});
  }, 500);
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 65536) return undefined;
      text += decoder.decode(chunk.value, { stream: true });
    }
    const payload: unknown = JSON.parse(text + decoder.decode());
    if (typeof payload !== "object" || payload === null) return undefined;
    return codeOf(Reflect.get(payload, "error"));
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
}

export function createFallbackEvidence(originalFetch: typeof fetch) {
  let status: number | undefined;
  let code: string | undefined;
  let networkCode: string | undefined;
  const observedFetch: typeof fetch = async (input, init) => {
    status = undefined;
    code = undefined;
    networkCode = undefined;
    try {
      const response = await originalFetch(input, init);
      status = response.status;
      if (status === 404) code = await readErrorCode(response.clone());
      return response;
    } catch (error) {
      const cause =
        typeof error === "object" && error !== null ? Reflect.get(error, "cause") : undefined;
      networkCode = codeOf(error) ?? codeOf(cause);
      throw error;
    }
  };
  return {
    fetch: observedFetch,
    recordStatus(value: number) {
      status = value;
    },
    recordFailure(value: unknown) {
      if (typeof value !== "object" || value === null) return;
      const candidate: unknown = Reflect.get(value, "status") ?? Reflect.get(value, "statusCode");
      if (typeof candidate === "number") status = candidate;
      code = codeOf(value);
      const cause: unknown = Reflect.get(value, "cause");
      networkCode = codeOf(cause) ?? code;
    },
    shouldFallback() {
      return (
        (status !== undefined && RETRYABLE_STATUS.has(status)) ||
        (status === 404 && code !== undefined && MODEL_CODES.has(code)) ||
        (status === undefined && networkCode !== undefined && NETWORK_CODES.has(networkCode))
      );
    },
  };
}
