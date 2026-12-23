import { z } from "zod";
import { Text, View } from "react-native";
import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";

const loopRunSchema = z.object({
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

type LoopRunCardData = z.infer<typeof loopRunSchema>;

const notificationSchema = z.object({
  notificationId: z.string(),
  sequence: z.number(),
  kind: z.enum(["task-report", "task-abort", "progress", "loop"]),
  createdAtMs: z.number(),
  title: z.string().nullable(),
  body: z.string(),
});

type NotificationCardData = z.infer<typeof notificationSchema>;

function NotificationCard({ item, theme }: PluginTimelineItemProps<NotificationCardData>) {
  const notification = item.data;
  const title =
    notification.title ??
    {
      "task-report": "task の報告",
      "task-abort": "task の中断",
      progress: "実行中の進捗",
      loop: "Loop 通知",
    }[notification.kind];

  return (
    <View style={{ gap: 6, paddingVertical: 2 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "baseline",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <Text selectable style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
          {title}
        </Text>
        <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {new Date(notification.createdAtMs).toLocaleString()}
        </Text>
      </View>
      <Text selectable style={{ color: theme.colors.foreground, fontSize: 13, lineHeight: 19 }}>
        {notification.body}
      </Text>
    </View>
  );
}

const notificationGapSchema = z.object({
  fromSequence: z.number(),
  throughSequence: z.number(),
  reason: z.literal("notification_history_retention"),
});

type NotificationGapCardData = z.infer<typeof notificationGapSchema>;

function NotificationGapCard({ item, theme }: PluginTimelineItemProps<NotificationGapCardData>) {
  return (
    <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
      通知履歴の保持上限により、一部の通知が省略されました（{item.data.fromSequence}〜{item.data.throughSequence}）。
    </Text>
  );
}

// timeline card は web/iOS/Android の全 client で描画されるため、DOM 固有のタグではなく
// React Native プリミティブ（View/Text）と theme 色を使う。HTML タグは RN でクラッシュする。
function LoopRunCard({ item, theme }: PluginTimelineItemProps<LoopRunCardData>) {
  const run = item.data;
  const goalKeys = run.goalKeys.length === 0 ? "なし" : run.goalKeys.join("、");
  return (
    <View style={{ gap: 8, paddingVertical: 2 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "baseline",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <Text selectable style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>
          Loop · {run.decision}
        </Text>
        <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {new Date(run.decidedAt).toLocaleString()}
        </Text>
      </View>
      <Text selectable style={{ color: theme.colors.foreground, fontSize: 13, lineHeight: 19 }}>
        {run.summary}
      </Text>
      <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
        {run.reason}
      </Text>
      <View style={{ gap: 3 }}>
        <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          情報源: {run.source}
        </Text>
        <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          対象 goal: {goalKeys}
        </Text>
        <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          未処理 occurrence: {run.missedOccurrences}
        </Text>
        <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          dispatch: {run.dispatched ? "済み" : "未実施"}
        </Text>
      </View>
    </View>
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
  hint: z.string(),
});

type ModelListCardData = z.infer<typeof modelListSchema>;

function ModelListCard({ item, theme }: PluginTimelineItemProps<ModelListCardData>) {
  const list = item.data;
  return (
    <View style={{ gap: 12, paddingVertical: 2 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "baseline",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <Text selectable style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>
          選択できる model（{list.total}）
        </Text>
        <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {list.shown} 件を表示{list.overflow > 0 ? `・ほか ${list.overflow} 件` : ""}
        </Text>
      </View>
      {list.groups.map((group) => {
        return (
          <View key={group.provider} style={{ gap: 6 }}>
            <Text selectable style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
              {group.provider}（{group.models.length}）
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {group.models.map((model) => {
                return (
                  <View
                    key={model.id}
                    style={{
                      backgroundColor: model.current ? theme.colors.accent : theme.colors.surface2,
                      borderRadius: 6,
                      paddingHorizontal: 8,
                      paddingVertical: 3,
                    }}
                  >
                    <Text
                      selectable
                      style={{
                        color: model.current ? theme.colors.accentForeground : theme.colors.foreground,
                        fontSize: 12,
                      }}
                    >
                      {model.id}
                      {model.current ? "（current）" : ""}
                    </Text>
                  </View>
                );
              })}
            </View>
          </View>
        );
      })}
      <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        {list.hint}
      </Text>
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addTimelineRenderer({
      kind: "loop-run",
      version: 1,
      schema: loopRunSchema,
      Component: LoopRunCard,
    }),
    client.addTimelineRenderer({
      kind: "notification",
      version: 1,
      schema: notificationSchema,
      Component: NotificationCard,
    }),
    client.addTimelineRenderer({
      kind: "notification-gap",
      version: 1,
      schema: notificationGapSchema,
      Component: NotificationGapCard,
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
