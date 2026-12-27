export interface QuestionOption {
  value: string;
  label: string;
  description?: string;
}

export interface PaseoQuestion {
  id: string;
  label: string;
  prompt: string;
  options: QuestionOption[];
  allowOther?: boolean;
}

export interface Question extends PaseoQuestion {
  background?: string;
  recommendation?: string;
  attachmentIds?: string[];
  allowOther: boolean;
}

export interface Answer {
  id: string;
  value: string;
  label: string;
  wasCustom: boolean;
  index?: number;
}

export interface QuestionnaireResult {
  questions: Question[];
  answers: Answer[];
  cancelled: boolean;
  failure?: { code: "interaction_unavailable"; reason?: UnavailableReason };
  cancelledByHuman?: true;
  timedOut?: true;
}

export type PaseoQuestionnaireOutcome =
  | { kind: "answered"; answers: Answer[] }
  | { kind: "cancelled"; byUser?: true; reason?: UnavailableReason }
  | { kind: "terminal" };

/** Why a questionnaire ended without a human answer or cancellation. */
export type UnavailableReason =
  | "bridge-unknown"
  | "aborted"
  | "transport-error"
  | "declined"
  | "unknown-choice";
