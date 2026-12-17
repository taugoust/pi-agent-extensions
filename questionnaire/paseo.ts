import {
  step,
  type UnavailableReason,
  TERMINAL_CHOICE,
  OTHER_CHOICE,
  CANCEL_CHOICE,
  type PaseoState,
  type Event,
  type Connection,
} from "./arbitration-machine.ts";

const PASEO_REMOTE_UI_KEY = "__piPaseoRemoteUiV1";

export interface PaseoQuestionOption {
  value: string;
  label: string;
  description?: string;
}

export interface PaseoQuestion {
  id: string;
  label: string;
  prompt: string;
  options: PaseoQuestionOption[];
  allowOther?: boolean;
}

export interface PaseoAnswer {
  id: string;
  value: string;
  label: string;
  wasCustom: boolean;
  index?: number;
}

export type PaseoQuestionnaireOutcome =
  | { kind: "answered"; answers: PaseoAnswer[] }
  | { kind: "cancelled"; byUser?: true; reason?: UnavailableReason }
  | { kind: "terminal" };

type RemoteQuestionnaireSettings = {
  signal?: AbortSignal;
  paseoQuestionnaire?: { v: 1; toolCallId: string; index: number; input: boolean };
};

type PaseoRemoteUi = {
  isConnected(): boolean;
  select(
    title: string,
    options: string[],
    settings?: RemoteQuestionnaireSettings,
  ): Promise<string | undefined>;
  input?(
    title: string,
    placeholder?: string,
    settings?: RemoteQuestionnaireSettings,
  ): Promise<string | undefined>;
};

function getRemoteUi(): PaseoRemoteUi | null | undefined {
  const bridge = (globalThis as Record<string, unknown>)[PASEO_REMOTE_UI_KEY] as
    | PaseoRemoteUi
    | undefined;
  if (!bridge || typeof bridge.isConnected !== "function" || typeof bridge.select !== "function") {
    return null;
  }
  try {
    return bridge.isConnected() ? bridge : null;
  } catch {
    return undefined;
  }
}

function connection(bridge: PaseoRemoteUi): Connection {
  try {
    return bridge.isConnected() ? "connected" : "disconnected";
  } catch {
    return "unknown";
  }
}

function optionChoice(option: PaseoQuestionOption, index: number): string {
  return `${index + 1}. ${option.label}`;
}

function questionTitle(question: PaseoQuestion, index: number, total: number): string {
  const lines = [
    total === 1
      ? `Question · ${question.label}`
      : `Question ${index + 1} of ${total} · ${question.label}`,
    "",
    question.prompt,
  ];
  const describedOptions = question.options.filter((option) => option.description);
  if (describedOptions.length > 0) {
    lines.push("", "Options:");
    for (const [optionIndex, option] of question.options.entries()) {
      lines.push(optionChoice(option, optionIndex));
      if (option.description) lines.push(`   ${option.description}`);
    }
  }
  return lines.join("\n");
}

export async function answerQuestionnaireInPaseo(
  questions: PaseoQuestion[],
  signal?: AbortSignal,
  toolCallId?: string,
): Promise<PaseoQuestionnaireOutcome | null> {
  const bridge = getRemoteUi();
  let state: PaseoState = {
    kind: "paseo",
    phase: "created",
    questions,
    answers: [],
    index: 0,
    hasInput: false,
  };
  let transition = step(state, {
    type: "bridge",
    availability: bridge === null ? "absent" : bridge === undefined ? "unknown" : "connected",
    hasInput: typeof bridge?.input === "function",
    aborted: signal?.aborted === true,
  });
  while (true) {
    state = transition.state as PaseoState;
    for (const effect of transition.effects) {
      if (effect.type === "remote-complete") return effect.outcome;
      if (effect.type !== "select" && effect.type !== "input") continue;
      const question = questions[effect.index];
      const hasInput =
        effect.type === "select" ? typeof bridge?.input === "function" : state.hasInput;
      const settings: RemoteQuestionnaireSettings = {
        signal,
        ...(toolCallId
          ? { paseoQuestionnaire: { v: 1, toolCallId, index: effect.index, input: hasInput } }
          : {}),
      };
      let event: Event;
      try {
        if (effect.type === "select") {
          const choices = [
            ...question.options.map(optionChoice),
            ...(question.allowOther !== false && hasInput ? [OTHER_CHOICE] : []),
            TERMINAL_CHOICE,
            CANCEL_CHOICE,
          ];
          const choice = await bridge!.select(
            questionTitle(question, effect.index, questions.length),
            choices,
            settings,
          );
          event = {
            type: "choice",
            choice,
            hasInput,
            aborted: signal?.aborted === true,
            connection: choice === undefined && !signal?.aborted ? connection(bridge!) : "unknown",
          };
        } else {
          const value = await bridge!.input!(
            questionTitle(question, effect.index, questions.length),
            "Type your answer",
            settings,
          );
          event = {
            type: "input",
            value,
            aborted: signal?.aborted === true,
            connection: value === undefined && !signal?.aborted ? connection(bridge!) : "unknown",
          };
        }
      } catch {
        event = { type: "transport-error" };
      }
      transition = step(state, event);
    }
  }
}
