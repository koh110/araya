import { useRpc } from "@getpaseo/plugin/client";
import type { PluginClientContext, PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, Modal, SidebarRow, TextInput as PaseoTextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Controller, useForm } from "react-hook-form";
import { useRef, useState } from "react";
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { LEGACY_REPORT_STATUS_NOTICE, LEGACY_REPORT_STATUS_TITLE } from "./legacy-report-copy";
import {
  answerAgentDecisionRpc,
  answerDecisionRpc,
  answerLegacyReportRpc,
  answerNewAgentReportRpc,
  answerWorkGroupDecisionRpc,
  dismissInboxItemRpc,
  listInboxRpc,
  respondPermissionRpc,
  type InboxItem,
  type AnswerWorkGroupDecisionInput,
} from "../shared/inbox";

function CardMarkdown({ children }: { children: string }) {
  return <Markdown>{children}</Markdown>;
}

type ReplyLabels = {
  trigger: string;
  placeholder: string;
  modalTitle: string;
  inputLabel: string;
  submit: string;
};
const REPLY_LABELS: ReplyLabels = {
  trigger: "回答を入力",
  placeholder: "回答を入力して、同じエージェントへ送信",
  modalTitle: "回答を入力",
  inputLabel: "回答内容",
  submit: "回答を送信",
};
const INSTRUCTION_LABELS: ReplyLabels = {
  trigger: "指示を入力",
  placeholder: "指示を入力して、フォローアップエージェントへ送信",
  modalTitle: "指示を入力",
  inputLabel: "指示内容",
  submit: "指示を送信",
};

function ReplyForm({
  onSend,
  busy,
  theme,
  labels = REPLY_LABELS,
}: {
  onSend: (answer: string) => void;
  busy: boolean;
  theme: PluginScreenProps["theme"];
  labels?: ReplyLabels;
}) {
  const { control, handleSubmit } = useForm<{ answer: string }>({ defaultValues: { answer: "" } });
  const [editorOpen, setEditorOpen] = useState(false);
  function submit(data: { answer: string }) {
    onSend(data.answer);
    setEditorOpen(false);
  }
  return (
    <View style={{ gap: 8, marginTop: 12 }}>
      <Controller
        control={control}
        name="answer"
        rules={{ required: true, maxLength: 4000 }}
        render={({ field }) => {
          return (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={labels.trigger}
                disabled={busy}
                onPress={() => {
                  return setEditorOpen(true);
                }}
                style={{
                  minHeight: 48,
                  justifyContent: "center",
                  borderColor: theme.colors.border,
                  borderWidth: 1,
                  borderRadius: 8,
                  padding: 12,
                  backgroundColor: theme.colors.surface1,
                }}
              >
                <Text
                  numberOfLines={3}
                  style={{
                    color: field.value ? theme.colors.foreground : theme.colors.foregroundMuted,
                  }}
                >
                  {field.value || labels.placeholder}
                </Text>
              </Pressable>
              <Modal title={labels.modalTitle} open={editorOpen} onOpenChange={setEditorOpen}>
                <Modal.Content>
                  {/* controlled value はキー入力するたびに DOM へ書き戻し、日本語 IME の変換を途中で確定させるため、uncontrolled のまま onChangeText だけへ同期する */}
                  <PaseoTextInput
                    accessibilityLabel={labels.inputLabel}
                    placeholder={labels.placeholder}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    multiline
                    numberOfLines={6}
                    defaultValue={field.value}
                    onChangeText={field.onChange}
                    style={{
                      color: theme.colors.foreground,
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                      borderWidth: 1,
                      borderRadius: 8,
                      padding: 12,
                      minHeight: 132,
                      textAlignVertical: "top",
                    }}
                  />
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => {
                      void handleSubmit(submit)();
                    }}
                    style={{
                      alignSelf: "flex-start",
                      backgroundColor: theme.colors.accent,
                      opacity: busy ? 0.55 : 1,
                      paddingVertical: 9,
                      paddingHorizontal: 14,
                      borderRadius: 7,
                    }}
                  >
                    <Text style={{ color: theme.colors.accentForeground, fontWeight: "700" }}>
                      {busy ? "送信中…" : labels.submit}
                    </Text>
                  </Pressable>
                </Modal.Content>
              </Modal>
            </>
          );
        }}
      />
    </View>
  );
}

