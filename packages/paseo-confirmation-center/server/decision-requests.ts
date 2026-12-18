import { homedir } from "node:os";
import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";

const agentDecisionRequestSchema = z.object({
  id: z.string().uuid(),
  agentId: z.string().optional(),
  agentName: z.string().min(1).max(240).default("Hermes agent"),
  title: z.string().min(1).max(240),
  question: z.string().min(1).max(1200),
  context: z.string().max(6000),
  choices: z.array(z.object({ id: z.string(), label: z.string(), reply: z.string() })).max(12),
  createdAt: z.string(),
  status: z.enum(["pending", "answered", "expired"]),
  answer: z.string().max(4000).optional(),
});
const agentDecisionOutcomeSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("answered"), answer: z.string().min(1).max(4000) }),
  z.object({ status: z.literal("expired") }),
]);

export type AgentDecisionRequest = z.output<typeof agentDecisionRequestSchema>;

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function requestDirectory(): string {
  return join(
    resolve(process.env.ARAYA_DATA_DIR?.trim() || join(homedir(), ".araya")),
    "decision-inbox",
    "agent-decisions",
  );
}

function requestPath(id: string): string {
  return join(requestDirectory(), `${id}.json`);
}

function outcomePath(id: string): string {
  return join(requestDirectory(), `${id}.outcome.json`);
}

async function atomicWrite(request: AgentDecisionRequest): Promise<void> {
  const directory = requestDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const path = requestPath(request.id);
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(request), { encoding: "utf8", mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function createAgentDecisionRequest(
  input: Omit<AgentDecisionRequest, "id" | "createdAt" | "status">,
): Promise<AgentDecisionRequest> {
  const request = agentDecisionRequestSchema.parse({
    ...input,
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    status: "pending",
  });
  await atomicWrite(request);
  return request;
}

export async function readAgentDecisionRequest(id: string): Promise<AgentDecisionRequest | null> {
  try {
    const request = agentDecisionRequestSchema.parse(
      JSON.parse(await readFile(requestPath(id), "utf8")),
    );
    if (request.status !== "pending") return request;
    try {
      const outcome = agentDecisionOutcomeSchema.parse(
        JSON.parse(await readFile(outcomePath(id), "utf8")),
      );
      return agentDecisionRequestSchema.parse({ ...request, ...outcome });
    } catch (error) {
      if (errorCode(error) === "ENOENT") return request;
      throw error;
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

export async function listAgentDecisionRequests(): Promise<AgentDecisionRequest[]> {
  const directory = requestDirectory();
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  const requests: AgentDecisionRequest[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name.endsWith(".outcome.json"))
      continue;
    try {
      const id = entry.name.slice(0, -".json".length);
      const request = await readAgentDecisionRequest(id);
      if (request?.status === "pending") requests.push(request);
    } catch {
      // Ignore malformed, non-actionable records; the agent tool validates its own record on read.
    }
  }
  return requests.sort((left, right) => {return left.createdAt.localeCompare(right.createdAt)});
}

export async function answerAgentDecisionRequest(
  id: string,
  answer: string,
): Promise<AgentDecisionRequest> {
  const request = await readAgentDecisionRequest(id);
  if (!request) throw new Error("判断依頼が見つかりません。");
  if (request.status !== "pending") throw new Error("この判断依頼はすでに解決済みです。");
  const outcome = { status: "answered", answer } as const;
  try {
    await writeFile(outcomePath(id), JSON.stringify(outcome), {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
  } catch (error) {
    if (errorCode(error) === "EEXIST")
      throw new Error("この判断依頼はすでに解決済みです。");
    throw error;
  }
  return agentDecisionRequestSchema.parse({ ...request, ...outcome });
}

export async function expireAgentDecisionRequest(id: string): Promise<void> {
  const request = await readAgentDecisionRequest(id);
  if (!request || request.status !== "pending") return;
  await writeFile(outcomePath(id), JSON.stringify({ status: "expired" }), {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
}
