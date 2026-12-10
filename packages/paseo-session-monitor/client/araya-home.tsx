import { useRpc } from "@getpaseo/plugin/client";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { HootOverview, SessionSummary, TailEntry } from "../shared/core/types.ts";
import { hootOverviewRpc, listSessionsRpc, tailSessionRpc } from "../shared/monitor.ts";
import { staleDataWarning } from "./query-status.ts";

const SESSION_POLL_MS = 5_000;
const TAIL_POLL_MS = 5_000;
const HOOT_POLL_MS = 30_000;

const VIEW_TABS = [
  { id: "home", label: "ホーム" },
  { id: "sessions", label: "セッション" },
  { id: "hoot", label: "HOOT" },
] as const;

// Paseo >=0.18.2 の全hostで React 19.2+ が保証されないため、画面切替は条件付き描画にする。

type ViewId = (typeof VIEW_TABS)[number]["id"];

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

function StateBadge({
  theme,
  state,
}: {
  theme: PluginScreenProps["theme"];
  state: SessionSummary["state"];
}) {
  return (
    <View
      style={{
        backgroundColor: stateColor(theme, state),
        borderRadius: 6,
        paddingHorizontal: 7,
        paddingVertical: 2,
        alignSelf: "flex-start",
      }}
    >
      <Text style={{ color: theme.colors.surface0, fontSize: 11, fontWeight: "700" }}>
        {STATE_LABEL[state]}
      </Text>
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
      accessibilityState={{ selected }}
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
        <Text
          style={{ color: theme.colors.foreground, fontWeight: "700", flex: 1 }}
          numberOfLines={1}
        >
          {session.role === "main" ? "Main" : (session.name ?? `child #${session.conversationId}`)}
        </Text>
        <StateBadge theme={theme} state={session.state} />
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        最終活動 {formatEpoch(session.lastActivityAt, now)} · task {session.activeTaskCount}進行 /{" "}
        {session.terminalTaskCount}終了
      </Text>
    </Pressable>
  );
}

