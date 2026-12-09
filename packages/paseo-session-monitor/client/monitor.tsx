import { useRpc } from "@getpaseo/plugin/client";
import type { PluginClientContext, PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { SessionSummary } from "../shared/core/agent-db.ts";
import { hootOverviewRpc, listSessionsRpc, tailSessionRpc } from "../shared/monitor.ts";

const SESSION_POLL_MS = 5_000;
const TAIL_POLL_MS = 5_000;
const HOOT_POLL_MS = 30_000;

const STATE_LABEL: Record<SessionSummary["state"], string> = {
  running: "実行中",
  waiting: "待ち",
  idle: "待機",
  finished: "終了",
};

function stateColor(theme: PluginScreenProps["theme"], state: SessionSummary["state"]): string {
  switch (state) {
    case "running":
      return theme.colors.statusSuccess;
    case "waiting":
      return theme.colors.statusWarning;
    case "idle":
      return theme.colors.foregroundMuted;
    case "finished":
      return theme.colors.foregroundMuted;
  }
}

function formatEpoch(ms: number | null, now: number): string {
  if (ms === null) {
    return "—";
  }
  const diff = Math.max(0, now - ms);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) {
    return "今";
  }
  if (minutes < 60) {
    return `${minutes}分前`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    return `${hours}時間前`;
  }
  return `${Math.floor(hours / 24)}日前`;
}

function formatClock(ms: number | null): string {
  if (ms === null) {
    return "--:--";
  }
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function StateBadge({ theme, state }: { theme: PluginScreenProps["theme"]; state: SessionSummary["state"] }) {
  return (
    <View style={{ backgroundColor: stateColor(theme, state), borderRadius: 6, paddingHorizontal: 7, paddingVertical: 2, alignSelf: "flex-start" }}>
      <Text style={{ color: theme.colors.surface0, fontSize: 11, fontWeight: "700" }}>{STATE_LABEL[state]}</Text>
    </View>
  );
}

function SessionRow({
  theme,
  session,
  selected,
  now,
  onPress,
}: {
  theme: PluginScreenProps["theme"];
  session: SessionSummary;
  selected: boolean;
  now: number;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`セッション ${session.conversationId} ${STATE_LABEL[session.state]}`}
      onPress={onPress}
      style={{
        gap: 4,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        borderWidth: 1,
        borderRadius: 8,
        padding: 10,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name={session.role === "main" ? "Bot" : "Users"} size={14} />
        <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontWeight: "700", flex: 1 }}>
          {session.role === "main" ? "Main" : (session.name ?? `child #${session.conversationId}`)}
        </Text>
        <StateBadge theme={theme} state={session.state} />
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        最終活動 {formatEpoch(session.lastActivityAt, now)} · task {session.activeTaskCount}進行 / {session.terminalTaskCount}終了
      </Text>
    </Pressable>
  );
}

