import { z } from "zod";
import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";

const hootRunSchema = z.object({
  occurrenceKey: z.string(),
  plannedAt: z.string(),
  decidedAt: z.string(),
  source: z.string(),
  decision: z.string(),
  reason: z.string(),
  summary: z.string(),
  goalKeys: z.array(z.string()),
  missedOccurrences: z.number(),
  dispatched: z.boolean(),
});

type HootRunCardData = z.infer<typeof hootRunSchema>;

function HootRunCard({ item }: PluginTimelineItemProps<HootRunCardData>) {
  const run = item.data;

  return (
    <article aria-label="HOOT heartbeat の実行結果">
      <header>
        <strong>HOOT · {run.decision}</strong>
        <time dateTime={run.decidedAt}>{new Date(run.decidedAt).toLocaleString()}</time>
      </header>
      <p>{run.summary}</p>
      <p>{run.reason}</p>
      <dl>
        <dt>情報源</dt>
        <dd>{run.source}</dd>
        <dt>対象 goal</dt>
        <dd>
          {run.goalKeys.length === 0
            ? "なし"
            : run.goalKeys.map((goalKey) => {
                return <span key={goalKey}>{goalKey} </span>;
              })}
        </dd>
        <dt>未処理 occurrence</dt>
        <dd>{run.missedOccurrences}</dd>
        <dt>dispatch</dt>
        <dd>{run.dispatched ? "済み" : "未実施"}</dd>
      </dl>
    </article>
  );
}

export default function contribute(client: PluginClientContext) {
  return client.addTimelineRenderer({
    kind: "hoot-run",
    version: 1,
    schema: hootRunSchema,
    Component: HootRunCard,
  });
}
