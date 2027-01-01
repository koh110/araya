import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, Modal, TextInput as PaseoTextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { InfiniteData } from "@tanstack/react-query";
import { Controller, useForm } from "react-hook-form";
import { Activity, useEffect, useRef, useState } from "react";
import {
  Animated,
  Easing,
  Keyboard,
  LayoutAnimation,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
} from "react-native";
import {
  clampSessionSheetHeight,
  nextSessionSheetSnap,
  nearestSessionSheetSnap,
  sessionSheetHeight,
  type SessionSheetSnap,
} from "./session-sheet.ts";
import { goalSwitchOf, goalSwitchResultMessage } from "./goal-switch.ts";
import type { ScrollViewInstance } from "react-native";
import type {
  LoopGoalSummary,
  LoopInjectSummary,
  LoopOverview,
  LoopProposalSummary,
  SessionSummary,
  TailEntry,
} from "../shared/core/types.ts";
import {
  injectDeliveryLabel,
  injectWorkerSessionLabel,
  workSessionEvidenceLabel,
  workSessionTitle,
} from "../shared/core/loop-inject-display.ts";
import { dailyModelRunLimitLabel } from "../shared/core/loop-run-limit-display.ts";
import { appendMainConversationEntries } from "../shared/core/append-main-entries.ts";
import { isQuietEntry, isToolExecutionEntry, quietEntryLabel } from "../shared/core/quiet-entry.ts";
import { sessionTitle, workConversationsByRequest } from "../shared/core/session-title.ts";
import {
  decisionInboxArchiveItemRpc,
  decisionInboxArchiveListRpc,
  decisionInboxRpc,
  decisionInboxAnswerRpc,
  decisionWorkGroupAnswerRpc,
  decisionWorkGroupListRpc,
  mainConversationHistoryRpc,
  mainConversationStopRpc,
  mainConversationSubmitRpc,
  mainConversationWatchRpc,
  loopGoalDeletePrepareRpc,
  loopGoalDeletePurgeRpc,
  loopGoalDeleteRetireRpc,
  loopGoalSwitchRpc,
  loopGoalUpdateRpc,
  loopOverviewRpc,
  loopStateJsonReadRpc,
  loopStateJsonWriteRpc,
  listSessionsRpc,
  parseLoopGoalEditorInput,
  tailEntryTextRpc,
  tailSessionRpc,
  sessionSteerRpc,
  sessionStopRpc,
  type LoopGoalEditorFields,
  type LoopGoalDeletionPreview,
  type LoopGoalUpdateInput,
  type LoopStateJsonSnapshot,
  type MainConversationHistoryPage,
  type MainConversationWatchInput,
  type SessionSteerStatus,
} from "../shared/monitor.ts";
import type {
  DecisionInboxArchiveSnapshot,
  DecisionInboxSnapshot,
  WorkGroupDecisionAnswerInput,
  WorkGroupDecisionItem,
  WorkGroupDecisionListSnapshot,
} from "../shared/monitor.ts";
import { staleDataWarning } from "./query-status.ts";
import { acceptsWorkInstruction, workInstructionMessage } from "./work-instruction.ts";
import {
  decisionAnswerContent,
  decisionAnswerDeliveryDetails,
  decisionAnswerDeliveryLabel,
  decisionAnswerDeliveryTone,
  decisionAnswerErrorMessage,
  decisionInboxAwaitsAnswerDelivery,
  decisionInboxItemAnswerUnavailableGuidance,
  decisionInboxItemArchiveActionLabel,
  decisionInboxItemCanArchive,
  decisionInboxItemStatusLabel,
  decisionInboxItemVerificationDetails,
} from "./decision-inbox-status.ts";
import type { DecisionAnswerDeliveryTone, DecisionInboxAnswer } from "./decision-inbox-status.ts";

const SESSION_POLL_MS = 5_000;
const TAIL_POLL_MS = 5_000;
const LOOP_POLL_MS = 30_000;
// 回答の配送待ちがある間の判断待ち一覧の再取得間隔。配送の結果（届いた・失敗）を早く画面に出す。
const DECISION_ANSWER_DELIVERY_POLL_MS = 3_000;
const MAIN_HISTORY_POLL_MS = 3_000;
// watch subscription が live でない間の fallback polling 間隔。切断中の entry 取りこぼしを防ぐ。
const MAIN_WATCH_FALLBACK_POLL_MS = 30_000;

// 返り値の型を書かずに、page param の型を推論させる
function asPageCursor(cursor: string | null) {
  return cursor;
}

function initialDecisionInboxCursor() {
  return asPageCursor(null);
}

function asMainHistoryPageParam(pageParam: MainHistoryPageParam) {
  return pageParam;
}

let mainChatRequestCounter = 0;

type MainHistoryPageParam = {
  conversationId?: number;
  instanceId?: string;
  beforeEntryId?: number;
};
type MainHistoryInfiniteData = InfiniteData<MainConversationHistoryPage, MainHistoryPageParam>;

const VIEW_TABS = [
  { id: "main", label: "Main" },
  { id: "sessions", label: "セッション" },
  { id: "loop", label: "Loop" },
  { id: "decisions", label: "判断待ち" },
] as const;

// Paseo >=0.18.2 の全hostで React 19.2+ が保証されないため、画面切替は条件付き描画にする。

type ViewId = (typeof VIEW_TABS)[number]["id"];
type LoopDetail =
  | { kind: "goal"; item: LoopGoalSummary }
  | { kind: "proposal"; item: LoopProposalSummary }
  | { kind: "inject"; item: LoopInjectSummary }
  | { kind: "state-json" };

const STATE_LABEL: Record<SessionSummary["state"], string> = {
  running: "実行中",
  waiting: "待ち",
  idle: "待機",
  finished: "終了",
};

function stateColor(theme: PluginScreenProps["theme"], state: SessionSummary["state"]) {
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

function formatEpoch(ms: number | null, now: number) {
  if (ms === null) {
    return "—";
  }
  const minutes = Math.floor(Math.max(0, now - ms) / 60_000);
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

function formatClock(ms: number | null) {
  if (ms === null) {
    return "--:--";
  }
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function StateBadge({ theme, state }: { theme: PluginScreenProps["theme"]; state: SessionSummary["state"] }) {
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
      <Text
        style={{
          color: theme.colors.surface0,
          fontSize: 11,
          fontWeight: "700",
        }}
      >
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
  canStop,
  isStopping,
  confirmingStop,
  stopError,
  onPress,
  onRequestStop,
  onCancelStop,
  onConfirmStop,
}: {
  theme: PluginScreenProps["theme"];
  session: SessionSummary;
  selected: boolean;
  now: number;
  canStop: boolean;
  isStopping: boolean;
  confirmingStop: boolean;
  stopError: string | null;
  onPress(): void;
  onRequestStop(): void;
  onCancelStop(): void;
  onConfirmStop(): void;
}) {
  const sessionLabel = sessionTitle(session);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`セッション ${session.conversationId} ${sessionLabel} ${STATE_LABEL[session.state]}`}
      accessibilityState={{ selected }}
      onPress={() => {
        if (!confirmingStop) {
          onPress();
        }
      }}
      style={({ pressed }) => {
        return {
          gap: 4,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          padding: 10,
          backgroundColor: theme.colors.surface1,
          opacity: pressed ? 0.85 : 1,
        };
      }}
    >
      <View style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text style={{ color: theme.colors.foreground, fontWeight: "700", flex: 1 }} numberOfLines={1}>
            {sessionLabel}
          </Text>
          <StateBadge theme={theme} state={session.state} />
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          #{session.conversationId} · 最終活動 {formatEpoch(session.lastActivityAt, now)} · task{" "}
          {session.activeTaskCount}進行 / {session.terminalTaskCount}終了
        </Text>
      </View>
      <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`セッション ${session.conversationId} を停止`}
          accessibilityHint={
            canStop
              ? "確認後にこのセッションの実行中の処理を停止します"
              : "実行中・待ち状態のセッションのみ停止できます"
          }
          disabled={!canStop || isStopping}
          onPress={onRequestStop}
          style={{
            borderColor: theme.colors.statusDanger,
            borderWidth: 1,
            borderRadius: 7,
            opacity: !canStop || isStopping ? 0.55 : 1,
            paddingHorizontal: 10,
            paddingVertical: 5,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger }}>{isStopping ? "停止中…" : "停止"}</Text>
        </Pressable>
      </View>
      {confirmingStop ? (
        <View style={{ gap: 8, padding: 8, borderColor: theme.colors.statusWarning, borderWidth: 1, borderRadius: 7 }}>
          <Text style={{ color: theme.colors.foreground }}>
            {session.role === "main"
              ? "Discordと共有中のAraya Mainで、実行中の処理と実行待ちの依頼を停止します。"
              : `${sessionLabel} (#${session.conversationId}) の実行中の処理を停止します。`}
          </Text>
          <Text style={{ color: theme.colors.statusDanger, display: stopError === null ? "none" : "flex" }}>
            {stopError ?? ""}
          </Text>
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              disabled={isStopping}
              onPress={onCancelStop}
              style={{ paddingVertical: 6, paddingHorizontal: 10 }}
            >
              <Text style={{ color: theme.colors.foregroundMuted }}>キャンセル</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`セッション ${session.conversationId} の停止を確認`}
              disabled={!canStop || isStopping}
              onPress={onConfirmStop}
              style={{
                backgroundColor: theme.colors.statusDanger,
                borderRadius: 7,
                opacity: !canStop || isStopping ? 0.55 : 1,
                paddingVertical: 6,
                paddingHorizontal: 10,
              }}
            >
              <Text style={{ color: theme.colors.accentForeground }}>{isStopping ? "停止中…" : "停止する"}</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </Pressable>
  );
}

function ViewTabs({
  theme,
  activeView,
  onSelect,
  decisionCount,
  decisionComplete,
  decisionUnavailable,
}: {
  theme: PluginScreenProps["theme"];
  activeView: ViewId;
  onSelect(view: ViewId): void;
  decisionCount: number | null;
  decisionComplete: boolean;
  decisionUnavailable: boolean;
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
            onPress={() => {
              return onSelect(tab.id);
            }}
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
              {tab.id === "decisions"
                ? decisionUnavailable
                  ? "判断待ち !"
                  : decisionCount === null
                    ? "判断待ち ?"
                    : `判断待ち ${decisionComplete ? "" : "≥"}${decisionCount}`
                : tab.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function loopStatus(overview: LoopOverview) {
  if (overview.settings.enabled === null) {
    return "状態不明";
  }
  return overview.settings.enabled
    ? `有効 · ${overview.settings.mode ?? "mode 不明"} · tick ${overview.settings.tickMinutes ?? "?"}分`
    : "無効";
}

/**
 * system・compaction・reset・tool-result のように常に読む必要のない entry を、
 * 既定では1行に畳んで表示する。
 * system・compaction・reset は要約がそのまま全文なので開いても追加の取得は行わない。
 * tool-result は展開時に全文を取得し、取得に失敗したら要約を表示する。
 */
function QuietEntryRow({
  theme,
  label,
  entry,
  loadFullText,
}: {
  theme: PluginScreenProps["theme"];
  label: string;
  entry: TailEntry;
  loadFullText?: () => Promise<string | null>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [fullText, setFullText] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const heading = `${label} · ${formatClock(entry.timestamp)}`;

  async function loadText() {
    if (loadFullText === undefined || fullText !== null || isLoading) {
      return;
    }
    setIsLoading(true);
    setLoadFailed(false);
    try {
      const loadedText = await loadFullText();
      if (loadedText === null) {
        setLoadFailed(true);
        return;
      }
      setFullText(loadedText);
    } catch {
      setLoadFailed(true);
    } finally {
      setIsLoading(false);
    }
  }

  async function toggleExpanded() {
    if (expanded) {
      setExpanded(false);
      return;
    }
    setExpanded(true);
    await loadText();
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={expanded ? `${heading} ${fullText ?? entry.summary}` : heading}
      accessibilityHint={expanded ? "内容を閉じる" : "内容を開く"}
      accessibilityState={{ expanded }}
      onPress={() => {
        return void toggleExpanded();
      }}
      style={{ paddingVertical: 6, gap: 2 }}
    >
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        {heading} · {expanded ? "内容を表示中 · タップして折り畳む" : "タップして内容を表示"}
      </Text>
      {expanded ? (
        isLoading ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>全文を読み込み中…</Text>
        ) : fullText !== null ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{fullText}</Text>
        ) : (
          <View style={{ gap: 2 }}>
            {loadFailed ? (
              <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>
                全文を取得できませんでした。要約を表示します。
              </Text>
            ) : null}
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{entry.summary}</Text>
          </View>
        )
      ) : null}
    </Pressable>
  );
}

/** 長い概要文は一覧で clamp し、操作可能な形で全文表示に切り替える。 */
function ExpandableText({
  theme,
  text,
  lines,
  color,
  loadFullText,
}: {
  theme: PluginScreenProps["theme"];
  text: string;
  lines: number;
  color?: string;
  loadFullText?: () => Promise<string | null>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [fullText, setFullText] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  async function loadText() {
    if (loadFullText === undefined || fullText !== null || isLoading) {
      return;
    }
    setIsLoading(true);
    setLoadFailed(false);
    try {
      const loadedText = await loadFullText();
      if (loadedText === null) {
        setLoadFailed(true);
        return;
      }
      setFullText(loadedText);
    } catch {
      setLoadFailed(true);
    } finally {
      setIsLoading(false);
    }
  }

  async function toggleExpanded() {
    if (expanded) {
      if (loadFailed) {
        await loadText();
      } else {
        setExpanded(false);
      }
      return;
    }
    setExpanded(true);
    await loadText();
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={fullText ?? text}
      accessibilityHint={loadFailed ? "全文の取得を再試行する" : expanded ? "全文を閉じる" : "全文を開く"}
      accessibilityState={{ expanded }}
      onPress={() => {
        return void toggleExpanded();
      }}
    >
      <Text
        style={{ color: color ?? theme.colors.foregroundMuted, fontSize: 12 }}
        numberOfLines={expanded ? undefined : lines}
      >
        {fullText ?? text}
      </Text>
      {loadFullText === undefined ? null : (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {isLoading
            ? "全文を読み込み中…"
            : loadFailed
              ? "全文取得に失敗しました。タップして再試行"
              : expanded
                ? "全文を表示中 · タップして折り畳む"
                : "タップして全文を表示"}
        </Text>
      )}
    </Pressable>
  );
}

function MetadataRow({
  theme,
  label,
  value,
}: {
  theme: PluginScreenProps["theme"];
  label: string;
  value: string | null;
}) {
  return (
    <View style={{ gap: 3 }}>
      <Text
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "700",
        }}
      >
        {label}
      </Text>
      <Text selectable style={{ color: theme.colors.foreground, fontSize: 12, lineHeight: 18 }}>
        {value === null || value === "" ? "—" : value}
      </Text>
    </View>
  );
}

function MetadataList({
  theme,
  label,
  values,
}: {
  theme: PluginScreenProps["theme"];
  label: string;
  values: readonly string[];
}) {
  return (
    <View style={{ gap: 3 }}>
      <Text
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "700",
        }}
      >
        {label}
      </Text>
      {values.length === 0 ? (
        <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>—</Text>
      ) : (
        values.map((value, index) => {
          return (
            <Text
              key={`${index}-${value}`}
              selectable
              style={{
                color: theme.colors.foreground,
                fontSize: 12,
                lineHeight: 18,
              }}
            >
              {value}
            </Text>
          );
        })
      )}
    </View>
  );
}