function MonitorScreen({ theme }: PluginScreenProps) {
  const listSessions = useRpc(listSessionsRpc);
  const tailSession = useRpc(tailSessionRpc);
  const fetchHoot = useRpc(hootOverviewRpc);
  const [selectedConversationId, setSelectedConversationId] = useState<number | null>(null);

  const now = Date.now();
  const sessionsQuery = useQuery({
    queryKey: ["session-monitor", "sessions"],
    queryFn: () => listSessions({}),
    refetchInterval: SESSION_POLL_MS,
    refetchIntervalInBackground: false,
  });
  const tailQuery = useQuery({
    queryKey: ["session-monitor", "tail", selectedConversationId],
    queryFn: () => tailSession({ conversationId: selectedConversationId as number, limit: 40 }),
    enabled: selectedConversationId !== null,
    refetchInterval: TAIL_POLL_MS,
    refetchIntervalInBackground: false,
  });
  const hootQuery = useQuery({
    queryKey: ["session-monitor", "hoot"],
    queryFn: () => fetchHoot({}),
    refetchInterval: HOOT_POLL_MS,
    refetchIntervalInBackground: false,
  });

  const sessions = sessionsQuery.data?.sessions ?? [];
  const overview = hootQuery.data?.overview ?? null;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0, padding: 12, gap: 12 }}>
      {overview !== null && (
        <View style={{ gap: 4, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 8, padding: 10, backgroundColor: theme.colors.surface1 }}>
          <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>HOOT</Text>
          {!overview.available ? (
            <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
              {overview.warnings[0] ?? "HOOT の状態を読み込めませんでした"}
            </Text>
          ) : (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {overview.settings.enabled === null
                ? "状態不明"
                : overview.settings.enabled
                  ? `有効 (${overview.settings.mode ?? "mode 不明"} / tick ${overview.settings.tickMinutes ?? "?"}分)`
                  : "無効"}
              {" · "}goal {overview.goals.length}件
              {" · "}承認待ち proposal {overview.pendingProposals.length}件
              {" · "}run {overview.recentRuns.count}回 (最終 {formatEpoch(overview.recentRuns.lastRunAt === null ? null : Date.parse(overview.recentRuns.lastRunAt), now)})
              {overview.loop.consecutiveFailures !== null && overview.loop.consecutiveFailures > 0
                ? ` · 連続失敗 ${overview.loop.consecutiveFailures}回`
                : ""}
            </Text>
          )}
          {overview.pendingProposals.map((proposal) => (
            <Text key={proposal.key} style={{ color: theme.colors.statusWarning, fontSize: 12 }} numberOfLines={2}>
              承認待ち: {proposal.decision || proposal.key} ({proposal.goalKeys.length} goal)
            </Text>
          ))}
          {overview.goals.map((goal) => (
            <Text key={goal.key} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }} numberOfLines={1}>
              goal [{goal.status}] {goal.objective}
            </Text>
          ))}
        </View>
      )}

      <View style={{ flex: 1, gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>
          セッション ({sessions.length})
          {sessionsQuery.isError ? " · 読み込み失敗" : ""}
        </Text>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 6 }}>
          {(sessionsQuery.data?.warnings ?? []).map((warning) => (
            <Text key={warning} style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
              {warning}
            </Text>
          ))}
          {sessions.map((session) => (
            <SessionRow
              key={session.conversationId}
              theme={theme}
              session={session}
              selected={session.conversationId === selectedConversationId}
              now={now}
              onPress={() => setSelectedConversationId(session.conversationId)}
            />
          ))}
        </ScrollView>
      </View>

      {selectedConversationId !== null && (
        <View style={{ flex: 1, gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text style={{ color: theme.colors.foreground, fontWeight: "700", flex: 1 }}>
              直近アクション #{selectedConversationId}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="閉じる"
              onPress={() => setSelectedConversationId(null)}
              style={{ borderColor: theme.colors.border, borderWidth: 1, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 2 }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>閉じる</Text>
            </Pressable>
          </View>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 4 }}>
            {(tailQuery.data?.entries ?? []).map((entry) => (
              <View key={entry.entryId} style={{ gap: 2 }}>
                <Text style={{ color: entry.isError === true ? theme.colors.statusDanger : theme.colors.foregroundMuted, fontSize: 11 }}>
                  {formatClock(entry.timestamp)} · {entry.kind}
                  {entry.toolName !== null ? ` · ${entry.toolName}` : ""}
                </Text>
                <Text
                  numberOfLines={3}
                  style={{
                    color: entry.isError === true ? theme.colors.statusDanger : theme.colors.foreground,
                    fontSize: 12,
                  }}
                >
                  {entry.summary}
                </Text>
              </View>
            ))}
            {tailQuery.isError && (
              <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>entry を読み込めませんでした</Text>
            )}
          </ScrollView>
        </View>
      )}
    </View>
  );
}

function MonitorSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Activity"
      active={currentScreen?.screenId === "monitor"}
      onPress={() => openScreen({ screenId: "monitor" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "monitor", title: "セッションモニター", Component: MonitorScreen });
  client.addSidebarHeaderItem({ id: "session-monitor", title: "セッションモニター", Component: MonitorSidebarItem });
  return () => {};
}
