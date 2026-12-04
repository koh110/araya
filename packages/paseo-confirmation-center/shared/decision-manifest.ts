import { z } from "zod";

export const decisionManifestSchema = z.object({
  version: z.literal(1),
  decisions: z.array(z.object({
    id: z.string().min(1).max(120),
    title: z.string().min(1).max(240),
    question: z.string().min(1).max(1200),
    context: z.string().max(6000).default(""),
    choices: z.array(z.object({ id: z.string().min(1).max(80), label: z.string().min(1).max(180), reply: z.string().min(1).max(2000) })).max(12).default([]),
    allowFreeform: z.boolean().default(true),
  })).max(50),
});

export type DecisionRequest = z.output<typeof decisionManifestSchema>["decisions"][number];

const blockPattern = /```paseo-decision-inbox-v1\s*\n([\s\S]*?)\n```/gu;

export function parseDecisionManifest(output: string): { decisions: DecisionRequest[]; malformed: boolean } {
  const matches = [...output.matchAll(blockPattern)];
  if (matches.length === 0) return { decisions: [], malformed: false };
  const latest = matches.at(-1)?.[1];
  if (!latest) return { decisions: [], malformed: true };
  try {
    const parsed: unknown = JSON.parse(latest);
    const result = decisionManifestSchema.safeParse(parsed);
    if (!result.success) return { decisions: [], malformed: true };
    const unique = new Map<string, DecisionRequest>();
    for (const decision of result.data.decisions) unique.set(decision.id, decision);
    return { decisions: [...unique.values()], malformed: false };
  } catch {
    return { decisions: [], malformed: true };
  }
}