function GoalEditor({
  theme,
  goal,
  busy,
  error,
  onCancel,
  onSave,
}: {
  theme: PluginScreenProps["theme"];
  goal: LoopGoalSummary;
  busy: boolean;
  error: string | null;
  onCancel(): void;
  onSave(input: LoopGoalUpdateInput): void;
}) {
  const {
    control,
    handleSubmit,
    setError,
    formState: { dirtyFields, isDirty },
  } = useForm<LoopGoalEditorFields>({
    defaultValues: {
      objective: goal.objective,
      scope: JSON.stringify(goal.scope, null, 2),
      constraints: JSON.stringify(goal.constraints, null, 2),
      reviewAt: goal.reviewAt ?? "",
    },
  });

  function submit(fields: LoopGoalEditorFields) {
    const changedFields: Partial<LoopGoalEditorFields> = {};
    if (dirtyFields.objective) {
      changedFields.objective = fields.objective;
    }
    if (dirtyFields.scope) {
      changedFields.scope = fields.scope;
    }
    if (dirtyFields.constraints) {
      changedFields.constraints = fields.constraints;
    }
    if (dirtyFields.reviewAt) {
      changedFields.reviewAt = fields.reviewAt;
    }
    const result = parseLoopGoalEditorInput(goal.key, changedFields);
    if (!result.success) {
      setError(result.field, { type: "validate", message: result.message });
      return;
    }
    onSave(result.input);
  }

  const inputStyle = {
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
    minHeight: 44,
  } as const;

  return (
    <View style={{ gap: 12 }}>
      <MetadataRow theme={theme} label="key" value={goal.key} />
      <MetadataRow theme={theme} label="status（編集では変更されません）" value={goal.status} />
      <Controller
        control={control}
        name="objective"
        render={({ field, fieldState }) => {
          return (
            <View style={{ gap: 5 }}>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: 12,
                  fontWeight: "700",
                }}
              >
                objective
              </Text>
              <PaseoTextInput
                accessibilityLabel="objective"
                editable={!busy}
                multiline
                numberOfLines={6}
                defaultValue={field.value}
                onBlur={field.onBlur}
                onChangeText={field.onChange}
                style={{
                  ...inputStyle,
                  minHeight: 132,
                  textAlignVertical: "top",
                }}
              />
              {fieldState.error ? (
                <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{fieldState.error.message}</Text>
              ) : null}
            </View>
          );
        }}
      />
      <Controller
        control={control}
        name="scope"
        render={({ field, fieldState }) => {
          return (
            <View style={{ gap: 5 }}>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: 12,
                  fontWeight: "700",
                }}
              >
                scope（文字列のJSON配列）
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                値にカンマや改行が含まれる場合も、そのまま保持できます。
              </Text>
              <PaseoTextInput
                accessibilityLabel="scope（文字列のJSON配列）"
                editable={!busy}
                multiline
                numberOfLines={5}
                defaultValue={field.value}
                onBlur={field.onBlur}
                onChangeText={field.onChange}
                style={{
                  ...inputStyle,
                  minHeight: 112,
                  textAlignVertical: "top",
                }}
              />
              {fieldState.error ? (
                <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{fieldState.error.message}</Text>
              ) : null}
            </View>
          );
        }}
      />
      <Controller
        control={control}
        name="constraints"
        render={({ field, fieldState }) => {
          return (
            <View style={{ gap: 5 }}>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: 12,
                  fontWeight: "700",
                }}
              >
                constraints（文字列のJSON配列）
              </Text>
              <PaseoTextInput
                accessibilityLabel="constraints（文字列のJSON配列）"
                editable={!busy}
                multiline
                numberOfLines={5}
                defaultValue={field.value}
                onBlur={field.onBlur}
                onChangeText={field.onChange}
                style={{
                  ...inputStyle,
                  minHeight: 112,
                  textAlignVertical: "top",
                }}
              />
              {fieldState.error ? (
                <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{fieldState.error.message}</Text>
              ) : null}
            </View>
          );
        }}
      />
      <Controller
        control={control}
        name="reviewAt"
        render={({ field, fieldState }) => {
          return (
            <View style={{ gap: 5 }}>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: 12,
                  fontWeight: "700",
                }}
              >
                レビュー期限（YYYY-MM-DD / ISO datetime、空欄で無期限）
              </Text>
              <PaseoTextInput
                accessibilityLabel="レビュー期限"
                editable={!busy}
                placeholder="YYYY-MM-DD または ISO datetime"
                placeholderTextColor={theme.colors.foregroundMuted}
                defaultValue={field.value}
                onBlur={field.onBlur}
                onChangeText={field.onChange}
                style={inputStyle}
              />
              {fieldState.error ? (
                <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{fieldState.error.message}</Text>
              ) : null}
            </View>
          );
        }}
      />
      {error !== null ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{error}</Text> : null}
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Pressable
          accessibilityRole="button"
          disabled={busy || !isDirty}
          onPress={() => {
            void handleSubmit(submit)();
          }}
          style={{
            backgroundColor: theme.colors.accent,
            opacity: busy || !isDirty ? 0.55 : 1,
            paddingVertical: 9,
            paddingHorizontal: 14,
            borderRadius: 7,
          }}
        >
          <Text style={{ color: theme.colors.accentForeground, fontWeight: "700" }}>{busy ? "保存中…" : "保存"}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={onCancel}
          style={{
            borderColor: theme.colors.border,
            borderWidth: 1,
            paddingVertical: 9,
            paddingHorizontal: 14,
            borderRadius: 7,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted }}>キャンセル</Text>
        </Pressable>
      </View>
    </View>
  );
}

function GoalDeletionConfirmation({
  theme,
  preview,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  theme: PluginScreenProps["theme"];
  preview: LoopGoalDeletionPreview;
  busy: boolean;
  error: string | null;
  onCancel(): void;
  onConfirm(): void;
}) {
  const isRetired = preview.goal.status === "retired";
  return (
    <View style={{ gap: 12 }}>
      <MetadataRow theme={theme} label="key" value={preview.goal.key} />
      <MetadataRow theme={theme} label="status" value={preview.goal.status} />
      <MetadataRow theme={theme} label="objective" value={preview.goal.objective} />
      {isRetired ? (
        <Text
          style={{
            color: theme.colors.statusWarning,
            fontSize: 12,
            lineHeight: 18,
          }}
        >
          削除するとGoal本体とGoal単位のfingerprintが消えます。過去のruns・proposals・inject
          requestsに保存されたgoalKeysと観測履歴は残ります。この操作は取り消せません。
        </Text>
      ) : (
        <Text
          style={{
            color: theme.colors.statusWarning,
            fontSize: 12,
            lineHeight: 18,
          }}
        >
          ここでは削除されず、Goalを退役状態にします。完全削除する場合は、退役後に一覧から改めて削除を確認してください。
        </Text>
      )}
      {error === null ? null : <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{error}</Text>}
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={isRetired ? `Goal ${preview.goal.key} を完全削除` : `Goal ${preview.goal.key} を退役`}
          disabled={busy}
          onPress={onConfirm}
          style={{
            borderColor: theme.colors.statusDanger,
            borderWidth: 1,
            borderRadius: 7,
            opacity: busy ? 0.55 : 1,
            paddingVertical: 9,
            paddingHorizontal: 14,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontWeight: "700" }}>
            {busy ? "処理中…" : isRetired ? "完全削除" : "退役する"}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={onCancel}
          style={{
            borderColor: theme.colors.border,
            borderWidth: 1,
            borderRadius: 7,
            paddingVertical: 9,
            paddingHorizontal: 14,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted }}>キャンセル</Text>
        </Pressable>
      </View>
    </View>
  );
}

function LoopStateJsonEditor({
  theme,
  snapshot,
  busy,
  error,
  onCancel,
  onSave,
}: {
  theme: PluginScreenProps["theme"];
  snapshot: LoopStateJsonSnapshot;
  busy: boolean;
  error: string | null;
  onCancel(): void;
  onSave(json: string, expectedRevision: string): void;
}) {
  const {
    control,
    handleSubmit,
    formState: { isDirty },
  } = useForm<{ json: string }>({ defaultValues: { json: snapshot.json } });
  const inputStyle = {
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
    minHeight: 420,
    textAlignVertical: "top",
  } as const;

  function submit(fields: { json: string }) {
    onSave(fields.json, snapshot.revision);
  }

  return (
    <View style={{ gap: 12 }}>
      <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
        Loop state.json 全体を置き換えます。JSONとして読めない内容は保存できません。
      </Text>
      <Controller
        control={control}
        name="json"
        render={({ field }) => {
          return (
            <PaseoTextInput
              accessibilityLabel="Loop state.json"
              editable={!busy}
              multiline
              numberOfLines={20}
              defaultValue={field.value}
              onBlur={field.onBlur}
              onChangeText={field.onChange}
              style={inputStyle}
            />
          );
        }}
      />
      {error === null ? null : <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{error}</Text>}
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Pressable
          accessibilityRole="button"
          disabled={busy || !isDirty}
          onPress={() => {
            void handleSubmit(submit)();
          }}
          style={{
            backgroundColor: theme.colors.accent,
            opacity: busy || !isDirty ? 0.55 : 1,
            paddingVertical: 9,
            paddingHorizontal: 14,
            borderRadius: 7,
          }}
        >
          <Text style={{ color: theme.colors.accentForeground, fontWeight: "700" }}>
            {busy ? "保存中…" : "JSONを保存"}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={onCancel}
          style={{
            borderColor: theme.colors.border,
            borderWidth: 1,
            paddingVertical: 9,
            paddingHorizontal: 14,
            borderRadius: 7,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted }}>キャンセル</Text>
        </Pressable>
      </View>
    </View>
  );
}

