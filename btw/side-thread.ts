import { randomUUID } from "node:crypto";
import { bindSessionModelRequest, type RoutingProfile } from "../shared/session-routing";
import { buildSideThreadSystemPrompt } from "./candidate/prompt-wrapper.mjs";
import type {
  Api,
  AssistantMessage,
  Context,
  Message,
  Model,
  ModelsSimpleStreamOptions,
  ProviderHeaders,
  UserMessage,
} from "@earendil-works/pi-ai";

export const BTW_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type BtwThinkingLevel = (typeof BTW_THINKING_LEVELS)[number];

export interface SideQuestionAuth {
  apiKey?: string;
  headers?: ProviderHeaders;
  env?: Record<string, string>;
}

export interface CompleteSimpleFunction {
  <TApi extends Api>(
    model: Model<TApi>,
    context: Context,
    options?: ModelsSimpleStreamOptions,
  ): Promise<AssistantMessage>;
  /**
   * True when the callback applies Models-only header transforms after
   * request-time authentication.
   */
  appliesRequestHeaderTransforms?: boolean;
}

export type SideThreadTurn =
  | {
      kind: "answered";
      question: string;
      answer: string;
      response: AssistantMessage;
    }
  | {
      kind: "error";
      question: string;
      answer: string;
    };

export interface SideThread {
  conversationContext: string;
  turns: SideThreadTurn[];
  /**
   * Provider routing ID (`options.sessionId`) shared by this thread's turns.
   * Kept separate from the main Pi session so side requests never share its cache or affinity lane.
   */
  routingSessionId: string;
}

export function createSideThread(conversationContext: string): SideThread {
  return { conversationContext, turns: [], routingSessionId: randomUUID() };
}

export function buildSideThreadMessages(thread: SideThread, question: string): Message[] {
  const answeredTurns = thread.turns.filter(
    (turn): turn is Extract<SideThreadTurn, { kind: "answered" }> => turn.kind === "answered",
  );
  const messages: Message[] = [];

  if (answeredTurns.length === 0) {
    messages.push(createUserMessage(buildUserPrompt(question, thread.conversationContext)));
    return messages;
  }

  const [first, ...rest] = answeredTurns;
  messages.push(
    createUserMessage(buildUserPrompt(first.question, thread.conversationContext)),
    first.response,
  );
  for (const turn of rest) {
    messages.push(createUserMessage(buildFollowUpPrompt(turn.question)), turn.response);
  }
  messages.push(createUserMessage(buildFollowUpPrompt(question)));
  return messages;
}

export interface CompleteSideThreadTurnOptions {
  thread: SideThread;
  model: Model<Api>;
  question: string;
  thinkingLevel: BtwThinkingLevel;
  auth?: SideQuestionAuth;
  signal?: AbortSignal;
  completeSimple: CompleteSimpleFunction;
  sessionId?: string;
  sessionSystemPrompt?: string;
}

export type CompleteSideThreadTurnResult =
  | { kind: "answered"; response: AssistantMessage; answer: string }
  | { kind: "aborted" }
  | { kind: "error"; message: string };

export async function completeSideThreadTurn({
  thread,
  model,
  question,
  thinkingLevel,
  auth,
  signal,
  completeSimple,
  sessionId,
  sessionSystemPrompt,
}: CompleteSideThreadTurnOptions): Promise<CompleteSideThreadTurnResult> {
  if (signal?.aborted) return { kind: "aborted" };
  try {
    const response = await completeSimple(
      model,
      {
        systemPrompt: buildSideThreadSystemPrompt(model.provider, sessionSystemPrompt),
        messages: buildSideThreadMessages(thread, question),
      },
      buildStreamOptions(
        auth,
        { thinkingLevel, signal, model, sessionId, routingSessionId: thread.routingSessionId },
        completeSimple.appliesRequestHeaderTransforms === true,
      ),
    );
    if (signal?.aborted || response?.stopReason === "aborted") return { kind: "aborted" };
    if (!isAssistantMessage(response)) {
      return { kind: "error", message: "The side model returned a malformed response." };
    }
    if (response.stopReason === "error") {
      return {
        kind: "error",
        message: response.errorMessage ?? "The side model returned an error.",
      };
    }

    const answer = extractAssistantText(response) || "No response received.";
    thread.turns.push({ kind: "answered", question, answer, response });
    return { kind: "answered", response, answer };
  } catch (error: unknown) {
    if (signal?.aborted) return { kind: "aborted" };
    return { kind: "error", message: formatError(error) };
  }
}

export interface CompleteSideQuestionOptions {
  model: Model<Api>;
  question: string;
  conversationContext: string;
  thinkingLevel: BtwThinkingLevel;
  auth?: SideQuestionAuth;
  signal?: AbortSignal;
  completeSimple: CompleteSimpleFunction;
  sessionId?: string;
  routingProfile?: RoutingProfile;
  sessionSystemPrompt?: string;
}