type QuestionOption = { label: string; description?: string };
type PermissionQuestion = {
  header: string;
  question: string;
  options: QuestionOption[];
  multiSelect: boolean;
  allowOther: boolean;
  allowEmpty: boolean;
  placeholder: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePermissionQuestions(input: Record<string, unknown> | undefined): PermissionQuestion[] {
  const rawQuestions = input?.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return [];
  const questions: PermissionQuestion[] = [];
  for (const raw of rawQuestions) {
    if (!isRecord(raw)) return [];
    const record = raw;
    if (typeof record.header !== "string" || typeof record.question !== "string" || !Array.isArray(record.options))
      return [];
    const options: QuestionOption[] = [];
    for (const rawOption of record.options) {
      if (!isRecord(rawOption)) return [];
      const option = rawOption;
      if (typeof option.label !== "string") return [];
      options.push({
        label: option.label,
        ...(typeof option.description === "string" ? { description: option.description } : {}),
      });
    }
    const question = {
      header: record.header,
      question: record.question,
      options,
      multiSelect: record.multiSelect === true,
      allowOther: record.allowOther === true,
      allowEmpty: record.allowEmpty === true,
      placeholder: typeof record.placeholder === "string" ? record.placeholder : "回答を入力",
    };
    if (!question.allowEmpty && question.options.length === 0 && !question.allowOther) return [];
    questions.push(question);
  }
  return questions;
}

function splitQuestionAnswer(answer: string, options: QuestionOption[]): { selected: string[]; custom: string } {
  let remaining = answer;
  const selected: string[] = [];
  while (remaining.length > 0) {
    const label = options
      .map((option) => {
        return option.label;
      })
      .filter((candidate) => {
        return !selected.includes(candidate);
      })
      .sort((left, right) => {
        return right.length - left.length;
      })
      .find((candidate) => {
        return remaining === candidate || remaining.startsWith(`${candidate}, `);
      });
    if (!label) break;
    selected.push(label);
    remaining = remaining === label ? "" : remaining.slice(label.length + 2);
  }
  return { selected, custom: remaining };
}

function PermissionQuestionForm({
  questions,
  theme,
  busy,
  onSubmit,
}: {
  questions: PermissionQuestion[];
  theme: PluginScreenProps["theme"];
  busy: boolean;
  onSubmit: (updatedInput: Record<string, unknown>) => void;
}) {
  const { control, handleSubmit } = useForm<{ answers: string[] }>({
    defaultValues: {
      answers: questions.map(() => {
        return "";
      }),
    },
  });
  const [permissionEditor, setPermissionEditor] = useState<{
    title: string;
    value: string;
    onChange: (value: string) => void;
    placeholder: string;
  } | null>(null);
  function submit(data: { answers: string[] }) {
    const answers = Object.fromEntries(
      questions.map((question, index) => {
        return [question.header, data.answers[index] ?? ""];
      }),
    );
    onSubmit({ answers });
  }
  return (
    <View style={{ gap: 12, marginTop: 4 }}>
      {questions.map((question, index) => {
        return (
          <View key={`${question.header}:${index}`} style={{ gap: 7 }}>
            <CardMarkdown>{question.question}</CardMarkdown>
            <Controller
              control={control}
              name={`answers.${index}`}
              rules={{
                validate: (value) => {
                  return question.allowEmpty || value.trim().length > 0;
                },
              }}
              render={({ field, fieldState }) => {
                return (
                  <View style={{ gap: 7 }}>
                    {question.options.map((option) => {
                      const parsedAnswer = splitQuestionAnswer(field.value, question.options);
                      const selected = question.multiSelect
                        ? parsedAnswer.selected.includes(option.label)
                        : field.value === option.label;
                      return (
                        <Pressable
                          key={option.label}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          disabled={busy}
                          onPress={() => {
                            if (!question.multiSelect) field.onChange(option.label);
                            else {
                              const parsed = splitQuestionAnswer(field.value, question.options);
                              const next = selected
                                ? parsed.selected.filter((value) => {
                                    return value !== option.label;
                                  })
                                : [...parsed.selected, option.label];
                              field.onChange([...next, parsed.custom].filter(Boolean).join(", "));
                            }
                          }}
                          style={{
                            borderColor: selected ? theme.colors.accent : theme.colors.border,
                            borderWidth: 1,
                            borderRadius: 7,
                            padding: 9,
                            backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                          }}
                        >
                          <CardMarkdown>{`${selected ? "✓ " : "○ "}${option.label}`}</CardMarkdown>
                          {option.description ? <CardMarkdown>{option.description}</CardMarkdown> : null}
                        </Pressable>
                      );
                    })}
                    {question.allowOther ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`${question.header} の自由入力`}
                        disabled={busy}
                        onPress={() => {
                          return setPermissionEditor({
                            title: question.header,
                            value: field.value,
                            onChange: field.onChange,
                            placeholder: question.placeholder,
                          });
                        }}
                        style={{
                          minHeight: 44,
                          justifyContent: "center",
                          borderColor: theme.colors.border,
                          borderWidth: 1,
                          borderRadius: 8,
                          padding: 10,
                          backgroundColor: theme.colors.surface1,
                        }}
                      >
                        <Text
                          style={{
                            color: field.value ? theme.colors.foreground : theme.colors.foregroundMuted,
                          }}
                        >
                          {field.value || question.placeholder}
                        </Text>
                      </Pressable>
                    ) : null}
                    {fieldState.error ? (
                      <Text style={{ color: theme.colors.statusDanger }}>回答を入力してください。</Text>
                    ) : null}
                  </View>
                );
              }}
            />
          </View>
        );
      })}
      <Pressable
        accessibilityRole="button"
        disabled={busy}
        onPress={() => {
          void handleSubmit(submit)();
        }}
        style={{
          alignSelf: "flex-start",
          backgroundColor: theme.colors.accent,
          opacity: busy ? 0.55 : 1,
          paddingVertical: 9,
          paddingHorizontal: 14,
          borderRadius: 7,
        }}
      >
        <Text style={{ color: theme.colors.accentForeground, fontWeight: "700" }}>
          {busy ? "送信中…" : "回答を送信"}
        </Text>
      </Pressable>
      <Modal
        title={permissionEditor?.title ?? "回答を入力"}
        open={permissionEditor !== null}
        onOpenChange={(open) => {
          if (!open) setPermissionEditor(null);
        }}
      >
        <Modal.Content>
          {permissionEditor ? (
            <PaseoTextInput
              accessibilityLabel={`${permissionEditor.title} の自由入力`}
              placeholder={permissionEditor.placeholder}
              placeholderTextColor={theme.colors.foregroundMuted}
              multiline
              defaultValue={permissionEditor.value}
              onChangeText={(value) => {
                permissionEditor.onChange(value);
                setPermissionEditor({ ...permissionEditor, value });
              }}
              style={{
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 8,
                padding: 12,
                minHeight: 112,
                textAlignVertical: "top",
              }}
            />
          ) : null}
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              return setPermissionEditor(null);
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
        </Modal.Content>
      </Modal>
    </View>
  );
}