// Loop の依頼や終了した作業から、その作業 session の詳細を開く。対応する session が一覧に無ければ出さない
function OpenWorkSessionButton({
  theme,
  title,
  conversationId,
  onOpen,
}: {
  theme: PluginScreenProps["theme"];
  title: string;
  conversationId: number | undefined;
  onOpen(conversationId: number): void;
}) {
  if (conversationId === undefined) {
    return null;
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title} の作業 session を開く`}
      onPress={() => {
        return onOpen(conversationId);
      }}
      style={{
        alignSelf: "flex-start",
        marginTop: 4,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 6,
        paddingHorizontal: 8,
        paddingVertical: 4,
      }}
    >
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>作業 session #{conversationId} を開く</Text>
    </Pressable>
  );
}

function LoopView({
  theme,
  overview,
  workConversations,
  onOpenSession,
  isLoading,
  isError,
  now,
}: {
  theme: PluginScreenProps["theme"];
  overview: LoopOverview | null;
  workConversations: ReturnType<typeof workConversationsByRequest>;
  onOpenSession(conversationId: number): void;
  isLoading: boolean;
  isError: boolean;
  now: number;
}) {
  const loopRpc = {
    updateGoal: useRpc(loopGoalUpdateRpc),
    switchGoal: useRpc(loopGoalSwitchRpc),
    prepareGoalDeletion: useRpc(loopGoalDeletePrepareRpc),
    retireGoal: useRpc(loopGoalDeleteRetireRpc),
    purgeGoal: useRpc(loopGoalDeletePurgeRpc),
    fetchStateJson: useRpc(loopStateJsonReadRpc),
    saveStateJson: useRpc(loopStateJsonWriteRpc),
  };
  const queryClient = useQueryClient();
  const toast = useToast();
  const [selectedDetail, setSelectedDetail] = useState<LoopDetail | null>(null);
  const [editingGoal, setEditingGoal] = useState(false);
  const [goalDeletionPreview, setGoalDeletionPreview] = useState<LoopGoalDeletionPreview | null>(null);
  const [goalDeletionError, setGoalDeletionError] = useState<string | null>(null);
  const loopStateJsonQuery = useQuery({
    queryKey: ["session-monitor", "loop-state-json"],
    queryFn: () => {
      return loopRpc.fetchStateJson({});
    },
    enabled: selectedDetail?.kind === "state-json",
  });
  const saveLoopStateJsonMutation = useMutation({
    mutationFn: loopRpc.saveStateJson,
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["session-monitor", "loop"],
      });
      await queryClient.invalidateQueries({
        queryKey: ["session-monitor", "loop-state-json"],
      });
      toast.show("Loop state.json を保存しました。", { variant: "success" });
      setSelectedDetail(null);
    },
  });
  const updateGoalMutation = useMutation({
    mutationFn: loopRpc.updateGoal,
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["session-monitor", "loop"],
      });
      toast.show("Loop goal を更新しました。", { variant: "success" });
      setSelectedDetail(null);
      setEditingGoal(false);
    },
  });
  async function invalidateGoalQueries() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["session-monitor", "loop"] }),
      queryClient.invalidateQueries({
        queryKey: ["session-monitor", "loop-state-json"],
      }),
      queryClient.invalidateQueries({
        queryKey: ["session-monitor", "decision-inbox"],
      }),
    ]);
  }
  const switchGoalMutation = useMutation({
    mutationFn: loopRpc.switchGoal,
    onSuccess: async ({ status }, { key }) => {
      await invalidateGoalQueries();
      toast.show(goalSwitchResultMessage(key, status), { variant: "success" });
    },
    onError: invalidateGoalQueries,
  });
  const goalDeletionPrepareMutation = useMutation({
    mutationFn: loopRpc.prepareGoalDeletion,
    onSuccess: async (preview) => {
      setGoalDeletionPreview(preview);
      setGoalDeletionError(null);
      await queryClient.invalidateQueries({
        queryKey: ["session-monitor", "loop-state-json"],
      });
    },
    onError: async (error) => {
      setGoalDeletionPreview(null);
      setGoalDeletionError(error instanceof Error ? error.message : "Goalの削除確認を開けませんでした。");
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ["session-monitor", "loop"],
        }),
        queryClient.invalidateQueries({
          queryKey: ["session-monitor", "loop-state-json"],
        }),
      ]);
    },
  });
  async function handleGoalDeletionMutationError(error: unknown) {
    setGoalDeletionPreview(null);
    setGoalDeletionError(error instanceof Error ? error.message : "Goalの状態を確認できませんでした。");
    await invalidateGoalQueries();
  }
  const goalDeletionRetireMutation = useMutation({
    mutationFn: loopRpc.retireGoal,
    onSuccess: async () => {
      await invalidateGoalQueries();
      setGoalDeletionPreview(null);
      setGoalDeletionError(null);
      toast.show("Goalを退役しました。完全削除は一覧から改めて確認してください。", {
        variant: "success",
      });
    },
    onError: handleGoalDeletionMutationError,
  });
  const goalDeletionPurgeMutation = useMutation({
    mutationFn: loopRpc.purgeGoal,
    onSuccess: async () => {
      await invalidateGoalQueries();
      setGoalDeletionPreview(null);
      setGoalDeletionError(null);
      toast.show("Goalを削除しました。履歴の参照は保持されています。", {
        variant: "success",
      });
    },
    onError: handleGoalDeletionMutationError,
  });
  const goalDeletionBusy =
    goalDeletionPrepareMutation.isPending ||
    goalDeletionRetireMutation.isPending ||
    goalDeletionPurgeMutation.isPending;
  const goalOperationBusy = goalDeletionBusy || switchGoalMutation.isPending;
  const staleWarning = staleDataWarning(overview, isError);

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 10, paddingBottom: 12 }}>
      <View style={{ gap: 4 }}>
        <Text
          style={{
            color: theme.colors.foreground,
            fontSize: 16,
            fontWeight: "700",
          }}
        >
          Loop
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          Araya の自動運用状態。Goal・proposal・inject request の詳細とメタデータを確認できます。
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
          {isError ? "Loop の状態を読み込めませんでした。" : isLoading ? "読み込み中…" : "状態を取得できません。"}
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
            {overview.warnings[0] ?? "Loop の状態を読み込めませんでした。"}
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
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{loopStatus(overview)}</Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              run {overview.recentRuns.count}回 · 最終{" "}
              {formatEpoch(
                overview.recentRuns.lastRunAt === null ? null : Date.parse(overview.recentRuns.lastRunAt),
                now,
              )}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              1日あたり上限 {dailyModelRunLimitLabel(overview.settings.maxRunsPerDay)} · 観測{" "}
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
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontWeight: "700",
                  flex: 1,
                }}
              >
                Goals ({overview.goals.length})
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Loop state JSONを編集"
                onPress={() => {
                  saveLoopStateJsonMutation.reset();
                  setSelectedDetail({ kind: "state-json" });
                }}
                style={{
                  borderColor: theme.colors.border,
                  borderWidth: 1,
                  borderRadius: 7,
                  paddingVertical: 6,
                  paddingHorizontal: 10,
                }}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 12 }}>JSONを編集</Text>
              </Pressable>
            </View>
            {overview.goals.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>goal はありません。</Text>
            ) : null}
            {overview.goals.map((goal) => {
              const goalSwitch = goalSwitchOf(goal.status);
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
                  <View
                    style={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: 8,
                    }}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Goal ${goal.key} の詳細を表示`}
                      onPress={() => {
                        updateGoalMutation.reset();
                        setEditingGoal(false);
                        setSelectedDetail({ kind: "goal", item: goal });
                      }}
                      style={{ flexGrow: 1, flexShrink: 1 }}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: 12 }} numberOfLines={1}>
                        [{goal.status}] {goal.key}
                      </Text>
                    </Pressable>
                    {overview.goalEditingEnabled ? (
                      <View style={{ flexDirection: "row", gap: 8, marginLeft: "auto" }}>
                        {goalSwitch === null ? null : (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`Goal ${goal.key} を${goalSwitch.label}`}
                            accessibilityHint={goalSwitch.hint}
                            disabled={goalOperationBusy}
                            onPress={() => {
                              setGoalDeletionError(null);
                              switchGoalMutation.mutate({
                                key: goal.key,
                                action: goalSwitch.action,
                              });
                            }}
                            style={{
                              borderColor: theme.colors.border,
                              borderWidth: 1,
                              borderRadius: 7,
                              opacity: goalOperationBusy ? 0.55 : 1,
                              paddingVertical: 5,
                              paddingHorizontal: 9,
                            }}
                          >
                            <Text style={{ color: theme.colors.accent, fontSize: 12 }}>
                              {switchGoalMutation.isPending && switchGoalMutation.variables.key === goal.key
                                ? "切り替え中…"
                                : goalSwitch.label}
                            </Text>
                          </Pressable>
                        )}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Goal ${goal.key} を編集`}
                          accessibilityHint="このGoalの編集ダイアログを開きます"
                          onPress={() => {
                            updateGoalMutation.reset();
                            setSelectedDetail({ kind: "goal", item: goal });
                            setEditingGoal(true);
                          }}
                          style={{
                            borderColor: theme.colors.border,
                            borderWidth: 1,
                            borderRadius: 7,
                            paddingVertical: 5,
                            paddingHorizontal: 9,
                          }}
                        >
                          <Text style={{ color: theme.colors.accent, fontSize: 12 }}>編集</Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={
                            goalDeletionBusy
                              ? `Goal ${goal.key} の操作を確認中`
                              : `Goal ${goal.key} を${goal.status === "retired" ? "削除" : "退役"}`
                          }
                          accessibilityHint="対象の状態を再確認して、退役または削除を確認します"
                          disabled={goalOperationBusy}
                          onPress={() => {
                            switchGoalMutation.reset();
                            setSelectedDetail(null);
                            setEditingGoal(false);
                            setGoalDeletionPreview(null);
                            setGoalDeletionError(null);
                            goalDeletionPrepareMutation.reset();
                            goalDeletionRetireMutation.reset();
                            goalDeletionPurgeMutation.reset();
                            goalDeletionPrepareMutation.mutate({
                              key: goal.key,
                            });
                          }}
                          style={{
                            borderColor: goal.status === "retired" ? theme.colors.statusDanger : theme.colors.border,
                            borderWidth: 1,
                            borderRadius: 7,
                            opacity: goalOperationBusy ? 0.55 : 1,
                            paddingVertical: 5,
                            paddingHorizontal: 9,
                          }}
                        >
                          <Text
                            style={{
                              color:
                                goal.status === "retired" ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                              fontSize: 12,
                            }}
                          >
                            {goalDeletionBusy ? "確認中…" : goal.status === "retired" ? "削除" : "退役"}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}
                  </View>
                  <ExpandableText theme={theme} text={goal.objective} lines={3} />
                </View>
              );
            })}
            {goalDeletionError === null ? null : (
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{goalDeletionError}</Text>
            )}
            {switchGoalMutation.isError ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                Goal {switchGoalMutation.variables.key} を切り替えられませんでした。{switchGoalMutation.error.message}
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
              承認待ち proposal ({overview.pendingProposals.length})
            </Text>
            {overview.pendingProposals.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>承認待ちはありません。</Text>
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
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Proposal ${proposal.key} の詳細を表示`}
                    onPress={() => {
                      updateGoalMutation.reset();
                      setEditingGoal(false);
                      setSelectedDetail({ kind: "proposal", item: proposal });
                    }}
                  >
                    <Text
                      style={{
                        color: theme.colors.statusWarning,
                        fontSize: 12,
                      }}
                      numberOfLines={2}
                    >
                      {proposal.decision || proposal.key}
                    </Text>
                  </Pressable>
                  {proposal.reason ? <ExpandableText theme={theme} text={proposal.reason} lines={4} /> : null}
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 11,
                    }}
                  >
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
              Inject 要求 ({overview.injectRequests.length})
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              作業 session: 実行中 {overview.workerSessions.running} / 終了 {overview.workerSessions.finished} /
              記録なし {overview.workerSessions.noRecord}
            </Text>
            {overview.injectRequests.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Inject 要求はありません。</Text>
            ) : null}
            {overview.injectRequests.map((request) => {
              const title = request.patrolGoalKey
                ? `goal 巡査 (${request.patrolGoalKey})`
                : request.decision || request.key;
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
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Inject 要求 ${request.key} の詳細を表示`}
                    onPress={() => {
                      updateGoalMutation.reset();
                      setEditingGoal(false);
                      setSelectedDetail({ kind: "inject", item: request });
                    }}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: 12 }} numberOfLines={1}>
                      [{request.status}] {title}
                    </Text>
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 11,
                      }}
                    >
                      {request.key}
                    </Text>
                  </Pressable>
                  {request.proposalReason ? (
                    <ExpandableText theme={theme} text={request.proposalReason} lines={3} />
                  ) : null}
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 11,
                    }}
                  >
                    {injectDeliveryLabel(request)}
                  </Text>
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 11,
                    }}
                  >
                    {injectWorkerSessionLabel(request)}
                  </Text>
                  {request.status === "failed" && request.lastError ? (
                    <Text
                      style={{
                        color: theme.colors.statusWarning,
                        fontSize: 11,
                      }}
                      numberOfLines={2}
                    >
                      最終エラー: {request.lastError}
                    </Text>
                  ) : null}
                  <OpenWorkSessionButton
                    theme={theme}
                    title={title}
                    conversationId={workConversations.get(request.requestId ?? "")}
                    onOpen={onOpenSession}
                  />
                </View>
              );
            })}
          </View>

          {overview.recentWorkSessions.length > 0 ? (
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
                終了した作業 session の根拠 ({overview.recentWorkSessions.length})
              </Text>
              {overview.recentWorkSessions.map((session) => {
                return (
                  <View
                    key={session.key}
                    style={{ gap: 2, borderTopColor: theme.colors.border, borderTopWidth: 1, paddingTop: 6 }}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: 12 }} numberOfLines={1}>
                      {workSessionTitle(session)}
                    </Text>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }} numberOfLines={1}>
                      {session.key}
                    </Text>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      {workSessionEvidenceLabel(session)}
                    </Text>
                    {session.verificationResult ? (
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }} numberOfLines={2}>
                        {session.verificationResult}
                      </Text>
                    ) : null}
                    <OpenWorkSessionButton
                      theme={theme}
                      title={workSessionTitle(session)}
                      conversationId={workConversations.get(session.requestId ?? "")}
                      onOpen={onOpenSession}
                    />
                  </View>
                );
              })}
            </View>
          ) : null}

          {overview.warnings.map((warning, index) => {
            return (
              <Text key={`${index}-${warning}`} style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
                {warning}
              </Text>
            );
          })}
        </View>
      )}
      <Modal
        title={
          goalDeletionPreview !== null
            ? goalDeletionPreview.goal.status === "retired"
              ? `Goal ${goalDeletionPreview.goal.key} を削除`
              : `Goal ${goalDeletionPreview.goal.key} を退役`
            : selectedDetail === null
              ? "Loop 詳細"
              : selectedDetail.kind === "state-json"
                ? "Loop state.json"
                : selectedDetail.kind === "goal"
                  ? editingGoal
                    ? `Goal ${selectedDetail.item.key} を編集`
                    : `Goal ${selectedDetail.item.key}`
                  : selectedDetail.kind === "proposal"
                    ? "Proposal 詳細"
                    : "Inject 要求の詳細"
        }
        open={selectedDetail !== null || goalDeletionPreview !== null}
        onOpenChange={(open) => {
          if (!open) {
            if (updateGoalMutation.isPending || saveLoopStateJsonMutation.isPending || goalDeletionBusy) {
              return;
            }
            setSelectedDetail(null);
            setEditingGoal(false);
            setGoalDeletionPreview(null);
            updateGoalMutation.reset();
            saveLoopStateJsonMutation.reset();
            goalDeletionPrepareMutation.reset();
            goalDeletionRetireMutation.reset();
            goalDeletionPurgeMutation.reset();
          }
        }}
      >
        <Modal.Content>
          {goalDeletionPreview !== null ? (
            <GoalDeletionConfirmation
              theme={theme}
              preview={goalDeletionPreview}
              busy={goalDeletionRetireMutation.isPending || goalDeletionPurgeMutation.isPending}
              error={goalDeletionError}
              onCancel={() => {
                setGoalDeletionPreview(null);
                setGoalDeletionError(null);
                goalDeletionPrepareMutation.reset();
                goalDeletionRetireMutation.reset();
                goalDeletionPurgeMutation.reset();
              }}
              onConfirm={() => {
                const expected = {
                  key: goalDeletionPreview.goal.key,
                  identity: goalDeletionPreview.goal.identity,
                  revision: goalDeletionPreview.revision,
                };
                if (goalDeletionPreview.goal.status === "retired") {
                  goalDeletionPurgeMutation.mutate(expected);
                } else {
                  goalDeletionRetireMutation.mutate(expected);
                }
              }}
            />
          ) : selectedDetail === null ? null : selectedDetail.kind === "state-json" ? (
            loopStateJsonQuery.data === undefined ? (
              <Text
                style={{
                  color: loopStateJsonQuery.isError ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                  fontSize: 12,
                }}
              >
                {loopStateJsonQuery.isError
                  ? loopStateJsonQuery.error instanceof Error
                    ? loopStateJsonQuery.error.message
                    : "Loop state.json を読み込めませんでした。"
                  : "Loop state.json を読み込み中…"}
              </Text>
            ) : (
              <LoopStateJsonEditor
                key={loopStateJsonQuery.data.revision}
                theme={theme}
                snapshot={loopStateJsonQuery.data}
                busy={saveLoopStateJsonMutation.isPending}
                error={
                  saveLoopStateJsonMutation.error instanceof Error
                    ? saveLoopStateJsonMutation.error.message
                    : saveLoopStateJsonMutation.isError
                      ? "Loop state.json を保存できませんでした。"
                      : null
                }
                onCancel={() => {
                  return setSelectedDetail(null);
                }}
                onSave={(json, expectedRevision) => {
                  return saveLoopStateJsonMutation.mutate({
                    json,
                    expectedRevision,
                  });
                }}
              />
            )
          ) : selectedDetail.kind === "goal" ? (
            editingGoal ? (
              <GoalEditor
                key={selectedDetail.item.key}
                theme={theme}
                goal={selectedDetail.item}
                busy={updateGoalMutation.isPending}
                error={
                  updateGoalMutation.error instanceof Error
                    ? updateGoalMutation.error.message
                    : updateGoalMutation.isError
                      ? "Loop goal を更新できませんでした。"
                      : null
                }
                onCancel={() => {
                  setEditingGoal(false);
                  updateGoalMutation.reset();
                }}
                onSave={(input) => {
                  return updateGoalMutation.mutate(input);
                }}
              />
            ) : (
              <View style={{ gap: 12 }}>
                <MetadataRow theme={theme} label="key" value={selectedDetail.item.key} />
                <MetadataRow theme={theme} label="status" value={selectedDetail.item.status} />
                <MetadataRow theme={theme} label="objective" value={selectedDetail.item.objective} />
                <MetadataList theme={theme} label="scope" values={selectedDetail.item.scope} />
                <MetadataList theme={theme} label="constraints" values={selectedDetail.item.constraints} />
                <MetadataRow theme={theme} label="作成日時" value={selectedDetail.item.createdAt} />
                <MetadataRow theme={theme} label="更新日時" value={selectedDetail.item.updatedAt} />
                <MetadataRow theme={theme} label="レビュー期限" value={selectedDetail.item.reviewAt} />
                <MetadataRow theme={theme} label="最終patrol日時" value={selectedDetail.item.lastPatrolAt} />
                {overview?.goalEditingEnabled ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Goal ${selectedDetail.item.key} を編集`}
                    onPress={() => {
                      updateGoalMutation.reset();
                      setEditingGoal(true);
                    }}
                    style={{
                      alignSelf: "flex-start",
                      backgroundColor: theme.colors.accent,
                      paddingVertical: 9,
                      paddingHorizontal: 14,
                      borderRadius: 7,
                    }}
                  >
                    <Text
                      style={{
                        color: theme.colors.accentForeground,
                        fontWeight: "700",
                      }}
                    >
                      編集
                    </Text>
                  </Pressable>
                ) : (
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 12,
                    }}
                  >
                    明示的な Loop state / Bridge path が設定されているため、この画面からのGoal編集は無効です。
                  </Text>
                )}
              </View>
            )
          ) : selectedDetail.kind === "proposal" ? (
            <View style={{ gap: 12 }}>
              <MetadataRow theme={theme} label="key" value={selectedDetail.item.key} />
              <MetadataRow theme={theme} label="status" value={selectedDetail.item.status} />
              <MetadataRow theme={theme} label="decision" value={selectedDetail.item.decision} />
              <MetadataRow theme={theme} label="proposal reason（全文）" value={selectedDetail.item.reason} />
              <MetadataList theme={theme} label="goal keys" values={selectedDetail.item.goalKeys} />
              {selectedDetail.item.goals.map((goal) => {
                const goalLabel = `Goal ${goal.key}`;
                return (
                  <View key={goal.key} style={{ gap: 8 }}>
                    <MetadataRow theme={theme} label={`${goalLabel} status`} value={goal.status} />
                    <MetadataRow theme={theme} label={`${goalLabel} objective（全文）`} value={goal.objective} />
                    <MetadataList theme={theme} label={`${goalLabel} scope`} values={goal.scope} />
                    <MetadataList theme={theme} label={`${goalLabel} constraints`} values={goal.constraints} />
                    <MetadataRow theme={theme} label={`${goalLabel} createdAt`} value={goal.createdAt} />
                    <MetadataRow theme={theme} label={`${goalLabel} updatedAt`} value={goal.updatedAt} />
                    <MetadataRow theme={theme} label={`${goalLabel} reviewAt`} value={goal.reviewAt} />
                    <MetadataRow theme={theme} label={`${goalLabel} lastPatrolAt`} value={goal.lastPatrolAt} />
                  </View>
                );
              })}
              <MetadataRow theme={theme} label="作成日時" value={selectedDetail.item.createdAt} />
              <MetadataRow theme={theme} label="更新日時" value={selectedDetail.item.updatedAt} />
              <MetadataRow theme={theme} label="有効期限" value={selectedDetail.item.expiresAt} />
              <MetadataRow theme={theme} label="最終提醒日時" value={selectedDetail.item.lastReminderAt} />
              <MetadataRow
                theme={theme}
                label="提醒回数"
                value={selectedDetail.item.reminders === null ? null : String(selectedDetail.item.reminders)}
              />
              <MetadataList
                theme={theme}
                label="evidence occurrence keys"
                values={selectedDetail.item.evidenceOccurrenceKeys}
              />
            </View>
          ) : (
            <View style={{ gap: 12 }}>
              <MetadataRow theme={theme} label="key" value={selectedDetail.item.key} />
              <MetadataRow theme={theme} label="status" value={selectedDetail.item.status} />
              <MetadataRow theme={theme} label="decision" value={selectedDetail.item.decision} />
              <MetadataRow theme={theme} label="proposal key" value={selectedDetail.item.proposalKey} />
              <MetadataRow
                theme={theme}
                label="Inject request の proposal reason（全文）"
                value={selectedDetail.item.proposalReason}
              />
              <MetadataList
                theme={theme}
                label="proposal evidence occurrence keys"
                values={selectedDetail.item.proposalEvidenceOccurrenceKeys}
              />
              <MetadataRow theme={theme} label="patrol goal key" value={selectedDetail.item.patrolGoalKey} />
              <MetadataList theme={theme} label="goal keys" values={selectedDetail.item.goalKeys} />
              {selectedDetail.item.goals.map((goal) => {
                const goalLabel = goal.key === selectedDetail.item.patrolGoalKey ? "巡査対象" : `Goal ${goal.key}`;
                return (
                  <View key={goal.key} style={{ gap: 8 }}>
                    <MetadataRow theme={theme} label={`${goalLabel} status`} value={goal.status} />
                    <MetadataRow theme={theme} label={`${goalLabel} objective（全文）`} value={goal.objective} />
                    <MetadataList theme={theme} label={`${goalLabel} scope`} values={goal.scope} />
                    <MetadataList theme={theme} label={`${goalLabel} constraints`} values={goal.constraints} />
                    <MetadataRow theme={theme} label={`${goalLabel} createdAt`} value={goal.createdAt} />
                    <MetadataRow theme={theme} label={`${goalLabel} updatedAt`} value={goal.updatedAt} />
                    <MetadataRow theme={theme} label={`${goalLabel} reviewAt`} value={goal.reviewAt} />
                    <MetadataRow theme={theme} label={`${goalLabel} lastPatrolAt`} value={goal.lastPatrolAt} />
                  </View>
                );
              })}
              <MetadataRow theme={theme} label="authorization" value={selectedDetail.item.authorizedBy} />
              <MetadataRow theme={theme} label="承認日時" value={selectedDetail.item.authorizedAt} />
              <MetadataRow theme={theme} label="request ID" value={selectedDetail.item.requestId} />
              <MetadataRow theme={theme} label="作成日時" value={selectedDetail.item.createdAt} />
              <MetadataRow theme={theme} label="更新日時" value={selectedDetail.item.updatedAt} />
              <MetadataRow
                theme={theme}
                label="attempts"
                value={selectedDetail.item.attempts === null ? null : String(selectedDetail.item.attempts)}
              />
              <MetadataRow theme={theme} label="Inject日時" value={selectedDetail.item.injectedAt} />
              <MetadataRow theme={theme} label="last error（全文）" value={selectedDetail.item.lastError} />
              <MetadataRow
                theme={theme}
                label="delivered evidence key"
                value={selectedDetail.item.deliveredEvidenceKey}
              />
            </View>
          )}
        </Modal.Content>
      </Modal>
    </ScrollView>
  );
}