export async function completeSideQuestion({
  model,
  question,
  conversationContext,
  thinkingLevel,
  auth,
  signal,
  completeSimple,
  sessionId,
  routingProfile,
  sessionSystemPrompt,
}: CompleteSideQuestionOptions): Promise<AssistantMessage> {
  return completeSimple(
    routingProfile ? bindSessionModelRequest(model, routingProfile) : model,
    {
      systemPrompt: buildSideThreadSystemPrompt(model.provider, sessionSystemPrompt),
      messages: [createUserMessage(buildUserPrompt(question, conversationContext))],
    },
    buildStreamOptions(
      auth,
      { thinkingLevel, signal, model, sessionId, routingSessionId: randomUUID() },
      completeSimple.appliesRequestHeaderTransforms === true,
    ),
  );
}

export function extractAssistantText(response: AssistantMessage): string {
  return response.content
    .filter(
      (content): content is { type: "text"; text: string } =>
        content !== null &&
        typeof content === "object" &&
        content.type === "text" &&
        typeof content.text === "string",
    )
    .map((content) => content.text)
    .join("\n")
    .trim();
}

function isAssistantMessage(value: unknown): value is AssistantMessage {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Partial<AssistantMessage>;
  return (
    candidate.role === "assistant" &&
    Array.isArray(candidate.content) &&
    typeof candidate.stopReason === "string"
  );
}

export function buildUserPrompt(question: string, conversationContext: string): string {
  return [
    "Answer this side question without modifying the main conversation.",
    "",
    "<side_question>",
    question,
    "</side_question>",
    "",
    "<conversation_context>",
    conversationContext || "No prior conversation context was available.",
    "</conversation_context>",
  ].join("\n");
}

export function buildFollowUpPrompt(question: string): string {
  return [
    "Continue the same side conversation.",
    "",
    "<side_question>",
    question,
    "</side_question>",
  ].join("\n");
}

function createUserMessage(text: string): UserMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  };
}

// Minimal session-header mirror of Pi core provider attribution.
// Core does not export this helper and extensions have no SettingsManager, so only session
// headers are mirrored here. Default attribution headers are intentionally out of scope.
// Request-time auth can replace a custom provider's base URL after these options are built,
// so only canonical provider IDs are safe attribution signals. Keep merge semantics
// bug-compatible with core: case-sensitive Object.assign, explicit request headers win on
// exact-case match.
function getOpencodeSessionHeaders(
  model: Pick<Model<Api>, "provider">,
  sessionId?: string,
): ProviderHeaders | undefined {
  if (!sessionId || (model.provider !== "opencode" && model.provider !== "opencode-go"))
    return undefined;
  return { "x-opencode-session": sessionId, "x-opencode-client": "pi" };
}

function mergeSessionHeaders(
  authHeaders: ProviderHeaders | undefined,
  sessionHeaders: ProviderHeaders | undefined,
): ProviderHeaders | undefined {
  if (!sessionHeaders && !authHeaders) return undefined;
  // Bug-compatible with core mergeProviderAttributionHeaders: case-sensitive assign.
  return { ...sessionHeaders, ...authHeaders };
}

interface BuildSideThreadStreamOptions {
  thinkingLevel: BtwThinkingLevel;
  signal?: AbortSignal;
  model?: Pick<Model<Api>, "provider">;
  /** Main Pi session ID, used only for OpenCode attribution headers. */
  sessionId?: string;
  /** Side-request routing ID sent as `options.sessionId`; never the main session ID. */
  routingSessionId: string;
}

function buildStreamOptions(
  auth: SideQuestionAuth | undefined,
  { thinkingLevel, signal, model, sessionId, routingSessionId }: BuildSideThreadStreamOptions,
  applyRequestHeaderTransforms: boolean,
): ModelsSimpleStreamOptions {
  const sessionHeaders = model ? getOpencodeSessionHeaders(model, sessionId) : undefined;
  const options: ModelsSimpleStreamOptions = {
    apiKey: auth?.apiKey,
    headers: applyRequestHeaderTransforms
      ? auth?.headers
      : mergeSessionHeaders(auth?.headers, sessionHeaders),
    env: auth?.env,
    signal,
    // Pi documents sessionId as optional, but providers use it for request routing and
    // some provider overrides require it. Pi core also mints a fresh ID for one-off requests.
    sessionId: routingSessionId,
  };
  if (applyRequestHeaderTransforms && sessionHeaders) {
    options.transformHeaders = (headers) => mergeSessionHeaders(headers, sessionHeaders) ?? {};
  }
  if (thinkingLevel !== "off") options.reasoning = thinkingLevel;
  return options;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
