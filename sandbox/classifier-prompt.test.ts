import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifierPromptLoader,
  classifierSystemPrompt,
  DEFAULT_CLASSIFIER_ALLOW_EXCEPTIONS_FILE,
  DEFAULT_CLASSIFIER_BLOCK_CATEGORIES_FILE,
  DEFAULT_CLASSIFIER_ENVIRONMENT_FILE,
  DEFAULT_CLASSIFIER_PROMPT_FILE,
} from "./auto-approval-classifier.js";
import { validSandboxPreference } from "./settings.js";

const temp = mkdtempSync(join(tmpdir(), "classifier-prompt-"));
const read = (path: string) => readFileSync(path, "utf8").trim();
const write = (name: string, value: string) => {
  const path = join(temp, name);
  writeFileSync(path, value);
  return path;
};

try {
  const defaults = {
    environment: read(DEFAULT_CLASSIFIER_ENVIRONMENT_FILE),
    blockCategories: read(DEFAULT_CLASSIFIER_BLOCK_CATEGORIES_FILE),
    allowExceptions: read(DEFAULT_CLASSIFIER_ALLOW_EXCEPTIONS_FILE),
  };
  const defaultTemplate = read(DEFAULT_CLASSIFIER_PROMPT_FILE);
  const warnings: string[] = [];
  const defaultPrompt = classifierPromptLoader(
    () => undefined,
    (message) => warnings.push(message),
  )();
  for (const value of Object.values(defaults)) assert.ok(defaultPrompt.includes(value));

  // Each slot can be replaced independently; untouched slots retain shipped contents.
  const environment = write("environment.md", "env-custom-value");
  const blockCategories = write("blocks.md", "blocks-custom-value");
  const partial = classifierPromptLoader(
    () => undefined,
    () => {},
    () => ({ environment, blockCategories }),
  )();
  assert.ok(partial.includes("env-custom-value"));
  assert.ok(partial.includes("blocks-custom-value"));
  assert.ok(partial.includes(defaults.allowExceptions));
  assert.ok(!partial.includes(defaults.environment));
  assert.ok(!partial.includes(defaults.blockCategories));

  const allSlots = classifierPromptLoader(
    () => undefined,
    () => {},
    () => ({
      environment,
      blockCategories,
      allowExceptions: write("exceptions.md", "exceptions-custom-value"),
    }),
  )();
  assert.ok(allSlots.includes("exceptions-custom-value"));
  assert.ok(!allSlots.includes("{{"));

  // A full replacement remains a complete replacement and bypasses slot composition.
  const replacement = write("full.md", "entire-custom-template");
  const full = classifierPromptLoader(
    () => replacement,
    () => {},
    () => ({ environment, blockCategories }),
  )();
  assert.equal(full, classifierSystemPrompt("entire-custom-template"));
  assert.ok(!full.includes("env-custom-value"));

  // Invalid full replacements fall back to the composed default, not a raw template.
  const missing = join(temp, "missing.md");
  const fallbackWarnings: string[] = [];
  const fallback = classifierPromptLoader(
    () => missing,
    (message) => fallbackWarnings.push(message),
  )();
  assert.equal(fallback, defaultPrompt);
  assert.ok(!fallback.includes("{{"));
  assert.equal(fallbackWarnings.length, 1);

  // Invalid slot files fall back independently to their shipped defaults.
  const badSlotWarnings: string[] = [];
  const slotFallback = classifierPromptLoader(
    () => undefined,
    (message) => badSlotWarnings.push(message),
    () => ({ environment: missing }),
  )();
  assert.equal(slotFallback, defaultPrompt);
  assert.equal(badSlotWarnings.length, 1);
  assert.ok(defaultTemplate.length > 0);
  assert.deepEqual(warnings, []);

  const paths = [
    "classifierPromptFile",
    "classifierEnvironmentFile",
    "classifierBlockCategoriesFile",
    "classifierAllowExceptionsFile",
  ];
  for (const field of paths) {
    assert.ok(validSandboxPreference(field, "/tmp/policy.md"));
    assert.ok(validSandboxPreference(field, null));
    assert.ok(!validSandboxPreference(field, " "));
    assert.ok(!validSandboxPreference(field, false));
  }
  assert.equal(validSandboxPreference("classifierEnvironmentFile", "/tmp/environment.md"), true);
  assert.equal(validSandboxPreference("classifierBlockCategoriesFile", "/tmp/blocks.md"), true);
  assert.equal(validSandboxPreference("classifierAllowExceptionsFile", "/tmp/exceptions.md"), true);

  console.log("sandbox classifier prompt checks passed");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