function PermissionCard({
  item,
  theme,
  onRespond,
  busy,
}: {
  item: Extract<InboxItem, { kind: "permission" }>;
  theme: PluginScreenProps["theme"];
  onRespond: (
    permissionId: string,
    behavior: "allow" | "deny",
    selectedActionId?: string,
    updatedInput?: Record<string, unknown>,
  ) => void;
  busy: boolean;
}) {
  function textStyle() {
    return { color: theme.colors.foreground };
  }
  const questions = item.permissionKind === "question" ? parsePermissionQuestions(item.input) : [];
  const isQuestion = item.permissionKind === "question";
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 12,
        padding: 16,
        gap: 8,
      }}
    >
      <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "700" }}>
        PASEO PERMISSION · {item.permissionKind}
      </Text>
      <CardMarkdown>{item.title}</CardMarkdown>
      <Text style={{ color: theme.colors.foregroundMuted }}>{item.agentName}</Text>
      {item.description ? <CardMarkdown>{item.description}</CardMarkdown> : null}
      {isQuestion && questions.length > 0 ? (
        <PermissionQuestionForm
          questions={questions}
          theme={theme}
          busy={busy}
          onSubmit={(updatedInput) => {
            return onRespond(item.permissionId, "allow", undefined, updatedInput);
          }}
        />
      ) : null}
      {isQuestion && questions.length === 0 ? (
        <Text style={{ color: theme.colors.statusWarning }}>
          質問形式を認識できないため、誤った回答を送らないよう操作を止めています。
        </Text>
      ) : null}
      {!isQuestion ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
          {item.actions.map((action) => {
            return (
              <Pressable
                key={action.id}
                accessibilityRole="button"
                disabled={busy}
                onPress={() => {
                  return onRespond(item.permissionId, action.behavior, action.id);
                }}
                style={{
                  paddingVertical: 8,
                  paddingHorizontal: 12,
                  borderRadius: 7,
                  backgroundColor: action.behavior === "allow" ? theme.colors.accent : theme.colors.surface2,
                  opacity: busy ? 0.55 : 1,
                }}
              >
                <CardMarkdown>{action.label}</CardMarkdown>
              </Pressable>
            );
          })}
          {item.actions.some((action) => {
            return action.behavior === "allow";
          }) ? null : (
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => {
                return onRespond(item.permissionId, "allow");
              }}
              style={{
                paddingVertical: 8,
                paddingHorizontal: 12,
                borderRadius: 7,
                backgroundColor: theme.colors.accent,
                opacity: busy ? 0.55 : 1,
              }}
            >
              <Text style={{ color: theme.colors.accentForeground, fontWeight: "700" }}>許可</Text>
            </Pressable>
          )}
          {item.actions.some((action) => {
            return action.behavior === "deny";
          }) ? null : (
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => {
                return onRespond(item.permissionId, "deny");
              }}
              style={{
                paddingVertical: 8,
                paddingHorizontal: 12,
                borderRadius: 7,
                backgroundColor: theme.colors.surface2,
                opacity: busy ? 0.55 : 1,
              }}
            >
              <Text style={textStyle()}>拒否</Text>
            </Pressable>
          )}
        </View>
      ) : null}
    </View>
  );
}

