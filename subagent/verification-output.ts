import type { VerificationGate, VerificationRun } from "../shared/verification-contract.ts";

const object = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const scalar = (v: unknown) =>
  v === null ||
  typeof v === "string" ||
  typeof v === "boolean" ||
  (typeof v === "number" && Number.isFinite(v));

/** Intentionally bounded, local JSON Schema subset; unsupported keywords fail closed. */
export function schemaCheck(
  schema: unknown,
  value: unknown,
  validateOnly = false,
  depth = 0,
): boolean {
  if (depth > 16 || !object(schema)) throw new Error("Invalid or overly nested gate.schema");
  const supported = new Set([
    "type",
    "properties",
    "required",
    "additionalProperties",
    "items",
    "enum",
    "const",
    "minimum",
    "maximum",
    "minItems",
    "maxItems",
    "minLength",
    "maxLength",
    "description",
    "title",
  ]);
  for (const k of Object.keys(schema))
    if (!supported.has(k)) throw new Error(`Unsupported gate.schema keyword: ${k}`);
  if (
    schema.type !== undefined &&
    !["object", "array", "string", "number", "integer", "boolean", "null"].includes(schema.type)
  )
    throw new Error("Invalid gate.schema.type");
  if (schema.properties !== undefined && !object(schema.properties))
    throw new Error("Invalid gate.schema.properties");
  if (
    schema.required !== undefined &&
    (!Array.isArray(schema.required) || schema.required.some((k: unknown) => typeof k !== "string"))
  )
    throw new Error("Invalid gate.schema.required");
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean")
    throw new Error("Invalid gate.schema.additionalProperties");
  if (
    schema.enum !== undefined &&
    (!Array.isArray(schema.enum) ||
      !schema.enum.length ||
      schema.enum.some((v: unknown) => !scalar(v)))
  )
    throw new Error("gate.schema.enum supports nonempty scalar arrays only");
  if (Object.hasOwn(schema, "const") && !scalar(schema.const))
    throw new Error("gate.schema.const supports scalars only");
  for (const k of ["minimum", "maximum", "minItems", "maxItems", "minLength", "maxLength"])
    if (
      schema[k] !== undefined &&
      (typeof schema[k] !== "number" ||
        !Number.isFinite(schema[k]) ||
        (k !== "minimum" && k !== "maximum" && (!Number.isSafeInteger(schema[k]) || schema[k] < 0)))
    )
      throw new Error(`Invalid gate.schema.${k}`);
  for (const nested of Object.values(schema.properties ?? {}))
    schemaCheck(nested, undefined, true, depth + 1);
  if (schema.items !== undefined) schemaCheck(schema.items, undefined, true, depth + 1);
  if (validateOnly) return true;
  const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (
    schema.type &&
    !(
      schema.type === type ||
      (schema.type === "integer" && typeof value === "number" && Number.isInteger(value))
    )
  )
    return false;
  if (
    (schema.enum && !schema.enum.some((v: unknown) => v === value)) ||
    (Object.hasOwn(schema, "const") && schema.const !== value)
  )
    return false;
  if (object(value)) {
    if (schema.required?.some((k: string) => !Object.hasOwn(value, k))) return false;
    if (
      schema.additionalProperties === false &&
      Object.keys(value).some((k) => !Object.hasOwn(schema.properties ?? {}, k))
    )
      return false;
    for (const [k, nested] of Object.entries(schema.properties ?? {}))
      if (Object.hasOwn(value, k) && !schemaCheck(nested, value[k], false, depth + 1)) return false;
  }
  if (Array.isArray(value)) {
    if (
      (schema.minItems !== undefined && value.length < schema.minItems) ||
      (schema.maxItems !== undefined && value.length > schema.maxItems)
    )
      return false;
    if (schema.items && value.some((v) => !schemaCheck(schema.items, v, false, depth + 1)))
      return false;
  }
  if (
    typeof value === "string" &&
    ((schema.minLength !== undefined && [...value].length < schema.minLength) ||
      (schema.maxLength !== undefined && [...value].length > schema.maxLength))
  )
    return false;
  if (
    typeof value === "number" &&
    ((schema.minimum !== undefined && value < schema.minimum) ||
      (schema.maximum !== undefined && value > schema.maximum))
  )
    return false;
  return true;
}

/** Adapted from upstream applyTypedVerifyOutput. Literal streams are never trimmed. */
export function applyTypedVerifyOutput(gate: VerificationGate, run: VerificationRun): void {
  if (run.status !== "passed" || gate.output !== "json") return;
  try {
    if (!run.stdout.trim()) throw new Error('output: "json" command printed nothing on stdout');
    if (run.truncated) throw new Error('output: "json" stdout/stderr was truncated');
    const value = JSON.parse(run.stdout);
    if (gate.schema && !schemaCheck(gate.schema, value))
      throw new Error('output: "json" stdout does not match gate.schema');
    run.structuredOutput = value;
    if (gate.verdict) {
      let actual: unknown = value;
      for (const key of gate.verdict.path)
        actual = object(actual) && Object.hasOwn(actual, key) ? actual[key] : undefined;
      run.businessVerdict = actual === gate.verdict.equals;
      if (!run.businessVerdict)
        throw new Error("Configured business verdict rejected output (command exit remains 0)");
    }
  } catch (e) {
    run.status = "failed";
    run.error = String(e).slice(0, 1024);
  }
}