function WorkInstructionForm({
  theme,
  session,
  onSend,
}: {
  theme: PluginScreenProps["theme"];
  session: SessionSummary;
  onSend(content: string): Promise<SessionSteerStatus>;
}) {
  const {
    control,
    handleSubmit,
    reset,
    formState: { isSubmitting },
  } = useForm<{ content: string }>({ defaultValues: { content: "" } });
  const [result, setResult] = useState<{ message: string; color: string } | null>(null);
  const accepting = acceptsWorkInstruction(session.state);

  async function submitContent({ content }: { content: string }) {
    setResult(null);
    try {
      const status = await onSend(content);
      setResult({
        message: workInstructionMessage(status),
        color: status === "accepted" ? theme.colors.statusSuccess : theme.colors.statusWarning,
      });
      if (status === "accepted") {
        reset({ content: "" });
      }
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : "原因不明";
      setResult({
        message: `指示を送れませんでした（${reason}）。もう一度送っても、同じ指示は重複しません。`,
        color: theme.colors.statusDanger,
      });
    }
  }

  return (
    <View
      style={{
        borderTopColor: theme.colors.border,
        borderTopWidth: 1,
        paddingHorizontal: 10,
        paddingVertical: 8,
        gap: 6,
      }}
    >
      {accepting ? null : (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{workInstructionMessage("finished")}</Text>
      )}
      {accepting && result !== null ? (
        <Text style={{ color: result.color, fontSize: 12 }}>{result.message}</Text>
      ) : null}
      <Controller
        control={control}
        name="content"
        render={({ field }) => {
          const disabled = !accepting || isSubmitting || field.value.trim() === "";
          return (
            <Activity mode={accepting || field.value !== "" ? "visible" : "hidden"}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <View style={{ flex: 1 }}>
                  <FreeTextEditorSheet
                    theme={theme}
                    accessibilityLabel={`#${session.conversationId} ${sessionTitle(session)} への追加の指示`}
                    placeholder="追加の指示を入力…"
                    value={field.value}
                    onChange={(content) => {
                      field.onChange(content);
                      setResult(null);
                    }}
                    // 送れなくなった後も、書きかけの指示をコピーできるように開けるままにする
                    disabled={isSubmitting}
                  />
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="追加の指示を送信"
                  disabled={disabled}
                  onPress={() => {
                    return void handleSubmit(submitContent)();
                  }}
                  style={{
                    backgroundColor: disabled ? theme.colors.surface2 : theme.colors.accent,
                    borderRadius: 17,
                    opacity: disabled ? 0.6 : 1,
                    padding: 8,
                  }}
                >
                  <Icon
                    name="Send"
                    size={18}
                    color={disabled ? theme.colors.foregroundMuted : theme.colors.accentForeground}
                  />
                </Pressable>
              </View>
            </Activity>
          );
        }}
      />
    </View>
  );
}

function SessionsView({
  theme,
  sessions,
  totalSessions,
  warnings,
  isLoading,
  isError,
  selectedConversationId,
  mainConversationId,
  isStopping,
  stoppingConversationId,
  onConfirmStop,
  onSendInstruction,
  onSelectConversation,
  onClearSelection,
  now,
  tailEntries,
  tailWarnings,
  tailIsLoading,
  tailIsError,
  loadEntryText,
}: {
  theme: PluginScreenProps["theme"];
  sessions: readonly SessionSummary[];
  totalSessions: number;
  warnings: readonly string[];
  isLoading: boolean;
  isError: boolean;
  selectedConversationId: number | null;
  mainConversationId: number | null;
  isStopping: boolean;
  stoppingConversationId: number | null;
  onConfirmStop(session: SessionSummary): Promise<void>;
  onSendInstruction(session: SessionSummary, content: string): Promise<SessionSteerStatus>;
  onSelectConversation(conversationId: number): void;
  onClearSelection(): void;
  now: number;
  tailEntries: readonly TailEntry[];
  tailWarnings: readonly string[];
  tailIsLoading: boolean;
  tailIsError: boolean;
  loadEntryText(entry: TailEntry): Promise<string | null>;
}) {
  const [stopConfirmationConversationId, setStopConfirmationConversationId] = useState<number | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);
  const selectedSession = sessions.find((session) => {
    return session.conversationId === selectedConversationId;
  });

  async function confirmSessionStop(session: SessionSummary) {
    setStopError(null);
    try {
      await onConfirmStop(session);
      setStopConfirmationConversationId(null);
    } catch (error) {
      setStopError(error instanceof Error ? error.message : "セッションを停止できませんでした");
    }
  }

  // PanResponder は初回レンダーの closure を保持するため、計測値は state ではなく ref で追跡する。
  const containerHeightRef = useRef(0);
  const [snap, setSnap] = useState<SessionSheetSnap>("half");
  const sheetHeight = useRef(new Animated.Value(0)).current;
  const heightRef = useRef(0);
  const dragStartHeightRef = useRef(0);
  const closingRef = useRef(false);

  function animateSheetTo(height: number, onComplete?: () => void) {
    heightRef.current = height;
    sheetHeight.stopAnimation();
    Animated.timing(sheetHeight, {
      toValue: height,
      duration: 280,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: false,
    }).start(onComplete);
  }

  function animateToSnap(nextSnap: SessionSheetSnap) {
    setSnap(nextSnap);
    animateSheetTo(sessionSheetHeight(nextSnap, containerHeightRef.current));
  }

  function handleSelectConversation(conversationId: number) {
    closingRef.current = false;
    onSelectConversation(conversationId);
    // 選択直後は半分まで引き上げる。コンテナ高さが未計測なら onLayout で補う。
    if (containerHeightRef.current > 0) {
      animateToSnap("half");
    }
  }

  function handleClose() {
    if (closingRef.current) {
      return;
    }
    closingRef.current = true;
    animateSheetTo(0, () => {
      return onClearSelection();
    });
  }

  function handleLayout(event: { nativeEvent: { layout: { height: number } } }) {
    const height = event.nativeEvent.layout.height;
    if (height > 0 && height !== containerHeightRef.current) {
      containerHeightRef.current = height;
      if (selectedConversationId !== null && heightRef.current === 0) {
        animateSheetTo(sessionSheetHeight("half", height));
      }
    }
  }

  const { current: panResponder } = useRef(
    PanResponder.create({
      // タップはボタンに譲り、縦方向のドラッグ（8px超）だけをシートの伸縮に使う。
      onStartShouldSetPanResponder: () => {
        return false;
      },
      onMoveShouldSetPanResponder: (_event, gestureState) => {
        return Math.abs(gestureState.dy) > 8;
      },
      onPanResponderGrant: () => {
        sheetHeight.stopAnimation();
        dragStartHeightRef.current = heightRef.current;
      },
      onPanResponderMove: (_event, gestureState) => {
        const nextHeight = clampSessionSheetHeight(
          dragStartHeightRef.current - gestureState.dy,
          containerHeightRef.current,
        );
        heightRef.current = nextHeight;
        sheetHeight.setValue(nextHeight);
      },
      onPanResponderRelease: (_event, gestureState) => {
        animateToSnap(
          nearestSessionSheetSnap(
            clampSessionSheetHeight(dragStartHeightRef.current - gestureState.dy, containerHeightRef.current),
            containerHeightRef.current,
          ),
        );
      },
      onPanResponderTerminationRequest: () => {
        return false;
      },
    }),
  );

  return (
    <View style={{ flex: 1, position: "relative", gap: 10 }} onLayout={handleLayout}>
      <View style={{ gap: 4 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>
          セッション ({sessions.length}){isError ? " · 読み込み失敗" : ""}
          {isLoading && sessions.length === 0 ? " · 読み込み中…" : ""}
        </Text>
        {warnings.map((warning, index) => {
          return (
            <Text key={`${index}-${warning}`} style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
              {warning}
            </Text>
          );
        })}
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 6 }}>
        {totalSessions > sessions.length ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            全 {totalSessions} 件のうち {sessions.length} 件を表示しています。
          </Text>
        ) : null}
        {sessions.length === 0 && !isLoading ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>表示できるセッションはありません。</Text>
        ) : null}
        {sessions.map((session) => {
          return (
            <SessionRow
              key={session.conversationId}
              theme={theme}
              session={session}
              selected={session.conversationId === selectedConversationId}
              now={now}
              canStop={
                (session.state === "running" || session.state === "waiting") &&
                (session.role === "child"
                  ? session.parentConversationId === mainConversationId
                  : session.conversationId === mainConversationId)
              }
              isStopping={isStopping && stoppingConversationId === session.conversationId}
              confirmingStop={stopConfirmationConversationId === session.conversationId}
              stopError={stopConfirmationConversationId === session.conversationId ? stopError : null}
              onRequestStop={() => {
                setStopError(null);
                setStopConfirmationConversationId(session.conversationId);
              }}
              onCancelStop={() => {
                setStopConfirmationConversationId(null);
                setStopError(null);
              }}
              onConfirmStop={() => {
                return void confirmSessionStop(session);
              }}
              onPress={() => {
                return handleSelectConversation(session.conversationId);
              }}
            />
          );
        })}
      </ScrollView>

      {selectedConversationId === null ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          セッションを選ぶと直近アクションを表示します。
        </Text>
      ) : (
        <>
          {snap !== "peek" ? (
            <Pressable
              accessibilityLabel="セッション詳細を半分だけ表示する"
              onPress={() => {
                return animateToSnap("peek");
              }}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                backgroundColor: "rgba(0, 0, 0, 0.35)",
              }}
            />
          ) : null}
          <Animated.View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 0,
              height: sheetHeight,
              backgroundColor: theme.colors.surface1,
              borderTopColor: theme.colors.border,
              borderTopWidth: 1,
              borderTopLeftRadius: 12,
              borderTopRightRadius: 12,
              overflow: "hidden",
            }}
          >
            <View
              {...panResponder.panHandlers}
              accessibilityRole="adjustable"
              accessibilityLabel="セッション詳細の高さをドラッグで変更"
              style={{ height: 64, paddingTop: 4, paddingHorizontal: 10, gap: 6 }}
            >
              <View style={{ alignSelf: "stretch", height: 20, alignItems: "center", justifyContent: "center" }}>
                <View
                  style={{
                    width: 36,
                    height: 4,
                    borderRadius: 2,
                    backgroundColor: theme.colors.foregroundMuted,
                  }}
                />
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Text style={{ color: theme.colors.foreground, fontWeight: "700", flex: 1 }} numberOfLines={1}>
                  #{selectedConversationId}{" "}
                  {selectedSession === undefined ? "直近アクション" : sessionTitle(selectedSession)}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    snap === "full" ? "セッション詳細を半分に縮める" : "セッション詳細を全画面に広げる"
                  }
                  onPress={() => {
                    return animateToSnap(nextSessionSheetSnap(snap));
                  }}
                  style={{
                    borderColor: theme.colors.border,
                    borderWidth: 1,
                    borderRadius: 6,
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                  }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {snap === "full" ? "半分に" : "全画面に"}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="セッション詳細を閉じる"
                  onPress={handleClose}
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
            </View>
            <ScrollView
              style={{ flex: 1 }}
              contentContainerStyle={{ gap: 4, paddingHorizontal: 10, paddingBottom: 12 }}
            >
              {tailWarnings.map((warning, index) => {
                return (
                  <Text key={`${index}-${warning}`} style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
                    {warning}
                  </Text>
                );
              })}
              {tailEntries.map((entry) => {
                const quietLabel = quietEntryLabel(entry);
                if (quietLabel !== null) {
                  return (
                    <QuietEntryRow
                      key={entry.entryId}
                      theme={theme}
                      label={quietLabel}
                      entry={entry}
                      loadFullText={
                        isToolExecutionEntry(entry)
                          ? () => {
                              return loadEntryText(entry);
                            }
                          : undefined
                      }
                    />
                  );
                }
                return (
                  <View key={entry.entryId} style={{ gap: 2 }}>
                    <Text
                      style={{
                        color: entry.isError === true ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                        fontSize: 11,
                      }}
                    >
                      {formatClock(entry.timestamp)} · {entry.kind}
                      {entry.toolName !== null ? ` · ${entry.toolName}` : ""}
                    </Text>
                    <ExpandableText
                      theme={theme}
                      text={entry.summary}
                      lines={3}
                      loadFullText={() => {
                        return loadEntryText(entry);
                      }}
                      color={entry.isError === true ? theme.colors.statusDanger : theme.colors.foreground}
                    />
                  </View>
                );
              })}
              {tailEntries.length === 0 && !tailIsLoading && !tailIsError ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>直近アクションはありません。</Text>
              ) : null}
              {tailIsLoading && tailEntries.length === 0 ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>読み込み中…</Text>
              ) : null}
              {tailIsError ? (
                <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>entry を読み込めませんでした。</Text>
              ) : null}
            </ScrollView>
            {selectedSession === undefined || selectedSession.loopWork === null ? null : (
              <WorkInstructionForm
                key={selectedSession.conversationId}
                theme={theme}
                session={selectedSession}
                onSend={(content) => {
                  return onSendInstruction(selectedSession, content);
                }}
              />
            )}
          </Animated.View>
        </>
      )}
    </View>
  );
}

