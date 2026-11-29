import type { MemoryStore } from "./store.ts";

export type CandidateMemory = {
  semantic: Array<{ key: string; value: string; confidence: number }>;
  lessons: Array<{ rule: string; category: string; negative: boolean }>;
};

const EXTRACTION_PROMPT = [
  "You are a memory extraction system. Analyze the supplied human inputs.",
  "Extract only concrete, durable user preferences, corrections, and validated approaches.",
  "Do not summarize the session or store project state derivable from files.",
  "Do not extract temporary task details, activity summaries, or current code structure.",
  "Fact key prefixes: pref., project.<name>., tool.; keys must be lowercase dotted names.",
  "Keep fact values concise and confidence at least 0.8.",
  "For lessons include category and negative=true only for an approach to avoid.",
  "Return JSON: {semantic:[{key,value,confidence}],lessons:[{rule,category,negative}]}.",
  "If there is nothing worth remembering, return empty arrays.",
].join("\n");

export function buildConsolidationPrompt(
  inputs: readonly string[],
  currentFacts: Array<{ key: string; value: string }> = [],
  currentLessons: Array<{ rule: string; category: string }> = [],
): string {
  const facts = currentFacts
    .slice(0, 50)
    .map((fact) => `- ${fact.key}: ${fact.value.slice(0, 120)}`)
    .join("\n");
  const lessons = currentLessons
    .slice(0, 50)
    .map((lesson) => `- [${lesson.category}] ${lesson.rule.slice(0, 120)}`)
    .join("\n");
  const existing = [
    facts && `Existing facts (avoid duplicates):\n${facts}`,
    lessons && `Existing lessons (avoid duplicates):\n${lessons}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const boundedInputs = inputs.slice(-20).map((text) => text.slice(0, 2000));
  return `${EXTRACTION_PROMPT}\n\n${existing}\n\nHuman inputs:\n${boundedInputs.join("\n\n")}`;
}

export function parseConsolidationResponse(response: string): CandidateMemory {
  const match = response.match(/```(?:json)?\s*([\s\S]*?)```/) ?? response.match(/(\{[\s\S]*\})/);
  if (!match) return { semantic: [], lessons: [] };
  try {
    const parsed = JSON.parse(match[1] ?? match[0]) as Record<string, unknown>;
    return {
      semantic: parseFacts(parsed.semantic),
      lessons: parseLessons(parsed.lessons),
    };
  } catch {
    return { semantic: [], lessons: [] };
  }
}

function parseFacts(value: unknown): CandidateMemory["semantic"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const fact = entry as Record<string, unknown>;
    const key = typeof fact.key === "string" ? fact.key.trim().toLowerCase() : "";
    const text = typeof fact.value === "string" ? fact.value.trim() : "";
    const confidence = typeof fact.confidence === "number" ? fact.confidence : 0;
    if (!/^[a-z][a-z0-9._-]{1,99}$/.test(key)) return [];
    if (!text || text.length > 500 || confidence < 0.8 || isDerivable(key, text)) return [];
    return [{ key, value: text, confidence }];
  });
}

function parseLessons(value: unknown): CandidateMemory["lessons"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const lesson = entry as Record<string, unknown>;
    const rule = typeof lesson.rule === "string" ? lesson.rule.trim() : "";
    if (!rule || rule.length > 500 || isDerivableLesson(rule)) return [];
    const category = typeof lesson.category === "string" ? lesson.category.slice(0, 80) : "general";
    return [{ rule, category, negative: lesson.negative === true }];
  });
}

export function applyExtracted(
  store: MemoryStore,
  candidates: CandidateMemory,
  project?: string,
): number {
  let count = 0;
  for (const fact of candidates.semantic) {
    const key = scopeProjectFactKey(fact.key, project);
    store.addSemantic(key, fact.value, fact.confidence, "consolidation");
    count += 1;
  }
  for (const lesson of candidates.lessons) {
    if (store.addLesson(lesson.rule, lesson.category, lesson.negative, project).success) count += 1;
  }
  return count;
}

export function scopeProjectFactKey(key: string, project?: string): string {
  if (!project || !key.startsWith("project.")) return key;
  const parts = key.split(".");
  if (parts.length < 2) return key;
  return `project.${project}${parts.length > 2 ? `.${parts.slice(2).join(".")}` : ""}`;
}

function isDerivable(key: string, value: string): boolean {
  const normalizedKey = key.toLowerCase();
  const normalizedValue = value.toLowerCase();
  if (/filepath|file_path|directory|current_task|in_progress|investigating/.test(normalizedKey)) {
    return true;
  }
  if (/^project\.\w+\.(path|dir|location|structure|layout|architecture)$/.test(normalizedKey)) {
    return true;
  }
  if (normalizedKey.includes("git.history") || normalizedKey.includes("git.recent")) return true;
  if (/^(today |we worked on|this session)/.test(normalizedValue)) return true;
  return normalizedValue.includes("```") && normalizedValue.length > 300;
}

function isDerivableLesson(rule: string): boolean {
  const value = rule.toLowerCase();
  if (/^file .+ is (at|in|located) /.test(value)) return true;
  if (/^the (project|codebase|repo) (uses|is written in) /.test(value)) return true;
  if (/^(we|i|the agent) (fixed|deployed|updated|changed|modified|ran|executed) /.test(value)) {
    return true;
  }
  return /^run: /.test(value);
}