function DismissButton({
  theme,
  busy,
  onDismiss,
}: {
  theme: PluginScreenProps["theme"];
  busy: boolean;
  onDismiss: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="確認センターの一覧から削除"
      accessibilityHint="元の報告データは削除せず、この一覧からのみ非表示にします"
      disabled={busy}
      onPress={onDismiss}
      style={{
        width: 38,
        height: 38,
        alignItems: "center",
        justifyContent: "center",
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 8,
        opacity: busy ? 0.55 : 1,
      }}
    >
      <Icon name="Trash2" size={17} color={theme.colors.statusDanger} />
    </Pressable>
  );
}

function DecisionCard({
  item,
  theme,
  onAnswer,
  onDismiss,
  busy,
}: {
  item: Extract<InboxItem, { kind: "decision" }>;
  theme: PluginScreenProps["theme"];
  onAnswer: (answer: string) => void;
  onDismiss: () => void;
  busy: boolean;
}) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 12,
        padding: 16,
        gap: 8,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "700", flex: 1 }}>
          ユーザー判断 · {item.scheduleName}
        </Text>
        <DismissButton theme={theme} busy={busy} onDismiss={onDismiss} />
      </View>
      <CardMarkdown>{item.title}</CardMarkdown>
      <Text style={{ color: theme.colors.foregroundMuted }}>
        {item.agentName} · run {item.runId.slice(0, 8)}
      </Text>
      <CardMarkdown>{item.question}</CardMarkdown>
      {item.context ? <CardMarkdown>{item.context}</CardMarkdown> : null}
      {item.choices.map((choice) => {
        return (
          <Pressable
            key={choice.id}
            accessibilityRole="button"
            disabled={busy}
            onPress={() => {
              return onAnswer(choice.reply);
            }}
            style={{
              backgroundColor: theme.colors.surface2,
              borderRadius: 8,
              padding: 11,
              opacity: busy ? 0.55 : 1,
            }}
          >
            <CardMarkdown>{choice.label}</CardMarkdown>
          </Pressable>
        );
      })}
      {item.allowFreeform ? <ReplyForm onSend={onAnswer} busy={busy} theme={theme} /> : null}
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        送信すると、完了済みrunの再開ではなく、同じエージェントへの新しい指示になります。
      </Text>
    </View>
  );
}

function AgentDecisionCard({
  item,
  theme,
  onAnswer,
  busy,
}: {
  item: Extract<InboxItem, { kind: "agent-decision" }>;
  theme: PluginScreenProps["theme"];
  onAnswer: (answer: string) => void;
  busy: boolean;
}) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 12,
        padding: 16,
        gap: 8,
      }}
    >
      <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "700" }}>
        ユーザー判断 · {item.agentName}
      </Text>
      <CardMarkdown>{item.title}</CardMarkdown>
      <CardMarkdown>{item.question}</CardMarkdown>
      {item.context ? <CardMarkdown>{item.context}</CardMarkdown> : null}
      {item.choices.map((choice) => {
        return (
          <Pressable
            key={choice.id}
            accessibilityRole="button"
            disabled={busy}
            onPress={() => {
              return onAnswer(choice.reply);
            }}
            style={{
              backgroundColor: theme.colors.surface2,
              borderRadius: 8,
              padding: 11,
              opacity: busy ? 0.55 : 1,
            }}
          >
            <CardMarkdown>{choice.label}</CardMarkdown>
          </Pressable>
        );
      })}
      <ReplyForm onSend={onAnswer} busy={busy} theme={theme} />
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        回答が届くまで、依頼したagentはこの判断tool内で待機します。
      </Text>
    </View>
  );
}