function DecisionInboxItemDetails({
  theme,
  item,
}: {
  theme: PluginScreenProps["theme"];
  item: DecisionInboxSnapshot["items"][number] | DecisionInboxArchiveSnapshot["items"][number]["item"];
}) {
  return (
    <View style={{ gap: 2 }}>
      {(item.status === "answered" ? [] : decisionInboxItemVerificationDetails(item)).map((detail, index) => {
        return (
          <Text key={`${item.id}-${index}`} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {detail}
          </Text>
        );
      })}
    </View>
  );
}

// 回答欄を出さない判断待ちに、回答できない理由と代わりの操作を示す
function DecisionInboxAnswerUnavailableNote({
  theme,
  item,
  now,
}: {
  theme: PluginScreenProps["theme"];
  item: DecisionInboxSnapshot["items"][number];
  now: number;
}) {
  const guidance = decisionInboxItemAnswerUnavailableGuidance(item, now);
  if (guidance === null) return null;
  return <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{guidance}</Text>;
}

function deliveryToneColor(theme: PluginScreenProps["theme"], tone: DecisionAnswerDeliveryTone) {
  switch (tone) {
    case "success":
      return theme.colors.statusSuccess;
    case "danger":
      return theme.colors.statusDanger;
    case "warning":
      return theme.colors.statusWarning;
    case "neutral":
      return theme.colors.foreground;
    case "muted":
      return theme.colors.foregroundMuted;
  }
}

// 回答を main 会話へ届ける配送の状況。画面を切り替えなくても「届いたか」が分かるようにする
function DecisionAnswerDeliveryStatus({
  theme,
  answer,
}: {
  theme: PluginScreenProps["theme"];
  answer: DecisionInboxAnswer;
}) {
  return (
    <View style={{ gap: 2 }}>
      <Text
        style={{
          color: deliveryToneColor(theme, decisionAnswerDeliveryTone(answer.delivery)),
          fontSize: 12,
          fontWeight: "700",
        }}
      >
        {decisionAnswerDeliveryLabel(answer.delivery)}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        {[`回答 ${answer.id}`, answer.answeredAt, ...decisionAnswerDeliveryDetails(answer.delivery)].join(" · ")}
      </Text>
    </View>
  );
}

// 全質問に回答して未解決の一覧から外れた項目。回答の配送状況を、閉じた後も画面で確認できるようにする
function DecisionInboxAnsweredSection({
  theme,
  answered,
}: {
  theme: PluginScreenProps["theme"];
  answered: DecisionInboxSnapshot["answered"];
}) {
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
        直近の回答済み {answered.length} 件
      </Text>
      {answered.map((item) => {
        return (
          <View
            key={item.id}
            style={{
              borderColor: theme.colors.border,
              borderWidth: 1,
              borderRadius: 8,
              padding: 10,
              gap: 6,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>{item.title}</Text>
            {item.questions?.map((question) => {
              return (
                <View key={question.id} style={{ gap: 2 }}>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {question.number}. {question.ask}
                  </Text>
                  <Text style={{ color: theme.colors.foreground }}>回答: {decisionAnswerContent(question)}</Text>
                  {question.answer === null ? null : (
                    <DecisionAnswerDeliveryStatus theme={theme} answer={question.answer} />
                  )}
                </View>
              );
            })}
          </View>
        );
      })}
    </View>
  );
}

// 自由記述は一覧の ScrollView 内に置くと、キーボード出現時に入力欄がキーボードに
// 覆われてしまう。入力欄をタップしたらモーダル（コンパクト時はシート）で編集し、
// 入力欄を flex:1 でシート高さに追従させ、確定ボタンをその直下に固定することで
// キーボード表示中も入力欄とボタンがシート内に収まるようにする。
// Modal.Content はスクロールさせない（scrollable={false}）: 既定のスクロール可能 body
// ではキーボード出現時に入力欄がスクロール領域の外へ押し出されるため。
// 入力は uncontrolled（defaultValue）で、キー入力ごとの書き戻しによる日本語 IME
// 変換の途中確定を避ける。変更は onChangeText だけへ同期する。
function FreeTextEditorSheet({
  theme,
  accessibilityLabel,
  placeholder,
  value,
  onChange,
  disabled,
}: {
  theme: PluginScreenProps["theme"];
  accessibilityLabel: string;
  placeholder: string;
  value: string;
  onChange(value: string): void;
  disabled?: boolean;
}) {
  const [editorOpen, setEditorOpen] = useState(false);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        disabled={disabled}
        onPress={() => {
          setEditorOpen(true);
        }}
        style={{
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          padding: 10,
          minHeight: 44,
          justifyContent: "center",
          opacity: disabled ? 0.55 : 1,
        }}
      >
        <Text
          numberOfLines={3}
          style={{ color: value === "" ? theme.colors.foregroundMuted : theme.colors.foreground }}
        >
          {value === "" ? placeholder : value}
        </Text>
      </Pressable>
      <Modal title={accessibilityLabel} open={editorOpen} onOpenChange={setEditorOpen}>
        <Modal.Content scrollable={false}>
          <View style={{ flex: 1, minHeight: 0, gap: 12 }}>
            {editorOpen ? (
              <PaseoTextInput
                accessibilityLabel={accessibilityLabel}
                placeholder={placeholder}
                placeholderTextColor={theme.colors.foregroundMuted}
                multiline
                defaultValue={value}
                onChangeText={onChange}
                style={{
                  flex: 1,
                  minHeight: 96,
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                  borderWidth: 1,
                  borderRadius: 8,
                  padding: 12,
                  textAlignVertical: "top",
                }}
              />
            ) : null}
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setEditorOpen(false);
              }}
              style={{
                alignSelf: "flex-start",
                backgroundColor: theme.colors.accent,
                paddingVertical: 9,
                paddingHorizontal: 14,
                borderRadius: 7,
              }}
            >
              <Text style={{ color: theme.colors.accentForeground, fontWeight: "700" }}>入力を反映</Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>
    </>
  );
}

function WorkGroupDecisionCard({
  item,
  theme,
  busy,
  error,
  onAnswer,
}: {
  item: WorkGroupDecisionItem;
  theme: PluginScreenProps["theme"];
  busy: boolean;
  error: string | null;
  onAnswer(input: WorkGroupDecisionAnswerInput): void;
}) {
  const { control, handleSubmit } = useForm<{ answers: string[] }>({
    defaultValues: {
      answers: item.questions.map(() => {
        return "";
      }),
    },
  });
  const pendingSubmission = useRef<{ payload: string; requestId: string } | null>(null);

  function submit(data: { answers: string[] }) {
    const answers = item.questions.map((question, index) => {
      const value = data.answers[index]?.trim() ?? "";
      const selectedChoice = question.choices.find((choice) => {
        return value === `choice:${choice.id}`;
      });
      return {
        questionId: question.questionId,
        choiceId: selectedChoice?.id ?? null,
        text: selectedChoice === undefined ? value || null : null,
      };
    });
    const payload = JSON.stringify(answers);
    const requestId =
      pendingSubmission.current?.payload === payload
        ? pendingSubmission.current.requestId
        : globalThis.crypto.randomUUID();
    pendingSubmission.current = { payload, requestId };
    onAnswer({
      workGroupId: item.workGroupId,
      expectedRevision: item.revision,
      answerRequestId: requestId,
      answers,
    });
  }

  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 12,
        padding: 16,
        gap: 10,
      }}
    >
      <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "700" }}>
        作業グループの確認 · {item.target.repository}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        {item.target.branch} · {item.target.headSha}
      </Text>
      {item.target.pullRequestUrl === null ? null : <Markdown>{item.target.pullRequestUrl}</Markdown>}
      {item.questions.map((question, index) => {
        return (
          <View key={question.questionId} style={{ gap: 7, marginTop: 4 }}>
            <Markdown>{question.question}</Markdown>
            {question.context === "" ? null : <Markdown>{question.context}</Markdown>}
            <Controller
              control={control}
              name={`answers.${index}`}
              rules={{
                validate: (value) => {
                  return (
                    question.choices.some((choice) => {
                      return value === `choice:${choice.id}`;
                    }) ||
                    (question.allowFreeText && value.trim().length > 0)
                  );
                },
              }}
              render={({ field, fieldState }) => {
                const isChoice = question.choices.some((choice) => {
                  return field.value === `choice:${choice.id}`;
                });
                return (
                  <View style={{ gap: 7 }}>
                    {question.choices.map((choice) => {
                      const selected = field.value === `choice:${choice.id}`;
                      return (
                        <Pressable
                          key={choice.id}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          disabled={busy}
                          onPress={() => {
                            field.onChange(`choice:${choice.id}`);
                          }}
                          style={{
                            borderColor: selected ? theme.colors.accent : theme.colors.border,
                            borderWidth: 1,
                            borderRadius: 7,
                            padding: 10,
                            backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                            opacity: busy ? 0.55 : 1,
                          }}
                        >
                          <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>{choice.label}</Text>
                          {choice.meaning === "" ? null : <Markdown>{choice.meaning}</Markdown>}
                        </Pressable>
                      );
                    })}
                    {question.allowFreeText ? (
                      <FreeTextEditorSheet
                        key={`${question.questionId}:${isChoice ? "choice" : "text"}`}
                        theme={theme}
                        accessibilityLabel={`${question.question} の自由記述`}
                        placeholder="自由記述"
                        value={isChoice ? "" : field.value}
                        onChange={field.onChange}
                        disabled={busy}
                      />
                    ) : null}
                    {fieldState.error ? (
                      <Text style={{ color: theme.colors.statusDanger }}>この質問に回答してください。</Text>
                    ) : null}
                  </View>
                );
              }}
            />
          </View>
        );
      })}
      {error === null ? null : <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{error}</Text>}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="すべて回答して作業を許可"
        disabled={busy}
        onPress={() => {
          return void handleSubmit(submit)();
        }}
        style={{
          backgroundColor: theme.colors.accent,
          borderRadius: 8,
          minHeight: 44,
          alignItems: "center",
          justifyContent: "center",
          marginTop: 4,
          opacity: busy ? 0.55 : 1,
        }}
      >
        <Text style={{ color: theme.colors.accentForeground, fontWeight: "700" }}>
          {busy ? "回答を保存中…" : "すべて回答して作業を許可"}
        </Text>
      </Pressable>
    </View>
  );
}