function ViewTabs({
  theme,
  activeView,
  onSelect,
}: {
  theme: PluginScreenProps["theme"];
  activeView: ViewId;
  onSelect(view: ViewId): void;
}) {
  return (
    <View style={{ flexDirection: "row", gap: 6 }}>
      {VIEW_TABS.map((tab) => {
        const selected = activeView === tab.id;
        return (
          <Pressable
            key={tab.id}
            accessibilityRole="button"
            accessibilityLabel={`${tab.label}ビュー`}
            accessibilityState={{ selected }}
            onPress={() => onSelect(tab.id)}
            style={{
              flex: 1,
              alignItems: "center",
              borderColor: selected ? theme.colors.accent : theme.colors.border,
              borderWidth: 1,
              borderRadius: 8,
              paddingVertical: 9,
              backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
            }}
          >
            <Text
              style={{
                color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontWeight: selected ? "700" : "500",
              }}
            >
              {tab.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function hootStatus(overview: HootOverview): string {
  if (overview.settings.enabled === null) {
    return "状態不明";
  }
  return overview.settings.enabled
    ? `有効 · ${overview.settings.mode ?? "mode 不明"} · tick ${overview.settings.tickMinutes ?? "?"}分`
    : "無効";
}

function OverviewView({
  theme,
  sessions,
  sessionsLoading,
  sessionsError,
  sessionWarnings,
  overview,
  hootLoading,
  hootError,
  now,
  onSelectSession,
  onOpenHoot,
}: {
  theme: PluginScreenProps["theme"];
  sessions: readonly SessionSummary[];
  sessionsLoading: boolean;
  sessionsError: boolean;
  sessionWarnings: readonly string[];
  overview: HootOverview | null;
  hootLoading: boolean;
  hootError: boolean;
  now: number;
  onSelectSession(session: SessionSummary): void;
  onOpenHoot(): void;
}) {
  const mainSession = sessions.find((session) => session.role === "main") ?? null;
  const runningCount = sessions.filter((session) => session.state === "running").length;
  const waitingCount = sessions.filter((session) => session.state === "waiting").length;
  const hootStaleWarning = staleDataWarning(overview, hootError);

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 10, paddingBottom: 12 }}>
      <View style={{ gap: 4 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "700" }}>
          Araya の状態
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {sessions.length} セッション · 実行中 {runningCount} · 待ち {waitingCount}
          {sessionsError ? " · 読み込み失敗" : ""}
          {sessionsLoading && sessions.length === 0 ? " · 読み込み中…" : ""}
        </Text>
      </View>
      {sessionWarnings.map((warning, index) => {
        return (
          <Text
            key={`${index}-${warning}`}
            style={{ color: theme.colors.statusWarning, fontSize: 12 }}
          >
            {warning}
          </Text>
        );
      })}

      <View
        style={{
          gap: 8,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          padding: 10,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>Main セッション</Text>
        {mainSession === null ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            Main セッションが見つかりません。
          </Text>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Main セッションの直近アクションを開く"
            onPress={() => onSelectSession(mainSession)}
            style={{ gap: 5 }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <StateBadge theme={theme} state={mainSession.state} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                最終活動 {formatEpoch(mainSession.lastActivityAt, now)}
              </Text>
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              task {mainSession.activeTaskCount}進行 · {mainSession.waitingTaskCount}待ち ·{" "}
              {mainSession.terminalTaskCount}終了
            </Text>
            <Text style={{ color: theme.colors.accent, fontSize: 12 }}>直近アクションを表示 →</Text>
          </Pressable>
        )}
      </View>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel="HOOT ビューを開く"
        onPress={onOpenHoot}
        style={{
          gap: 6,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          padding: 10,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>HOOT</Text>
        {hootStaleWarning !== null ? (
          <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
            {hootStaleWarning}
          </Text>
        ) : null}
        {overview === null ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {hootError
              ? "状態を読み込めませんでした"
              : hootLoading
                ? "読み込み中…"
                : "状態を取得できません"}
          </Text>
        ) : !overview.available ? (
          <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
            {overview.warnings[0] ?? "HOOT の状態を読み込めませんでした"}
          </Text>
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {hootStatus(overview)} · goal {overview.goals.length}件 · 承認待ち{" "}
            {overview.pendingProposals.length}件
          </Text>
        )}
        <Text style={{ color: theme.colors.accent, fontSize: 12 }}>HOOT の詳細を表示 →</Text>
      </Pressable>
    </ScrollView>
  );
}

function HootView({
  theme,
  overview,
  isLoading,
  isError,
  now,
}: {
  theme: PluginScreenProps["theme"];
  overview: HootOverview | null;
  isLoading: boolean;
  isError: boolean;
  now: number;
}) {
  const staleWarning = staleDataWarning(overview, isError);

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 10, paddingBottom: 12 }}>
      <View style={{ gap: 4 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "700" }}>
          HOOT
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          Araya の自動運用状態 (read-only)
        </Text>
      </View>
      {staleWarning !== null ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>{staleWarning}</Text>
      ) : null}
      {overview === null ? (
        <Text
          style={{
            color: isError ? theme.colors.statusWarning : theme.colors.foregroundMuted,
            fontSize: 12,
          }}
        >
          {isError
            ? "HOOT の状態を読み込めませんでした。"
            : isLoading
              ? "読み込み中…"
              : "状態を取得できません。"}
        </Text>
      ) : !overview.available ? (
        <View
          style={{
            gap: 4,
            borderColor: theme.colors.border,
            borderWidth: 1,
            borderRadius: 8,
            padding: 10,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
            {overview.warnings[0] ?? "HOOT の状態を読み込めませんでした。"}
          </Text>
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          <View
            style={{
              gap: 4,
              borderColor: theme.colors.border,
              borderWidth: 1,
              borderRadius: 8,
              padding: 10,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>稼働状況</Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {hootStatus(overview)}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              run {overview.recentRuns.count}回 · 最終{" "}
              {formatEpoch(
                overview.recentRuns.lastRunAt === null
                  ? null
                  : Date.parse(overview.recentRuns.lastRunAt),
                now,
              )}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              1日あたり上限 {overview.settings.maxRunsPerDay ?? "不明"}回 · 観測{" "}
              {overview.loop.observationCount}件
            </Text>
            {overview.loop.consecutiveFailures !== null && overview.loop.consecutiveFailures > 0 ? (
              <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
                連続失敗 {overview.loop.consecutiveFailures}回
              </Text>
            ) : null}
          </View>

          <View
            style={{
              gap: 6,
              borderColor: theme.colors.border,
              borderWidth: 1,
              borderRadius: 8,
              padding: 10,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>
              Goals ({overview.goals.length})
            </Text>
            {overview.goals.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                goal はありません。
              </Text>
            ) : null}
            {overview.goals.map((goal) => {
              return (
                <View
                  key={goal.key}
                  style={{
                    gap: 2,
                    borderTopColor: theme.colors.border,
                    borderTopWidth: 1,
                    paddingTop: 6,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 12 }} numberOfLines={1}>
                    [{goal.status}] {goal.key}
                  </Text>
                  <Text
                    style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
                    numberOfLines={3}
                  >
                    {goal.objective}
                  </Text>
                </View>
              );
            })}
          </View>

          <View
            style={{
              gap: 6,
              borderColor: theme.colors.border,
              borderWidth: 1,
              borderRadius: 8,
              padding: 10,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>
              承認待ち proposal ({overview.pendingProposals.length})
            </Text>
            {overview.pendingProposals.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                承認待ちはありません。
              </Text>
            ) : null}
            {overview.pendingProposals.map((proposal) => {
              return (
                <View
                  key={proposal.key}
                  style={{
                    gap: 2,
                    borderTopColor: theme.colors.border,
                    borderTopWidth: 1,
                    paddingTop: 6,
                  }}
                >
                  <Text
                    style={{ color: theme.colors.statusWarning, fontSize: 12 }}
                    numberOfLines={2}
                  >
                    {proposal.decision || proposal.key}
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {proposal.goalKeys.length} goal · 期限 {proposal.expiresAt ?? "不明"}
                  </Text>
                </View>
              );
            })}
          </View>

          <View
            style={{
              gap: 6,
              borderColor: theme.colors.border,
              borderWidth: 1,
              borderRadius: 8,
              padding: 10,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>
              未解決 Inject 要求 ({overview.injectRequests.length})
            </Text>
            {overview.injectRequests.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                未解決の request はありません。
              </Text>
            ) : null}
            {overview.injectRequests.map((request) => {
              return (
                <View
                  key={request.key}
                  style={{
                    gap: 2,
                    borderTopColor: theme.colors.border,
                    borderTopWidth: 1,
                    paddingTop: 6,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 12 }} numberOfLines={1}>
                    [{request.status}] {request.key}
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    受信 {request.injectedAt ?? "時刻不明"}
                  </Text>
                </View>
              );
            })}
          </View>

          {overview.warnings.map((warning, index) => {
            return (
              <Text
                key={`${index}-${warning}`}
                style={{ color: theme.colors.statusWarning, fontSize: 12 }}
              >
                {warning}
              </Text>
            );
          })}
        </View>
      )}
    </ScrollView>
  );
}

function SessionsView({
  theme,
  sessions,
  warnings,
  isLoading,
  isError,
  selectedConversationId,
  onSelectConversation,
  onClearSelection,
  now,
  tailEntries,
  tailWarnings,
  tailIsLoading,
  tailIsError,
}: {
  theme: PluginScreenProps["theme"];
  sessions: readonly SessionSummary[];
  warnings: readonly string[];
  isLoading: boolean;
  isError: boolean;
  selectedConversationId: number | null;
  onSelectConversation(conversationId: number): void;
  onClearSelection(): void;
  now: number;
  tailEntries: readonly TailEntry[];
  tailWarnings: readonly string[];
  tailIsLoading: boolean;
  tailIsError: boolean;
}) {
  return (
    <View style={{ flex: 1, gap: 10 }}>
      <View style={{ gap: 4 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>
          セッション ({sessions.length}){isError ? " · 読み込み失敗" : ""}
          {isLoading && sessions.length === 0 ? " · 読み込み中…" : ""}
        </Text>
        {warnings.map((warning, index) => {
          return (
            <Text
              key={`${index}-${warning}`}
              style={{ color: theme.colors.statusWarning, fontSize: 12 }}
            >
              {warning}
            </Text>
          );
        })}
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 6 }}>
        {sessions.length === 0 && !isLoading ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            表示できるセッションはありません。
          </Text>
        ) : null}
        {sessions.map((session) => {
          return (
            <SessionRow
              key={session.conversationId}
              theme={theme}
              session={session}
              selected={session.conversationId === selectedConversationId}
              now={now}
              onPress={() => onSelectConversation(session.conversationId)}
            />
          );
        })}
      </ScrollView>

      {selectedConversationId === null ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          セッションを選ぶと直近アクションを表示します。
        </Text>
      ) : (
        <View style={{ flex: 1, gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text style={{ color: theme.colors.foreground, fontWeight: "700", flex: 1 }}>
              直近アクション #{selectedConversationId}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="セッション詳細を閉じる"
              onPress={onClearSelection}
              style={{
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 6,
                paddingHorizontal: 8,
                paddingVertical: 4,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>閉じる</Text>
            </Pressable>
          </View>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 4 }}>
            {tailWarnings.map((warning, index) => {
              return (
                <Text
                  key={`${index}-${warning}`}
                  style={{ color: theme.colors.statusWarning, fontSize: 12 }}
                >
                  {warning}
                </Text>
              );
            })}
            {tailEntries.map((entry) => {
              return (
                <View key={entry.entryId} style={{ gap: 2 }}>
                  <Text
                    style={{
                      color:
                        entry.isError === true
                          ? theme.colors.statusDanger
                          : theme.colors.foregroundMuted,
                      fontSize: 11,
                    }}
                  >
                    {formatClock(entry.timestamp)} · {entry.kind}
                    {entry.toolName !== null ? ` · ${entry.toolName}` : ""}
                  </Text>
                  <Text
                    numberOfLines={3}
                    style={{
                      color:
                        entry.isError === true
                          ? theme.colors.statusDanger
                          : theme.colors.foreground,
                      fontSize: 12,
                    }}
                  >
                    {entry.summary}
                  </Text>
                </View>
              );
            })}
            {tailEntries.length === 0 && !tailIsLoading && !tailIsError ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                直近アクションはありません。
              </Text>
            ) : null}
            {tailIsLoading && tailEntries.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>読み込み中…</Text>
            ) : null}
            {tailIsError ? (
              <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
                entry を読み込めませんでした。
              </Text>
            ) : null}
          </ScrollView>
        </View>
      )}
    </View>
  );
}

export function ArayaHomeScreen({ theme }: PluginScreenProps) {
  const listSessions = useRpc(listSessionsRpc);
  const tailSession = useRpc(tailSessionRpc);
  const fetchHoot = useRpc(hootOverviewRpc);
  const [activeView, setActiveView] = useState<ViewId>("home");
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
    queryFn: () => {
      if (selectedConversationId === null) {
        throw new Error("セッションが選択されていません");
      }
      return tailSession({ conversationId: selectedConversationId, limit: 40 });
    },
    enabled: selectedConversationId !== null && activeView === "sessions",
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

  function selectSession(session: SessionSummary): void {
    setSelectedConversationId(session.conversationId);
    setActiveView("sessions");
  }

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0, padding: 12, gap: 12 }}>
      <View style={{ gap: 3 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 18, fontWeight: "700" }}>
          Araya
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          Main・セッション・HOOT
        </Text>
      </View>
      <ViewTabs theme={theme} activeView={activeView} onSelect={setActiveView} />

      {activeView === "home" ? (
        <OverviewView
          theme={theme}
          sessions={sessions}
          sessionsLoading={sessionsQuery.isLoading}
          sessionsError={sessionsQuery.isError}
          sessionWarnings={sessionsQuery.data?.warnings ?? []}
          overview={overview}
          hootLoading={hootQuery.isLoading}
          hootError={hootQuery.isError}
          now={now}
          onSelectSession={selectSession}
          onOpenHoot={() => setActiveView("hoot")}
        />
      ) : null}
      {activeView === "sessions" ? (
        <SessionsView
          theme={theme}
          sessions={sessions}
          warnings={sessionsQuery.data?.warnings ?? []}
          isLoading={sessionsQuery.isLoading}
          isError={sessionsQuery.isError}
          selectedConversationId={selectedConversationId}
          onSelectConversation={setSelectedConversationId}
          onClearSelection={() => setSelectedConversationId(null)}
          now={now}
          tailEntries={tailQuery.data?.entries ?? []}
          tailWarnings={tailQuery.data?.warnings ?? []}
          tailIsLoading={tailQuery.isLoading}
          tailIsError={tailQuery.isError}
        />
      ) : null}
      {activeView === "hoot" ? (
        <HootView
          theme={theme}
          overview={overview}
          isLoading={hootQuery.isLoading}
          isError={hootQuery.isError}
          now={now}
        />
      ) : null}
    </View>
  );
}