function WorkGroupDecisionCard({
  item,
  theme,
  busy,
  onAnswer,
}: {
  item: Extract<InboxItem, { kind: "work-group-decision" }>;
  theme: PluginScreenProps["theme"];
  busy: boolean;
  onAnswer: (input: AnswerWorkGroupDecisionInput) => void;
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
        text: selectedChoice ? null : value || null,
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
      <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "700" }}>作業グループの確認</Text>
      <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>{item.target.repository}</Text>
      <Text style={{ color: theme.colors.foregroundMuted }}>
        {item.target.branch} · {item.target.headSha}
      </Text>
      {item.target.pullRequestUrl ? (
        <Text style={{ color: theme.colors.accent }}>{item.target.pullRequestUrl}</Text>
      ) : null}
      {item.questions.map((question, index) => {
        return (
          <View key={question.questionId} style={{ gap: 7, marginTop: 4 }}>
            <CardMarkdown>{question.question}</CardMarkdown>
            {question.context ? <CardMarkdown>{question.context}</CardMarkdown> : null}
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
                            return field.onChange(`choice:${choice.id}`);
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
                          <CardMarkdown>{choice.label}</CardMarkdown>
                          {choice.meaning ? <CardMarkdown>{choice.meaning}</CardMarkdown> : null}
                        </Pressable>
                      );
                    })}
                    {question.allowFreeText ? (
                      <PaseoTextInput
                        key={`${question.questionId}:${isChoice ? "choice" : "text"}`}
                        accessibilityLabel={`${question.question} の自由記述`}
                        placeholder="自由記述"
                        placeholderTextColor={theme.colors.foregroundMuted}
                        multiline
                        defaultValue={isChoice ? "" : field.value}
                        onChangeText={field.onChange}
                        editable={!busy}
                        style={{
                          color: theme.colors.foreground,
                          backgroundColor: theme.colors.surface1,
                          borderColor: theme.colors.border,
                          borderWidth: 1,
                          borderRadius: 8,
                          padding: 10,
                          minHeight: 72,
                          textAlignVertical: "top",
                        }}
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
      <Pressable
        accessibilityRole="button"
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

function LegacyReportCard({
  item,
  theme,
  onAnswer,
  onDismiss,
  busy,
}: {
  item: Extract<InboxItem, { kind: "legacy-report" }>;
  theme: PluginScreenProps["theme"];
  onAnswer: (answer: string) => void;
  onDismiss: () => void;
  busy: boolean;
}) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 12,
        padding: 16,
        gap: 8,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "700", flex: 1 }}>
          {LEGACY_REPORT_STATUS_TITLE} · {item.scheduleName}
        </Text>
        <DismissButton theme={theme} busy={busy} onDismiss={onDismiss} />
      </View>
      <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>
        run {item.runId.slice(0, 8)} · {item.agentName}
      </Text>
      <CardMarkdown>{item.output}</CardMarkdown>
      <ReplyForm onSend={onAnswer} busy={busy} theme={theme} />
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{LEGACY_REPORT_STATUS_NOTICE}</Text>
    </View>
  );
}

function FailedReportCard({
  item,
  theme,
  onDismiss,
  busy,
}: {
  item: Extract<InboxItem, { kind: "failed-report" }>;
  theme: PluginScreenProps["theme"];
  onDismiss: () => void;
  busy: boolean;
}) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.statusWarning,
        borderWidth: 1,
        borderRadius: 12,
        padding: 16,
        gap: 8,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Text style={{ color: theme.colors.statusWarning, fontSize: 12, fontWeight: "700", flex: 1 }}>
          巡回run失敗 · {item.scheduleName}
        </Text>
        <DismissButton theme={theme} busy={busy} onDismiss={onDismiss} />
      </View>
      <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>
        run {item.runId.slice(0, 8)} · {item.agentName}
      </Text>
      <Text style={{ color: theme.colors.statusWarning }}>記録されたエラー: {item.error}</Text>
      {item.output ? (
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            同じschedule/run IDが明記されたagent履歴から復元（run記録は失敗のまま）
          </Text>
          <CardMarkdown>{item.output}</CardMarkdown>
        </View>
      ) : (
        <Text style={{ color: theme.colors.foregroundMuted }}>
          このrunに明示的に紐づく報告本文は履歴から確認できません。
        </Text>
      )}
    </View>
  );
}