function DecisionInboxView({
  theme,
  snapshot,
  items,
  workGroupSnapshot,
  now,
  isLoading,
  isError,
  workGroupIsLoading,
  workGroupIsError,
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
}: {
  theme: PluginScreenProps["theme"];
  snapshot: DecisionInboxSnapshot | null;
  items: DecisionInboxSnapshot["items"];
  workGroupSnapshot: WorkGroupDecisionListSnapshot | null;
  now: number;
  isLoading: boolean;
  isError: boolean;
  workGroupIsLoading: boolean;
  workGroupIsError: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onLoadMore(): void;
}) {
  const [itemToArchive, setItemToArchive] = useState<DecisionInboxSnapshot["items"][number] | null>(null);
  const [showArchive, setShowArchive] = useState(false);
  const [answerText, setAnswerText] = useState<Record<string, string>>({});
  const [answerChoice, setAnswerChoice] = useState<Record<string, string | null>>({});
  const [answerRequestIds, setAnswerRequestIds] = useState<Record<string, string>>({});
  const inboxRpc = {
    archiveItem: useRpc(decisionInboxArchiveItemRpc),
    answer: useRpc(decisionInboxAnswerRpc),
    answerWorkGroup: useRpc(decisionWorkGroupAnswerRpc),
    fetchArchive: useRpc(decisionInboxArchiveListRpc),
  };
  const queryClient = useQueryClient();
  const toast = useToast();
  const archiveQuery = useInfiniteQuery({
    queryKey: ["session-monitor", "decision-inbox-archive"],
    queryFn: ({ pageParam }) => {
      return inboxRpc.fetchArchive({ cursor: pageParam, limit: 20 });
    },
    initialPageParam: initialDecisionInboxCursor(),
    getNextPageParam: (lastPage) => {
      return lastPage.snapshot.nextCursor ?? undefined;
    },
    enabled: showArchive,
    refetchInterval: showArchive ? LOOP_POLL_MS : false,
    refetchIntervalInBackground: false,
  });
  const archivePages = archiveQuery.data?.pages ?? [];
  const archiveSnapshot: DecisionInboxArchiveSnapshot | null = archivePages[0]?.snapshot ?? null;
  const archiveMutation = useMutation({
    mutationFn: inboxRpc.archiveItem,
    onSuccess: async () => {
      setAnswerRequestIds({});
      setAnswerText({});
      setAnswerChoice({});
      await queryClient.invalidateQueries({
        queryKey: ["session-monitor", "decision-inbox"],
      });
      await queryClient.invalidateQueries({
        queryKey: ["session-monitor", "decision-inbox-archive"],
      });
      setItemToArchive(null);
      toast.show("判断待ちをアーカイブへ移しました。元の判断記録は保持されています。", {
        variant: "success",
      });
    },
  });
  const answerMutation = useMutation({
    mutationFn: inboxRpc.answer,
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["session-monitor", "decision-inbox"],
      });
      toast.show("回答を記録し、main会話への配送を開始しました。", {
        variant: "success",
      });
    },
  });
  const workGroupAnswerMutation = useMutation({
    mutationFn: inboxRpc.answerWorkGroup,
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["session-monitor", "decision-work-groups"],
      });
      toast.show("作業グループへの回答を記録しました。", { variant: "success" });
    },
    onError: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["session-monitor", "decision-work-groups"],
      });
    },
  });
  const answered = snapshot?.answered ?? [];
  const workGroupItems = workGroupSnapshot?.items ?? [];
  const decisionListComplete =
    snapshot?.complete === true && workGroupSnapshot?.available === true && !isError && !workGroupIsError;
  const totalUnresolved = (snapshot?.totalUnresolved ?? 0) + workGroupItems.length;

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 10, paddingBottom: 24 }}>
      <View style={{ gap: 4 }}>
        <Text
          style={{
            color: theme.colors.foreground,
            fontSize: 16,
            fontWeight: "700",
          }}
        >
          {snapshot === null
            ? workGroupSnapshot?.available === true
              ? `確認できた作業グループ ${workGroupItems.length} 件（他の判断元は未確認）`
              : "判断待ちの件数は未確認"
            : decisionListComplete
              ? `未解決 ${totalUnresolved} 件`
              : `確認できた項目 ${totalUnresolved} 件以上（一覧不完全）`}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {snapshot === null ? "0件とは判断できません。" : `確認時刻: ${snapshot.checkedAt}`}
        </Text>
      </View>
      {isLoading && snapshot === null ? (
        <Text style={{ color: theme.colors.foregroundMuted }}>判断待ちを確認中…</Text>
      ) : null}
      {isError ? (
        <Text style={{ color: theme.colors.statusWarning }}>
          Araya Bridge から一覧を取得できません。前回の件数や表示中の項目は最新状態とは限りません。
        </Text>
      ) : null}
      {workGroupIsLoading && workGroupSnapshot === null ? (
        <Text style={{ color: theme.colors.foregroundMuted }}>作業グループの確認待ちを確認中…</Text>
      ) : null}
      {workGroupIsError ? (
        <Text style={{ color: theme.colors.statusWarning }}>
          作業グループの確認待ちを取得できません。表示中の項目は最新状態とは限りません。
        </Text>
      ) : null}
      {(workGroupSnapshot?.warnings ?? []).map((warning, index) => {
        return (
          <Text key={`work-group-${index}`} style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
            {warning}
          </Text>
        );
      })}
      {snapshot?.sources.map((source) => {
        return (
          <View key={source.source} style={{ gap: 2 }}>
            <Text
              style={{
                color: source.available ? theme.colors.foregroundMuted : theme.colors.statusWarning,
                fontSize: 12,
              }}
            >
              {source.source}: {source.available ? "利用可能" : "利用不可"}
            </Text>
            {source.warnings.map((warning, index) => {
              return (
                <Text key={`${source.source}-${index}`} style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
                  {warning}
                </Text>
              );
            })}
          </View>
        );
      })}
      {decisionListComplete && totalUnresolved === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted }}>未解決の判断はありません。</Text>
      ) : null}
      {!decisionListComplete && items.length === 0 && workGroupItems.length === 0 ? (
        <Text style={{ color: theme.colors.statusWarning }}>
          読み取れた範囲では項目がありません。すべての判断元を確認できるまで「0件」とはみなしません。
        </Text>
      ) : null}
      {workGroupSnapshot?.available === true ? (
        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
            作業グループの確認待ち {workGroupItems.length} 件
          </Text>
          {workGroupItems.map((item) => {
            return (
              <WorkGroupDecisionCard
                key={`${item.workGroupId}:${item.revision}`}
                item={item}
                theme={theme}
                busy={workGroupAnswerMutation.isPending}
                error={
                  workGroupAnswerMutation.isError &&
                  workGroupAnswerMutation.variables?.workGroupId === item.workGroupId &&
                  workGroupAnswerMutation.variables?.expectedRevision === item.revision
                    ? workGroupAnswerMutation.error instanceof Error &&
                      workGroupAnswerMutation.error.message === "work_group_revision_stale"
                      ? "表示後に質問が更新されました。最新の内容を確認してください。"
                      : "回答の結果を確認できません。未回答の場合は最新の内容を確認して再送してください。"
                    : null
                }
                onAnswer={(input) => {
                  workGroupAnswerMutation.reset();
                  workGroupAnswerMutation.mutate(input);
                }}
              />
            );
          })}
          {workGroupItems.length === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted }}>作業グループの確認待ちはありません。</Text>
          ) : null}
        </View>
      ) : null}
      {answered.length > 0 ? <DecisionInboxAnsweredSection theme={theme} answered={answered} /> : null}
      {items.map((item) => {
        return (
          <View
            key={item.id}
            style={{
              borderColor: item.status === "stale" ? theme.colors.statusWarning : theme.colors.border,
              borderWidth: 1,
              borderRadius: 8,
              padding: 10,
              gap: 5,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text
                style={{
                  color: item.status === "stale" ? theme.colors.statusWarning : theme.colors.foreground,
                  fontWeight: "700",
                  flex: 1,
                }}
              >
                {decisionInboxItemStatusLabel(item, now)} · {item.title}
              </Text>
              {decisionInboxItemCanArchive(item, now) ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={decisionInboxItemArchiveActionLabel(item, now)}
                  accessibilityHint={
                    item.source === "loop-proposal"
                      ? "通常の判断待ち一覧からアーカイブへ移動します。Loop proposal は終了状態になり、元の判断記録は保持されます。"
                      : "通常の判断待ち一覧からアーカイブへ移動します。元の判断記録は保持されます。"
                  }
                  onPress={() => {
                    archiveMutation.reset();
                    setItemToArchive(item);
                  }}
                  disabled={archiveMutation.isPending}
                  style={{
                    borderColor: theme.colors.border,
                    borderWidth: 1,
                    borderRadius: 7,
                    padding: 7,
                    opacity: archiveMutation.isPending ? 0.6 : 1,
                  }}
                >
                  <Text
                    style={{
                      color: theme.colors.statusWarning,
                      fontSize: 12,
                      fontWeight: "700",
                    }}
                  >
                    保管
                  </Text>
                </Pressable>
              ) : null}
            </View>
            {/* GitHub参照などのURLをリンクとして開けるよう、判断本文はhostのMarkdown rendererで描画する */}
            <Markdown>{item.question}</Markdown>
            {item.owner === null ? null : (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>担当: {item.owner}</Text>
            )}
            {item.context !== "" ? <Markdown>{item.context}</Markdown> : null}
            {item.choices.length > 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                選択肢:{" "}
                {item.choices
                  .map((choice) => {
                    return choice.label;
                  })
                  .join(" / ")}
              </Text>
            ) : null}
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {item.source} · {item.sourceKey} · 作成 {item.createdAt}
              {item.dueAt === null ? "" : ` · 期限 ${item.dueAt}`}
            </Text>
            <DecisionInboxItemDetails theme={theme} item={item} />
            <DecisionInboxAnswerUnavailableNote theme={theme} item={item} now={now} />
            {item.questions?.map((question) => {
              const key = `${item.id}:${question.id}`;
              const selected = answerChoice[key] ?? null;
              const currentAnswer = question.answer;
              return (
                <View
                  key={question.id}
                  style={{
                    borderTopWidth: 1,
                    borderColor: theme.colors.border,
                    paddingTop: 8,
                    gap: 6,
                  }}
                >
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontWeight: "700",
                    }}
                  >
                    {question.number}. {question.ask}
                  </Text>
                  {question.choices.map((choice) => {
                    return (
                      <Pressable
                        key={choice.id}
                        onPress={() => {
                          setAnswerChoice((state) => {
                            return { ...state, [key]: choice.id };
                          });
                          setAnswerRequestIds((state) => {
                            const next = { ...state };
                            delete next[key];
                            return next;
                          });
                        }}
                        style={{
                          padding: 7,
                          borderWidth: 1,
                          borderColor: selected === choice.id ? theme.colors.foreground : theme.colors.border,
                          borderRadius: 6,
                        }}
                      >
                        <Text style={{ color: theme.colors.foreground }}>{choice.meaning}</Text>
                      </Pressable>
                    );
                  })}
                  <FreeTextEditorSheet
                    theme={theme}
                    accessibilityLabel={`${question.ask} の自由記述`}
                    placeholder="自由記述（任意）"
                    value={answerText[key] ?? currentAnswer?.text ?? ""}
                    onChange={(text) => {
                      setAnswerText((state) => {
                        return { ...state, [key]: text };
                      });
                      setAnswerRequestIds((state) => {
                        const next = { ...state };
                        delete next[key];
                        return next;
                      });
                    }}
                  />
                  {currentAnswer ? <DecisionAnswerDeliveryStatus theme={theme} answer={currentAnswer} /> : null}
                  {answerMutation.isError &&
                  answerMutation.variables?.itemId === item.id &&
                  answerMutation.variables?.questionId === question.id ? (
                    <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                      {decisionAnswerErrorMessage(answerMutation.error)}
                    </Text>
                  ) : null}
                  <Pressable
                    disabled={answerMutation.isPending || (selected === null && !(answerText[key] ?? "").trim())}
                    onPress={() => {
                      let requestId = answerRequestIds[key];
                      if (requestId === undefined) {
                        requestId = `paseo-answer:${item.id}:${question.id}:${Date.now()}`;
                        setAnswerRequestIds((state) => {
                          return { ...state, [key]: requestId };
                        });
                      }
                      answerMutation.mutate({
                        itemId: item.id,
                        questionId: question.id,
                        choiceId: selected,
                        text: answerText[key] ?? "",
                        correctsAnswerId: currentAnswer?.id ?? null,
                        requestId,
                      });
                    }}
                    style={{
                      alignSelf: "flex-start",
                      padding: 8,
                      borderRadius: 6,
                      backgroundColor: theme.colors.accent,
                    }}
                  >
                    <Text style={{ color: theme.colors.accentForeground }}>
                      {currentAnswer ? "回答を訂正してmainへ送信" : "mainへ回答"}
                    </Text>
                  </Pressable>
                </View>
              );
            })}
            {decisionInboxItemCanArchive(item, now) ? (
              <View style={{ gap: 4 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  通常の判断待ち一覧からアーカイブへ移動します。元の判断記録は保持します。
                </Text>
              </View>
            ) : null}
          </View>
        );
      })}
      {hasNextPage ? (
        <Pressable
          accessibilityRole="button"
          onPress={onLoadMore}
          disabled={isFetchingNextPage}
          style={{
            alignItems: "center",
            borderColor: theme.colors.border,
            borderWidth: 1,
            borderRadius: 8,
            padding: 10,
          }}
        >
          <Text style={{ color: theme.colors.foreground }}>
            {isFetchingNextPage ? "読み込み中…" : "さらに読み込む"}
          </Text>
        </Pressable>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: showArchive }}
        onPress={() => {
          setShowArchive((current) => {
            return !current;
          });
        }}
        style={{
          alignItems: "center",
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          padding: 10,
        }}
      >
        <Text style={{ color: theme.colors.foreground }}>
          {showArchive ? "アーカイブを閉じる" : "アーカイブを表示"}
        </Text>
      </Pressable>
      {showArchive ? (
        <View style={{ gap: 8 }}>
          <View style={{ gap: 3 }}>
            <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>
              {archiveSnapshot === null ? "アーカイブ件数は未確認" : `アーカイブ ${archiveSnapshot.totalArchived} 件`}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {archiveSnapshot === null ? "0件とは判断できません。" : `確認時刻: ${archiveSnapshot.checkedAt}`}
            </Text>
          </View>
          {archiveQuery.isLoading && archiveSnapshot === null ? (
            <Text style={{ color: theme.colors.foregroundMuted }}>アーカイブを読み込み中…</Text>
          ) : null}
          {archiveQuery.isError ? (
            <Text style={{ color: theme.colors.statusWarning }}>
              Araya Bridge からアーカイブを取得できません。表示中の内容は最新状態とは限りません。
            </Text>
          ) : null}
          {archiveSnapshot?.totalArchived === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted }}>アーカイブはありません。</Text>
          ) : null}
          {archivePages
            .flatMap((page) => {
              return page.snapshot.items;
            })
            .map((entry) => {
              return (
                <View
                  key={`${entry.archivedAt}-${entry.item.id}`}
                  style={{
                    borderColor: theme.colors.border,
                    borderWidth: 1,
                    borderRadius: 8,
                    padding: 10,
                    gap: 5,
                    backgroundColor: theme.colors.surface1,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>
                    {entry.item.status === "answered" ? "回答済み · " : "アーカイブ済み · "}
                    {entry.item.title}
                  </Text>
                  {/* 判断本文はhostのMarkdown rendererで描画し、GitHub参照などのURLをリンクとして開けるようにする */}
                  <Markdown>{entry.item.question}</Markdown>
                  {entry.item.owner === null ? null : (
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 12,
                      }}
                    >
                      担当: {entry.item.owner}
                    </Text>
                  )}
                  {entry.item.context === "" ? null : <Markdown>{entry.item.context}</Markdown>}
                  {entry.item.choices.length === 0 ? null : (
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 12,
                      }}
                    >
                      選択肢:{" "}
                      {entry.item.choices
                        .map((choice) => {
                          return choice.label;
                        })
                        .join(" / ")}
                    </Text>
                  )}
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {entry.item.source} · {entry.item.sourceKey} · 作成 {entry.item.createdAt}
                    {entry.item.dueAt === null ? "" : ` · 期限 ${entry.item.dueAt}`} · アーカイブ {entry.archivedAt}
                  </Text>
                  <DecisionInboxItemDetails theme={theme} item={entry.item} />
                </View>
              );
            })}
          {archiveQuery.hasNextPage ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                return void archiveQuery.fetchNextPage();
              }}
              disabled={archiveQuery.isFetchingNextPage}
              style={{
                alignItems: "center",
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 8,
                padding: 10,
              }}
            >
              <Text style={{ color: theme.colors.foreground }}>
                {archiveQuery.isFetchingNextPage ? "読み込み中…" : "アーカイブをさらに読み込む"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <Modal
        title="判断待ちをアーカイブへ移動"
        open={itemToArchive !== null}
        onOpenChange={(open) => {
          if (!open && !archiveMutation.isPending) {
            setItemToArchive(null);
            archiveMutation.reset();
          }
        }}
      >
        <Modal.Content>
          {itemToArchive === null ? null : (
            <View style={{ gap: 12 }}>
              <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>{itemToArchive.title}</Text>
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 12,
                  lineHeight: 18,
                }}
              >
                通常の判断待ち一覧からアーカイブへ移動します。元の判断記録は保持されます。実行時に判断元の最新状態を再確認し、回答可能な質問が復旧している場合や確認できない場合は処理しません。
              </Text>
              {archiveMutation.isError ? (
                <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                  {archiveMutation.error instanceof Error &&
                  archiveMutation.error.message !== "decision_inbox_archive_failed"
                    ? archiveMutation.error.message
                    : "判断元の状態を確認できないため、アーカイブへ移動できませんでした。最新状態を読み直してください。"}
                </Text>
              ) : null}
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={decisionInboxItemArchiveActionLabel(itemToArchive, now)}
                  disabled={archiveMutation.isPending}
                  onPress={() => {
                    return archiveMutation.mutate({ itemId: itemToArchive.id });
                  }}
                  style={{
                    borderColor: theme.colors.accent,
                    borderWidth: 1,
                    borderRadius: 7,
                    opacity: archiveMutation.isPending ? 0.55 : 1,
                    paddingVertical: 9,
                    paddingHorizontal: 14,
                  }}
                >
                  <Text style={{ color: theme.colors.accent, fontWeight: "700" }}>
                    {archiveMutation.isPending ? "処理中…" : "アーカイブへ移動"}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={archiveMutation.isPending}
                  onPress={() => {
                    setItemToArchive(null);
                    archiveMutation.reset();
                  }}
                  style={{
                    borderColor: theme.colors.border,
                    borderWidth: 1,
                    borderRadius: 7,
                    paddingVertical: 9,
                    paddingHorizontal: 14,
                  }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted }}>キャンセル</Text>
                </Pressable>
              </View>
            </View>
          )}
        </Modal.Content>
      </Modal>
    </ScrollView>
  );
}

