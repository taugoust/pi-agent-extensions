/**
 * Hide secret-looking arguments in a command line before it leaves Pi, for example in an approval
 * subject sent to AgentSH or a classifier. The command stays recognisable; only values go.
 */
const SECRET_WORD = String.raw`(?:pass(?:word|wd)?|token|secret|api[-_]?key|auth|credentials?)`;
const SECRET_NAME = String.raw`[A-Za-z0-9_]*${SECRET_WORD}[A-Za-z0-9_]*`;
const SECRET_OPTION = String.raw`--?(?:[A-Za-z0-9-]*-)?${SECRET_WORD}`;
const TOKEN_FORMATS = [
  String.raw`gh[pousr]_[A-Za-z0-9]{16,}`,
  String.raw`github_pat_[A-Za-z0-9_]{20,}`,
  String.raw`glpat-[A-Za-z0-9_-]{16,}`,
  String.raw`sk-[A-Za-z0-9_-]{16,}`,
  String.raw`xox[abprs]-[A-Za-z0-9-]{10,}`,
  String.raw`AKIA[0-9A-Z]{16}`,
];

const knownSecrets = new Set<string>();
let knownForms: string[] = [];

export function registerKnownSecretValues(
  tokens: readonly string[],
  users: readonly string[] = [],
): void {
  for (const token of tokens.filter((value) => value.length >= 8)) {
    const forms = [
      token,
      ...[token, ...["x-access-token", "oauth2", ...users].map((user) => `${user}:${token}`)].map(
        (value) => Buffer.from(value).toString("base64"),
      ),
    ];
    for (const form of forms) {
      knownSecrets.add(form);
      knownSecrets.add(encodeURIComponent(form));
    }
  }
  knownForms = [...knownSecrets].sort((a, b) => b.length - a.length);
}

const RULES: Array<[RegExp, string]> = [
  // scheme://user:password@host and scheme://token@host
  [/([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@/gi, "$1***@"],
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]{20,}@/gi, "$1***@"],
  // --password=value, --token value, -p<value> as mysql takes it
  [new RegExp(`(^|\\s)(${SECRET_OPTION})=\\S+`, "gi"), "$1$2=***"],
  [new RegExp(`(^|\\s)(${SECRET_OPTION})\\s+(?!-)\\S+`, "gi"), "$1$2 ***"],
  [/(^|\s)-p(?=\S)\S+/g, "$1-p***"],
  // NAME_TOKEN=value environment assignments and key=value pairs
  [new RegExp(`(^|[\\s"'])(${SECRET_NAME})=\\S+`, "gi"), "$1$2=***"],
  // Authorization headers and well-known token formats
  [/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***"],
  [new RegExp(String.raw`\b(?:${TOKEN_FORMATS.join("|")})\b`, "g"), "***"],
];

const SECRET_FLAG = new RegExp(`^${SECRET_OPTION}$`, "i");

export function redactStrings<T>(value: T): T {
  if (typeof value === "string") return redactCommandLine(value) as T;
  if (Array.isArray(value))
    return value.map((item, index) =>
      typeof item === "string" &&
      index > 0 &&
      SECRET_FLAG.test(value[index - 1]) &&
      !item.startsWith("-")
        ? "***"
        : redactStrings(item),
    ) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactStrings(item)]),
    ) as T;
  return value;
}

export function redactCommandLine(text: string): string {
  let result = text;
  for (const form of knownForms) result = result.replaceAll(form, "***");
  for (const [pattern, replacement] of RULES) result = result.replace(pattern, replacement);
  return result;
}