function NewAgentReportCard({
  item,
  theme,
  onAnswer,
  onDismiss,
  busy,
}: {
  item: Extract<InboxItem, { kind: "new-agent-report" }>;
  theme: PluginScreenProps["theme"];
  onAnswer: (answer: string) => void;
  onDismiss: () => void;
  busy: boolean;
}) {
  const failed = item.status === "failed";
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: failed ? theme.colors.statusWarning : theme.colors.border,
        borderWidth: 1,
        borderRadius: 12,
        padding: 16,
        gap: 8,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Text
          style={{
            color: failed ? theme.colors.statusWarning : theme.colors.accent,
            fontSize: 12,
            fontWeight: "700",
            flex: 1,
          }}
        >
          新規agentスケジュール · {failed ? "失敗" : "完了"} · {item.scheduleName}
        </Text>
        <DismissButton theme={theme} busy={busy} onDismiss={onDismiss} />
      </View>
      <Text style={{ color: theme.colors.foregroundMuted }}>
        run {item.runId.slice(0, 8)} · 開始 {item.startedAt}
      </Text>
      {item.error ? <Text style={{ color: theme.colors.statusWarning }}>記録されたエラー: {item.error}</Text> : null}
      {item.output ? (
        <CardMarkdown>{item.output}</CardMarkdown>
      ) : (
        <Text style={{ color: theme.colors.foregroundMuted }}>このrunに報告本文はありません。</Text>
      )}
      <ReplyForm labels={INSTRUCTION_LABELS} onSend={onAnswer} busy={busy} theme={theme} />
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        最新の完了結果を表示しています。指示はフォローアップエージェントが1件だけ作成し、スケジュール自体は再実行されません。新しいrunが完了すると差し替わります。
      </Text>
    </View>
  );
}

function PublishedResultCard({
  item,
  theme,
  onDismiss,
  busy,
}: {
  item: Extract<InboxItem, { kind: "published-result" }>;
  theme: PluginScreenProps["theme"];
  onDismiss: () => void;
  busy: boolean;
}) {
  const failed = item.result.status === "failed";
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: failed ? theme.colors.statusWarning : theme.colors.border,
        borderWidth: 1,
        borderRadius: 12,
        padding: 16,
        gap: 8,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Text
          style={{
            color: failed ? theme.colors.statusWarning : theme.colors.accent,
            fontSize: 12,
            fontWeight: "700",
            flex: 1,
          }}
        >
          外部実行結果 · {item.source.system} / {item.source.type} · {failed ? "失敗" : "完了"}
        </Text>
        <DismissButton theme={theme} busy={busy} onDismiss={onDismiss} />
      </View>
      <CardMarkdown>{item.result.title}</CardMarkdown>
      <Text style={{ color: theme.colors.foregroundMuted }}>
        source {item.source.id} · execution {item.execution.id}
      </Text>
      <CardMarkdown>{item.result.body}</CardMarkdown>
    </View>
  );
}