function MainMessageComposer({
  theme,
  disabled,
  onSend,
}: {
  theme: PluginScreenProps["theme"];
  disabled: boolean;
  onSend(content: string, requestId: string): Promise<void>;
}) {
  const { control, handleSubmit, reset } = useForm<{ content: string }>({
    defaultValues: { content: "" },
  });
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [inputKey, setInputKey] = useState(0);
  const pendingRequest = useRef<{ content: string; requestId: string } | null>(null);
  // iOS/Android はソフトウェアキーボードに Shift 修飾が無く、Enter を改行に残せないため、
  // Enter 送信は物理キーボード前提の web だけで有効にする。
  // モバイルは Discord 同様、Return が常に改行で、送信は専用ボタンのみとする。
  const supportsEnterToSubmit = Platform.OS === "web";
  async function submitContent({ content }: { content: string }) {
    if (content.trim() === "") return;
    setError(null);
    if (pendingRequest.current?.content !== content) {
      pendingRequest.current = {
        content,
        requestId: `paseo-home-${Date.now()}-${++mainChatRequestCounter}`,
      };
    }
    try {
      await onSend(content, pendingRequest.current.requestId);
      pendingRequest.current = null;
      reset({ content: "" });
      setInputKey((value) => {
        return value + 1;
      });
      setSent(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "メッセージを送信できませんでした");
    }
  }
  return (
    <View style={{ gap: 8 }}>
      {error !== null ? <Text style={{ color: theme.colors.statusDanger }}>{error}</Text> : null}
      <Activity mode={sent ? "visible" : "hidden"}>
        <Text style={{ color: theme.colors.statusSuccess, fontSize: 12 }}>Main に送信しました。</Text>
      </Activity>
      {/* 送信ボタンを入力欄と同じ行に置いて、キーボード表示時の縦消費を抑える（Discord 同形）。 */}
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8 }}>
        <Controller
          control={control}
          name="content"
          render={({ field }) => {
            return (
              // RN 0.89 で Enter 送信用 prop が削除されたため、web では onKeyPress で Enter を横取りする。
              // RN Web は onKeyPress を Enter 送信の判定前に呼ぶので、ここで preventDefault
              // すれば改行も Enter 送信の判定も止まる。Shift+Enter と IME 変換の確定
              // （isComposing / keyCode 229）は除外し、改行のまま残す。
              // 型には shiftKey / isComposing / preventDefault が無いので、構造が互換な型へ広げて読む。
              <PaseoTextInput
                key={inputKey}
                accessibilityLabel="Araya Main へのメッセージ"
                defaultValue={field.value}
                onChangeText={(content) => {
                  field.onChange(content);
                  setSent(false);
                }}
                multiline
                onKeyPress={
                  supportsEnterToSubmit && !disabled
                    ? (event) => {
                        const nativeEvent: {
                          key: string;
                          shiftKey?: boolean;
                          isComposing?: boolean;
                          keyCode?: number;
                        } = event.nativeEvent;
                        if (
                          nativeEvent.key !== "Enter" ||
                          nativeEvent.shiftKey ||
                          nativeEvent.isComposing ||
                          nativeEvent.keyCode === 229
                        ) {
                          return;
                        }
                        if ("preventDefault" in event && typeof event.preventDefault === "function") {
                          event.preventDefault();
                        }
                        void handleSubmit(submitContent)();
                      }
                    : undefined
                }
                editable={!disabled}
                placeholder="Araya Main にメッセージを送信…"
                style={{
                  flex: 1,
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                  borderWidth: 1,
                  borderRadius: 8,
                  minHeight: 72,
                  padding: 10,
                  textAlignVertical: "top",
                }}
              />
            );
          }}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="送信"
          disabled={disabled}
          onPress={() => {
            return void handleSubmit(submitContent)();
          }}
          style={{
            backgroundColor: disabled ? theme.colors.surface2 : theme.colors.accent,
            borderRadius: 17,
            opacity: disabled ? 0.6 : 1,
            padding: 8,
          }}
        >
          <Icon name="Send" size={18} color={disabled ? theme.colors.foregroundMuted : theme.colors.accentForeground} />
        </Pressable>
      </View>
    </View>
  );
}

