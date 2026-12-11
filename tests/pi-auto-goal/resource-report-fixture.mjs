// Captured by the real Nix-adapter -> TS-consumer DOS-farm contract gate.
// This schema fixture uses the explicit Go mock and is never absence evidence.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
export function generatedResourceReportFixture() {
  const encoded = readFileSync(
    new URL("./fixtures/resource-report-wrapped.generated.base64", import.meta.url),
    "utf8",
  );
  const bytes = Buffer.from(encoded.replace(/\s/g, ""), "base64");
  const digest = "eedb4ebbac0c7e3baff685d65d0649ab7b760ca3c4236bbf45cf0fbefe15c514";
  if (createHash("sha256").update(bytes).digest("hex") !== digest)
    throw Error("Captured Nix fixture bytes changed");
  const bundle = JSON.parse(bytes.toString("utf8"));
  const expected = bundle.expected;
  for (const name of ["record", "manifest", "launcher"]) {
    expected[name].bytes = Buffer.from(expected[name].bytes, "base64");
  }
  expected.inspected = bundle.inspected;
  return { expected, value: bundle.report };
}
