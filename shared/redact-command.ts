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
const knownTokens = new Set<string>();
let knownForms: string[] = [];
let knownPatterns: Array<{ cores: string[]; pattern: RegExp }> = [];

const BASE64_CHAR = String.raw`(?:[A-Za-z0-9+/_-]|%[0-9A-Fa-f]{2})`;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Unpadded base64 of a token after 0, 1 or 2 bytes, in both alphabets. The bytes before the token
 * share its first characters and the bytes after it share its last one, so those are wildcards.
 */
function alignedBase64Patterns(token: string): Array<{ cores: string[]; pattern: RegExp }> {
  const bytes = Buffer.from(token);
  return [0, 1, 2].flatMap((pad) => {
    const data = Buffer.concat([Buffer.alloc(pad), bytes]);
    const first = Math.ceil((pad * 8) / 6);
    const whole = Math.floor((data.length * 8) / 6);
    return (["base64", "base64url"] as const).map((alphabet) => {
      const text = data.toString(alphabet).replace(/=+$/, "");
      const inner = text.slice(first, whole);
      const encoded = encodeURIComponent(inner);
      const tail = text.length > whole ? `${BASE64_CHAR}(?:=|%3D){0,2}` : "";
      const body = `(?:${escapeRegExp(inner)}|${escapeRegExp(encoded)})`;
      const pattern = new RegExp(`${BASE64_CHAR}{${first}}${body}${tail}`, "g");
      return { cores: [inner, encoded], pattern };
    });
  });
}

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
    knownTokens.add(token);
  }
  knownForms = [...knownSecrets].sort((a, b) => b.length - a.length);
  knownPatterns = [...knownTokens]
    .sort((a, b) => b.length - a.length)
    .flatMap((token) => alignedBase64Patterns(token));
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
  // Authorization headers, credential query values and well-known token formats
  [/\b((?:proxy-)?authorization|cookie)\s*:\s*[^\r\n"']+/gi, "$1: ***"],
  [/([?&](?:access_token|token|key|auth|signature|sig)=)[^&#\s"']+/gi, "$1***"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 ***"],
  [/\b(token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***"],
  [new RegExp(String.raw`\b(?:${TOKEN_FORMATS.join("|")})\b`, "g"), "***"],
];

const SECRET_FLAG = new RegExp(`^${SECRET_OPTION}$`, "i");

/**
 * Replace registered secret values and their known encoded forms with ***. Everything else passes
 * unchanged, so tool output, reports and messages keep their ordinary text.
 */
export function maskKnownSecrets(text: string): string {
  let result = text;
  for (const form of knownForms) result = result.replaceAll(form, "***");
  for (const { cores, pattern } of knownPatterns)
    if (cores.some((core) => result.includes(core))) result = result.replace(pattern, "***");
  return result;
}

/** Apply maskKnownSecrets to every string in a JSON-like value without mutating it. */
export function maskKnownSecretStrings<T>(value: T): T {
  if (typeof value === "string") return maskKnownSecrets(value) as T;
  if (Array.isArray(value)) return value.map(maskKnownSecretStrings) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, maskKnownSecretStrings(item)]),
    ) as T;
  return value;
}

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

/** Mask known secrets and secret-looking command-line arguments for approval and job displays. */
export function redactCommandLine(text: string): string {
  let result = maskKnownSecrets(text);
  for (const [pattern, replacement] of RULES) result = result.replace(pattern, replacement);
  return result;
}