function MainConversationView({
  theme,
  entries,
  loadEntryText,
  identity,
  live,
  warnings,
  isLoading,
  isError,
  hasMore,
  isFetchingOlder,
  onLoadOlder,
  onSend,
  onStop,
  isSending,
  isStopping,
}: {
  theme: PluginScreenProps["theme"];
  entries: Array<
    TailEntry & {
      fullText: string | null;
      isFullTextLoading: boolean;
      hasFullTextError: boolean;
    }
  >;
  loadEntryText(entry: TailEntry): Promise<string | null>;
  identity: { conversationId: number; instanceId: string } | null;
  /** watch subscription が live のとき真。でなければ polling fallback。 */
  live: boolean;
  warnings: string[];
  isLoading: boolean;
  isError: boolean;
  hasMore: boolean;
  isFetchingOlder: boolean;
  onLoadOlder(): void;
  onSend(content: string, requestId: string): Promise<void>;
  onStop(): Promise<void>;
  isSending: boolean;
  isStopping: boolean;
}) {
  const scrollViewRef = useRef<ScrollViewInstance | null>(null);
  const didScrollToLatest = useRef(false);
  const isAtLatest = useRef(false);
  const [stopConfirmationOpen, setStopConfirmationOpen] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);

  async function confirmStop() {
    setStopError(null);
    try {
      await onStop();
      setStopConfirmationOpen(false);
    } catch (error) {
      setStopError(error instanceof Error ? error.message : "Araya Main を停止できませんでした");
    }
  }

  const [keyboardInset, setKeyboardInset] = useState(0);

  // iOS のキーボードはウィンドウをリサイズしないため、入力欄をキーボード高さ分
  // 持ち上げて画面下端（キーボードの上端）に追従させる。Android は adjustResize で
  // ウィンドウが縮み、Web はブラウザが入力欄を表示するため、ここでは操作しない。
  useEffect(() => {
    if (Platform.OS !== "ios") {
      return;
    }
    function animateWithKeyboard(event: { duration: number; easing: keyof typeof LayoutAnimation.Types }) {
      LayoutAnimation.configureNext({
        duration: event.duration > 10 ? event.duration : 250,
        update: { duration: 100, type: LayoutAnimation.Types[event.easing] },
      });
    }
    const show = Keyboard.addListener("keyboardWillShow", (event) => {
      animateWithKeyboard(event);
      setKeyboardInset(event.endCoordinates.height);
    });
    const hide = Keyboard.addListener("keyboardWillHide", (event) => {
      animateWithKeyboard(event);
      setKeyboardInset(0);
    });
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  function scrollToLatest() {
    if (entries.length === 0 || isFetchingOlder) {
      return;
    }
    if (didScrollToLatest.current && !isAtLatest.current) {
      return;
    }
    const scrollView = scrollViewRef.current;
    if (scrollView === null) {
      return;
    }
    scrollView.scrollToEnd({ animated: false });
    didScrollToLatest.current = true;
    isAtLatest.current = true;
  }

  return (
    <View style={{ flex: 1, minHeight: 0, gap: 10, paddingBottom: keyboardInset }}>
      <View style={{ gap: 3 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700", flexShrink: 1 }}>
            Araya Main · 既存の会話
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="進行中のAraya Mainを停止"
            accessibilityHint="Discordと共有されている会話の実行中・実行待ち処理を停止します"
            disabled={identity === null || isStopping}
            onPress={() => {
              setStopError(null);
              setStopConfirmationOpen(true);
            }}
            style={{
              borderColor: theme.colors.statusDanger,
              borderWidth: 1,
              borderRadius: 8,
              paddingVertical: 7,
              paddingHorizontal: 12,
              opacity: identity === null || isStopping ? 0.55 : 1,
            }}
          >
            <Text style={{ color: theme.colors.statusDanger }}>{isStopping ? "停止中…" : "停止"}</Text>
          </Pressable>
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {identity === null ? "接続先を確認中…" : `conversation ${identity.conversationId}`}
          {live ? " · 履歴はリアルタイムに更新" : " · 履歴は3秒ごとに更新"}
        </Text>
      </View>
      {stopConfirmationOpen ? (
        <View
          style={{
            gap: 8,
            padding: 10,
            borderColor: theme.colors.statusWarning,
            borderWidth: 1,
            borderRadius: 8,
          }}
        >
          <Text style={{ color: theme.colors.foreground }}>
            Discordと共有中のAraya Mainで、実行中の処理と実行待ちの依頼を停止します。
          </Text>
          {stopError !== null ? <Text style={{ color: theme.colors.statusDanger }}>{stopError}</Text> : null}
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              disabled={isStopping}
              onPress={() => {
                setStopConfirmationOpen(false);
              }}
              style={{ paddingVertical: 8, paddingHorizontal: 12 }}
            >
              <Text style={{ color: theme.colors.foregroundMuted }}>キャンセル</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={isStopping}
              onPress={() => {
                void confirmStop();
              }}
              style={{
                backgroundColor: theme.colors.statusDanger,
                borderRadius: 8,
                paddingVertical: 8,
                paddingHorizontal: 12,
                opacity: isStopping ? 0.55 : 1,
              }}
            >
              <Text style={{ color: theme.colors.accentForeground }}>{isStopping ? "停止中…" : "停止する"}</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
      {isError ? (
        <Text style={{ color: theme.colors.statusWarning }}>
          Main conversation に接続できません。Araya Bridge と agent DB を確認してください。
        </Text>
      ) : null}
      {warnings.map((warning, index) => {
        return (
          <Text key={`${index}-${warning}`} style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
            {warning}
          </Text>
        );
      })}
      <ScrollView
        ref={scrollViewRef}
        style={{ flex: 1 }}
        contentContainerStyle={{ gap: 10, paddingBottom: 8 }}
        onScroll={({ nativeEvent }) => {
          const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
          isAtLatest.current = contentOffset.y + layoutMeasurement.height >= contentSize.height - 24;
        }}
        scrollEventThrottle={100}
        onContentSizeChange={scrollToLatest}
      >
        {hasMore ? (
          <Pressable accessibilityRole="button" onPress={onLoadOlder} disabled={isFetchingOlder}>
            <Text style={{ color: theme.colors.accent, textAlign: "center" }}>
              {isFetchingOlder ? "履歴を読み込み中…" : "さらに過去の履歴を読み込む"}
            </Text>
          </Pressable>
        ) : null}
        {isLoading && entries.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted }}>会話履歴を読み込み中…</Text>
        ) : null}
        {entries.map((entry) => {
          const quietLabel = quietEntryLabel(entry);
          if (quietLabel !== null) {
            return (
              <QuietEntryRow
                key={`${entry.conversationId}-${entry.entryId}`}
                theme={theme}
                label={quietLabel}
                entry={entry}
                loadFullText={
                  isToolExecutionEntry(entry)
                    ? () => {
                        return loadEntryText(entry);
                      }
                    : undefined
                }
              />
            );
          }
          return (
            <View
              key={`${entry.conversationId}-${entry.entryId}`}
              style={{
                alignSelf: entry.kind === "user" ? "flex-end" : "stretch",
                maxWidth: entry.kind === "user" ? "88%" : "100%",
                backgroundColor: entry.kind === "user" ? theme.colors.surface2 : theme.colors.surface1,
                borderRadius: 8,
                padding: 9,
                gap: 4,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {entry.kind} · {formatClock(entry.timestamp)}
                {entry.toolName === null ? "" : ` · ${entry.toolName}`}
              </Text>
              {entry.fullText !== null ? (
                <Markdown>{entry.fullText}</Markdown>
              ) : entry.isFullTextLoading ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>全文を読み込み中…</Text>
              ) : (
                <View style={{ gap: 4 }}>
                  {entry.hasFullTextError ? (
                    <Text
                      style={{
                        color: theme.colors.statusWarning,
                        fontSize: 11,
                      }}
                    >
                      全文を取得できませんでした。要約を表示します。
                    </Text>
                  ) : null}
                  <Markdown>{entry.summary}</Markdown>
                </View>
              )}
            </View>
          );
        })}
        {!isLoading && entries.length === 0 && !isError ? (
          <Text style={{ color: theme.colors.foregroundMuted }}>まだ会話履歴がありません。</Text>
        ) : null}
      </ScrollView>
      {identity !== null ? (
        <MainMessageComposer
          key={`${identity.conversationId}:${identity.instanceId}`}
          theme={theme}
          disabled={isSending}
          onSend={onSend}
        />
      ) : null}
    </View>
  );
}

export function ArayaHomeScreen({ theme }: PluginScreenProps) {
  const queryClient = useQueryClient();
  const listSessions = useRpc(listSessionsRpc);
  const fetchMainHistory = useRpc(mainConversationHistoryRpc);
  const stopMainConversation = useRpc(mainConversationStopRpc);
  const stopChildConversation = useRpc(sessionStopRpc);
  const steerSession = useRpc(sessionSteerRpc);
  const submitMainConversation = useRpc(mainConversationSubmitRpc);
  const tailSession = useRpc(tailSessionRpc);
  const getTailEntryText = useRpc(tailEntryTextRpc);
  const fetchLoop = useRpc(loopOverviewRpc);
  const fetchDecisionInbox = useRpc(decisionInboxRpc);
  const fetchWorkGroupDecisions = useRpc(decisionWorkGroupListRpc);
  const [activeView, setActiveView] = useState<ViewId>("main");
  const [selectedConversationId, setSelectedConversationId] = useState<number | null>(null);
  const [mainWatchLive, setMainWatchLive] = useState(false);
  const toast = useToast();

  const now = Date.now();
  const sessionsQuery = useQuery({
    queryKey: ["session-monitor", "sessions"],
    queryFn: () => {
      return listSessions({});
    },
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
  const loopQuery = useQuery({
    queryKey: ["session-monitor", "loop"],
    queryFn: () => {
      return fetchLoop({});
    },
    refetchInterval: LOOP_POLL_MS,
    refetchIntervalInBackground: false,
  });
  const mainHistoryQuery = useInfiniteQuery({
    queryKey: ["session-monitor", "main-conversation-history"],
    queryFn: ({ pageParam }) => {
      return fetchMainHistory(pageParam);
    },
    initialPageParam: asMainHistoryPageParam({}),
    getNextPageParam: (lastPage) => {
      const firstEntry = lastPage.entries[0];
      return lastPage.hasMore && firstEntry !== undefined
        ? {
            conversationId: lastPage.conversationId,
            instanceId: lastPage.instanceId,
            beforeEntryId: firstEntry.entryId,
          }
        : undefined;
    },
    // watch live 中 は 30 秒の fallback polling、非 live (切断・初回読み込み) は 3 秒 polling。
    refetchInterval: mainWatchLive ? MAIN_WATCH_FALLBACK_POLL_MS : MAIN_HISTORY_POLL_MS,
    refetchIntervalInBackground: false,
  });
  const mainSubmitMutation = useMutation({
    mutationFn: (input: Parameters<typeof submitMainConversation>[0]) => {
      return submitMainConversation(input);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["session-monitor", "main-conversation-history"],
      });
    },
  });
  const mainStopMutation = useMutation({
    mutationFn: stopMainConversation,
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["session-monitor", "main-conversation-history"],
      });
      toast.show("Araya Main の停止を要求しました。", { variant: "success" });
    },
  });
  const decisionInboxQuery = useInfiniteQuery({
    queryKey: ["session-monitor", "decision-inbox"],
    queryFn: ({ pageParam }) => {
      return fetchDecisionInbox({ cursor: pageParam, limit: 20 });
    },
    initialPageParam: initialDecisionInboxCursor(),
    getNextPageParam: (lastPage) => {
      return lastPage.snapshot.nextCursor ?? undefined;
    },
    refetchInterval: (query) => {
      return decisionInboxAwaitsAnswerDelivery(
        (query.state.data?.pages ?? []).map((page) => {
          return page.snapshot;
        }),
      )
        ? DECISION_ANSWER_DELIVERY_POLL_MS
        : LOOP_POLL_MS;
    },
    refetchIntervalInBackground: false,
  });
  const workGroupDecisionQuery = useQuery({
    queryKey: ["session-monitor", "decision-work-groups"],
    queryFn: () => {
      return fetchWorkGroupDecisions({});
    },
    refetchInterval: LOOP_POLL_MS,
    refetchIntervalInBackground: false,
  });

  const decisionInboxPages = decisionInboxQuery.data?.pages ?? [];
  const decisionInboxSnapshot = decisionInboxPages[0]?.snapshot ?? null;
  const workGroupDecisionSnapshot = workGroupDecisionQuery.data ?? null;
  const workGroupDecisionItems = workGroupDecisionSnapshot?.items ?? [];
  const workGroupDecisionAvailable = workGroupDecisionSnapshot?.available === true;
  const mainHistoryPages = mainHistoryQuery.data?.pages ?? [];
  const mainConversationEntries = [...mainHistoryPages].reverse().flatMap((page) => {
    return page.entries;
  });
  const mainConversationIdentity = mainHistoryPages[0] ?? null;
  const listedSessionStopMutation = useMutation({
    mutationFn: async (session: SessionSummary) => {
      if (session.role === "main") {
        if (mainConversationIdentity === null || mainConversationIdentity.conversationId !== session.conversationId) {
          throw new Error("Araya Main の接続先が切り替わりました。停止を中止しました。");
        }
        await stopMainConversation({
          conversationId: mainConversationIdentity.conversationId,
          instanceId: mainConversationIdentity.instanceId,
        });
        return;
      }
      if (session.parentConversationId === null) {
        throw new Error("停止対象のchild sessionに親conversationがありません。");
      }
      await stopChildConversation({
        conversationId: session.conversationId,
        parentConversationId: session.parentConversationId,
      });
    },
    onSuccess: async (_result, session) => {
      await queryClient.invalidateQueries({ queryKey: ["session-monitor", "sessions"] });
      if (session.role === "main") {
        await queryClient.invalidateQueries({
          queryKey: ["session-monitor", "main-conversation-history"],
        });
      } else {
        await queryClient.invalidateQueries({
          queryKey: ["session-monitor", "tail", session.conversationId],
        });
      }
      toast.show(`${session.role === "main" ? "Araya Main" : sessionTitle(session)} の停止を要求しました。`, {
        variant: "success",
      });
    },
  });
  const sessionSteerMutation = useMutation({
    mutationFn: ({ session, content }: { session: SessionSummary; content: string }) => {
      if (session.parentConversationId === null) {
        throw new Error("指示を送る作業 session に親conversationがありません。");
      }
      return steerSession({
        conversationId: session.conversationId,
        parentConversationId: session.parentConversationId,
        content,
      });
    },
    onSuccess: (_result, { session }) => {
      void queryClient.invalidateQueries({
        queryKey: ["session-monitor", "tail", session.conversationId],
      });
    },
  });
  // 新着のリアルタイム push: watch subscription (server は Bridge conversation.watch を購読)。
  // input は履歴取得時点の identity と最大 entryId を freeze する。new entry ごとに
  // 再購読しないためで、server 側は sinceEntryId から差分だけを読んで push する。
  const mainWatchInputRef = useRef<MainConversationWatchInput>({});
  if (mainConversationIdentity !== null) {
    const currentInput = mainWatchInputRef.current;
    if (
      currentInput.conversationId !== mainConversationIdentity.conversationId ||
      currentInput.instanceId !== mainConversationIdentity.instanceId
    ) {
      const maxEntryId = mainConversationEntries.reduce((max, entry) => {
        return Math.max(max, entry.entryId);
      }, 0);
      mainWatchInputRef.current = {
        conversationId: mainConversationIdentity.conversationId,
        instanceId: mainConversationIdentity.instanceId,
        sinceEntryId: maxEntryId > 0 ? maxEntryId : undefined,
      };
    }
  }
  const mainConversationWatch = useSubscription(mainConversationWatchRpc, mainWatchInputRef.current, (event) => {
    if (
      event.conversationId !== mainConversationIdentity?.conversationId ||
      event.instanceId !== mainConversationIdentity?.instanceId
    ) {
      return;
    }
    queryClient.setQueryData<MainHistoryInfiniteData>(["session-monitor", "main-conversation-history"], (old) => {
      if (old === undefined) return old;
      const { pages, appended } = appendMainConversationEntries(old.pages, event.entries);
      return appended ? { ...old, pages } : old;
    });
  });
  useEffect(() => {
    setMainWatchLive(mainConversationWatch.status === "live");
  }, [mainConversationWatch.status]);
  const mainConversationTextQueries = useQueries({
    queries: mainConversationEntries.map((entry) => {
      return {
        queryKey: [
          "session-monitor",
          "main-conversation-entry-text",
          mainConversationIdentity?.instanceId,
          entry.conversationId,
          entry.entryId,
        ],
        queryFn: async () => {
          const result = await getTailEntryText({
            conversationId: entry.conversationId,
            entryId: entry.entryId,
          });
          if (result.text === null) {
            throw new Error(result.warnings.join(" ") || "全文を取得できませんでした");
          }
          return result.text;
        },
        // 畳んで表示する entry の全文は先出ししない。tool-call と tool-result は展開時に取得する。
        enabled: activeView === "main" && mainConversationIdentity !== null && !isQuietEntry(entry),
        staleTime: Infinity,
        retry: false,
      };
    }),
  });
  async function loadEntryText(entry: TailEntry) {
    const result = await getTailEntryText({
      conversationId: entry.conversationId,
      entryId: entry.entryId,
    });
    if (result.text === null) {
      throw new Error(result.warnings.join(" ") || "全文を取得できませんでした");
    }
    return result.text;
  }

  async function sendMainMessage(content: string, requestId: string) {
    if (mainConversationIdentity === null) throw new Error("Araya Main の接続先を確認できません");
    await mainSubmitMutation.mutateAsync({
      conversationId: mainConversationIdentity.conversationId,
      instanceId: mainConversationIdentity.instanceId,
      requestId,
      content,
    });
  }

  async function stopMain() {
    if (mainConversationIdentity === null) {
      throw new Error("Araya Main の接続先を確認できません");
    }
    await mainStopMutation.mutateAsync({
      conversationId: mainConversationIdentity.conversationId,
      instanceId: mainConversationIdentity.instanceId,
    });
  }

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: theme.colors.surface0,
        padding: 12,
        gap: 12,
      }}
    >
      <View style={{ gap: 3 }}>
        <Text
          style={{
            color: theme.colors.foreground,
            fontSize: 18,
            fontWeight: "700",
          }}
        >
          Araya
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Main・セッション・Loop・判断待ち</Text>
      </View>
      <ViewTabs
        theme={theme}
        activeView={activeView}
        onSelect={setActiveView}
        decisionCount={
          decisionInboxSnapshot === null
            ? workGroupDecisionAvailable
              ? workGroupDecisionItems.length
              : null
            : decisionInboxSnapshot.totalUnresolved + (workGroupDecisionAvailable ? workGroupDecisionItems.length : 0)
        }
        decisionComplete={
          decisionInboxSnapshot?.complete === true &&
          workGroupDecisionAvailable &&
          !decisionInboxQuery.isError &&
          !workGroupDecisionQuery.isError
        }
        decisionUnavailable={
          decisionInboxQuery.isError || workGroupDecisionQuery.isError || workGroupDecisionSnapshot?.available === false
        }
      />

      {activeView === "main" ? (
        <MainConversationView
          theme={theme}
          entries={mainConversationEntries.map((entry, index) => {
            const query = mainConversationTextQueries[index];
            return {
              ...entry,
              fullText: query?.data ?? null,
              isFullTextLoading: query?.isPending ?? false,
              hasFullTextError: query?.isError ?? false,
            };
          })}
          loadEntryText={loadEntryText}
          identity={mainConversationIdentity}
          live={mainWatchLive}
          warnings={mainHistoryPages.flatMap((page) => {
            return page.warnings;
          })}
          isLoading={mainHistoryQuery.isLoading}
          isError={mainHistoryQuery.isError}
          hasMore={mainHistoryQuery.hasNextPage}
          isFetchingOlder={mainHistoryQuery.isFetchingNextPage}
          onLoadOlder={() => {
            return void mainHistoryQuery.fetchNextPage();
          }}
          onSend={sendMainMessage}
          onStop={stopMain}
          isSending={mainSubmitMutation.isPending}
          isStopping={mainStopMutation.isPending}
        />
      ) : null}
      {activeView === "sessions" ? (
        <SessionsView
          theme={theme}
          sessions={sessionsQuery.data?.sessions ?? []}
          totalSessions={sessionsQuery.data?.total ?? sessionsQuery.data?.sessions.length ?? 0}
          warnings={sessionsQuery.data?.warnings ?? []}
          isLoading={sessionsQuery.isLoading}
          isError={sessionsQuery.isError}
          selectedConversationId={selectedConversationId}
          mainConversationId={mainConversationIdentity?.conversationId ?? null}
          isStopping={listedSessionStopMutation.isPending}
          stoppingConversationId={listedSessionStopMutation.variables?.conversationId ?? null}
          onConfirmStop={async (session) => {
            await listedSessionStopMutation.mutateAsync(session);
          }}
          onSendInstruction={async (session, content) => {
            return (await sessionSteerMutation.mutateAsync({ session, content })).status;
          }}
          onSelectConversation={setSelectedConversationId}
          onClearSelection={() => {
            return setSelectedConversationId(null);
          }}
          now={now}
          tailEntries={tailQuery.data?.entries ?? []}
          tailWarnings={tailQuery.data?.warnings ?? []}
          tailIsLoading={tailQuery.isLoading}
          tailIsError={tailQuery.isError}
          loadEntryText={loadEntryText}
        />
      ) : null}
      {activeView === "loop" ? (
        <LoopView
          theme={theme}
          overview={loopQuery.data?.overview ?? null}
          workConversations={workConversationsByRequest(sessionsQuery.data?.sessions ?? [])}
          onOpenSession={(conversationId) => {
            setSelectedConversationId(conversationId);
            setActiveView("sessions");
          }}
          isLoading={loopQuery.isLoading}
          isError={loopQuery.isError}
          now={now}
        />
      ) : null}
      {activeView === "decisions" ? (
        <DecisionInboxView
          theme={theme}
          snapshot={decisionInboxSnapshot}
          items={decisionInboxPages.flatMap((page) => {
            return page.snapshot.items;
          })}
          workGroupSnapshot={workGroupDecisionSnapshot}
          now={now}
          isLoading={decisionInboxQuery.isLoading}
          isError={decisionInboxQuery.isError}
          workGroupIsLoading={workGroupDecisionQuery.isLoading}
          workGroupIsError={workGroupDecisionQuery.isError}
          hasNextPage={decisionInboxQuery.hasNextPage}
          isFetchingNextPage={decisionInboxQuery.isFetchingNextPage}
          onLoadMore={() => {
            return void decisionInboxQuery.fetchNextPage();
          }}
        />
      ) : null}
    </View>
  );
}