function InboxScreen({ theme, layout }: PluginScreenProps) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const listInbox = useRpc(listInboxRpc);
  const answerDecision = useRpc(answerDecisionRpc);
  const answerAgentDecision = useRpc(answerAgentDecisionRpc);
  const answerWorkGroupDecision = useRpc(answerWorkGroupDecisionRpc);
  const answerLegacy = useRpc(answerLegacyReportRpc);
  const answerNewAgent = useRpc(answerNewAgentReportRpc);
  const dismissItem = useRpc(dismissInboxItemRpc);
  const respondPermission = useRpc(respondPermissionRpc);
  const query = useQuery({
    queryKey: ["confirmation-center", "inbox"],
    queryFn: () => {
      return listInbox({});
    },
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
  const answerMutation = useMutation({
    mutationFn: async (input: {
      item: Extract<InboxItem, { kind: "decision" | "agent-decision" | "legacy-report" | "new-agent-report" }>;
      answer: string;
    }) => {
      if (input.item.kind === "decision") {
        await answerDecision({
          scheduleId: input.item.scheduleId,
          runId: input.item.runId,
          agentId: input.item.agentId,
          decisionId: input.item.decisionId,
          answer: input.answer,
        });
      } else if (input.item.kind === "agent-decision") {
        await answerAgentDecision({ requestId: input.item.requestId, answer: input.answer });
      } else if (input.item.kind === "new-agent-report") {
        await answerNewAgent({
          scheduleId: input.item.scheduleId,
          runId: input.item.runId,
          answer: input.answer,
        });
      } else {
        await answerLegacy({
          scheduleId: input.item.scheduleId,
          runId: input.item.runId,
          agentId: input.item.agentId,
          answer: input.answer,
        });
      }
    },
    onSuccess: async (_data, variables) => {
      toast.show(
        variables.item.kind === "new-agent-report"
          ? "指示を送り、フォローアップエージェントを作成しました"
          : "回答を同じエージェントへ送りました",
        { variant: "success" },
      );
      await queryClient.invalidateQueries({ queryKey: ["confirmation-center", "inbox"] });
    },
    onError: (error) => {
      return toast.show(error instanceof Error ? error.message : "回答を送信できませんでした", {
        variant: "error",
      });
    },
  });
  const workGroupAnswerMutation = useMutation({
    mutationFn: answerWorkGroupDecision,
    onSuccess: async () => {
      toast.show("回答を作業グループへ記録しました", { variant: "success" });
      await queryClient.invalidateQueries({ queryKey: ["confirmation-center", "inbox"] });
    },
    onError: (error) => {
      return toast.show(error instanceof Error ? error.message : "作業グループへ回答を保存できませんでした", {
        variant: "error",
      });
    },
  });
  const permissionMutation = useMutation({
    mutationFn: respondPermission,
    onSuccess: async () => {
      toast.show("承認待ちに応答しました", { variant: "success" });
      await queryClient.invalidateQueries({ queryKey: ["confirmation-center", "inbox"] });
    },
    onError: (error) => {
      return toast.show(error instanceof Error ? error.message : "承認待ちに応答できませんでした", {
        variant: "error",
      });
    },
  });
  const dismissMutation = useMutation({
    mutationFn: dismissItem,
    onSuccess: async () => {
      toast.show("一覧から削除しました。元の報告データは保持されています", { variant: "success" });
      await queryClient.invalidateQueries({ queryKey: ["confirmation-center", "inbox"] });
    },
    onError: (error) => {
      return toast.show(error instanceof Error ? error.message : "一覧から削除できませんでした", {
        variant: "error",
      });
    },
  });
  const items = query.data?.items ?? [];
  const permissions = items.filter((item): item is Extract<InboxItem, { kind: "permission" }> => {
    return item.kind === "permission";
  });
  const decisions = items.filter((item): item is Extract<InboxItem, { kind: "decision" }> => {
    return item.kind === "decision";
  });
  const agentDecisions = items.filter((item): item is Extract<InboxItem, { kind: "agent-decision" }> => {
    return item.kind === "agent-decision";
  });
  const workGroupDecisions = items.filter((item): item is Extract<InboxItem, { kind: "work-group-decision" }> => {
    return item.kind === "work-group-decision";
  });
  const reports = items.filter((item): item is Extract<InboxItem, { kind: "legacy-report" }> => {
    return item.kind === "legacy-report";
  });
  const failedReports = items.filter((item): item is Extract<InboxItem, { kind: "failed-report" }> => {
    return item.kind === "failed-report";
  });
  const newAgentReports = items.filter((item): item is Extract<InboxItem, { kind: "new-agent-report" }> => {
    return item.kind === "new-agent-report";
  });
  const publishedResults = items.filter((item): item is Extract<InboxItem, { kind: "published-result" }> => {
    return item.kind === "published-result";
  });
  const textColor = theme.colors.foreground;
  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : "height"}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
        contentContainerStyle={{ padding: layout.compact ? 14 : 24, gap: 14 }}
      >
        <View
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 12,
          }}
        >
          <View style={{ flex: 1 }}>
            <Text style={{ color: textColor, fontSize: 24, fontWeight: "700" }}>確認センター</Text>
            <Text style={{ color: theme.colors.foregroundMuted }}>承認・ユーザー判断・実行結果をまとめて確認</Text>
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              return void query.refetch();
            }}
            style={{
              backgroundColor: theme.colors.surface2,
              paddingVertical: 9,
              paddingHorizontal: 12,
              borderRadius: 8,
            }}
          >
            <Text style={{ color: textColor }}>更新</Text>
          </Pressable>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <View style={{ backgroundColor: theme.colors.surface1, borderRadius: 8, padding: 9 }}>
            <Text style={{ color: textColor }}>承認 {permissions.length}</Text>
          </View>
          <View style={{ backgroundColor: theme.colors.surface1, borderRadius: 8, padding: 9 }}>
            <Text style={{ color: textColor }}>
              判断 {decisions.length + agentDecisions.length + workGroupDecisions.length}
            </Text>
          </View>
          <View style={{ backgroundColor: theme.colors.surface1, borderRadius: 8, padding: 9 }}>
            <Text style={{ color: textColor }}>
              報告 {reports.length + failedReports.length + newAgentReports.length + publishedResults.length}
            </Text>
          </View>
        </View>
        {query.isLoading ? (
          <Text style={{ color: theme.colors.foregroundMuted }}>確認待ちを読み込んでいます…</Text>
        ) : null}
        {query.isError ? (
          <Text style={{ color: theme.colors.statusDanger }}>
            読み込みに失敗しました。更新を押して再試行してください。
          </Text>
        ) : null}
        {query.data?.warnings.map((warning, index) => {
          return (
            <Text key={`${index}:${warning}`} style={{ color: theme.colors.statusWarning }}>
              {warning}
            </Text>
          );
        })}
        {items.length === 0 && !query.isLoading && !query.isError ? (
          <Text style={{ color: theme.colors.foregroundMuted }}>現在、確認待ちはありません。</Text>
        ) : null}
        {permissions.map((item) => {
          return (
            <PermissionCard
              key={item.id}
              item={item}
              theme={theme}
              busy={permissionMutation.isPending}
              onRespond={(permissionId, behavior, selectedActionId, updatedInput) => {
                return permissionMutation.mutate({
                  agentId: item.agentId,
                  permissionId,
                  behavior,
                  selectedActionId,
                  updatedInput,
                });
              }}
            />
          );
        })}
        {decisions.map((item) => {
          return (
            <DecisionCard
              key={item.id}
              item={item}
              theme={theme}
              busy={answerMutation.isPending || dismissMutation.isPending}
              onAnswer={(answer) => {
                return answerMutation.mutate({ item, answer });
              }}
              onDismiss={() => {
                return dismissMutation.mutate({ id: item.id });
              }}
            />
          );
        })}
        {agentDecisions.map((item) => {
          return (
            <AgentDecisionCard
              key={item.id}
              item={item}
              theme={theme}
              busy={answerMutation.isPending}
              onAnswer={(answer) => {
                return answerMutation.mutate({ item, answer });
              }}
            />
          );
        })}
        {workGroupDecisions.map((item) => {
          return (
            <WorkGroupDecisionCard
              key={item.id}
              item={item}
              theme={theme}
              busy={workGroupAnswerMutation.isPending}
              onAnswer={(input) => {
                return workGroupAnswerMutation.mutate(input);
              }}
            />
          );
        })}
        {reports.map((item) => {
          return (
            <LegacyReportCard
              key={item.id}
              item={item}
              theme={theme}
              busy={answerMutation.isPending || dismissMutation.isPending}
              onAnswer={(answer) => {
                return answerMutation.mutate({ item, answer });
              }}
              onDismiss={() => {
                return dismissMutation.mutate({ id: item.id });
              }}
            />
          );
        })}
        {failedReports.map((item) => {
          return (
            <FailedReportCard
              key={item.id}
              item={item}
              theme={theme}
              busy={dismissMutation.isPending}
              onDismiss={() => {
                return dismissMutation.mutate({ id: item.id });
              }}
            />
          );
        })}
        {newAgentReports.map((item) => {
          return (
            <NewAgentReportCard
              key={item.id}
              item={item}
              theme={theme}
              busy={answerMutation.isPending || dismissMutation.isPending}
              onAnswer={(answer) => {
                return answerMutation.mutate({ item, answer });
              }}
              onDismiss={() => {
                return dismissMutation.mutate({ id: item.id });
              }}
            />
          );
        })}
        {publishedResults.map((item) => {
          return (
            <PublishedResultCard
              key={item.id}
              item={item}
              theme={theme}
              busy={dismissMutation.isPending}
              onDismiss={() => {
                return dismissMutation.mutate({ id: item.id, revision: item.revision });
              }}
            />
          );
        })}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function InboxSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="CheckCircle2"
      active={currentScreen?.screenId === "inbox"}
      onPress={() => {
        return openScreen({ screenId: "inbox" });
      }}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "inbox", title: "確認センター", Component: InboxScreen });
  client.addSidebarHeaderItem({
    id: "confirmation-center",
    title: "確認センター",
    Component: InboxSidebarItem,
  });
  return () => {};
}
