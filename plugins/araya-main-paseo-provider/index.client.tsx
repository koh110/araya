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

const modelListSchema = z.object({
  kind: z.literal("model-list"),
  total: z.number(),
  shown: z.number(),
  overflow: z.number(),
  current: z.object({ provider: z.string(), id: z.string() }).nullable(),
  groups: z.array(
    z.object({
      provider: z.string(),
      models: z.array(z.object({ id: z.string(), current: z.boolean() })),
    }),
  ),
});

type ModelListCardData = z.infer<typeof modelListSchema>;

function ModelListCard({ item }: PluginTimelineItemProps<ModelListCardData>) {
  const list = item.data;

  return (
    <article aria-label="選択できる model の一覧">
      <header>
        <strong>選択できる model（{list.total}）</strong>
        <span>
          {list.shown} 件を表示{list.overflow > 0 ? `・ほか ${list.overflow} 件` : ""}
        </span>
      </header>
      {list.groups.map((group) => {
        return (
          <section key={group.provider} aria-label={`${group.provider} の model`}>
            <h4>
              {group.provider}（{group.models.length}）
            </h4>
            <ul>
              {group.models.map((model) => {
                return (
                  <li key={model.id}>
                    {model.id}
                    {model.current ? "（current）" : ""}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </article>
  );
}

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addTimelineRenderer({
      kind: "hoot-run",
      version: 1,
      schema: hootRunSchema,
      Component: HootRunCard,
    }),
    client.addTimelineRenderer({
      kind: "model-list",
      version: 1,
      schema: modelListSchema,
      Component: ModelListCard,
    }),
  ];

  return () => {
    for (const cleanup of cleanups) {
      void cleanup();
    }
  };
}