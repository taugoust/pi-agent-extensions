import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";

// The backend imports sibling modules with .js specifiers. Map them to the .ts sources.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (specifier.endsWith(".js") && (specifier.startsWith(".") || specifier.startsWith("/")))
        return next(specifier.slice(0, -3) + ".ts", context);
      throw error;
    }
  },
});

const { executeAgentSHFetch } = await import("./backend.ts");

// Fakes the supervised curl command. It writes the metadata line that the command prints on
// stderr, after the token the command generated.
function fakeApi(curlStatus: number, curlError: string) {
  return {
    toSupervisorPath: (path: string) => path,
    async exec(request: { command: string }) {
      const token = /__PI_FETCH_[0-9a-f]+__/.exec(request.command)![0];
      const b64 = (text: string) => Buffer.from(text).toString("base64");
      const metadata = [
        curlStatus,
        0,
        0,
        0,
        b64("http://localhost:8080/"),
        "",
        b64(curlError),
      ].join("\t");
      return { stdout: "", stderr: `\n${token}${metadata}\n`, exitCode: curlStatus };
    },
  };
}

const request = {
  url: "http://localhost:8080/",
  method: "GET",
  timeoutMs: 5000,
  maxBodyBytes: 1024,
  toolCallId: "call-1",
};

test("a failed curl reports its cause, not a header parse error", async () => {
  const curlError =
    "curl: (7) Failed to connect to localhost port 8080 after 0 ms: Operation not permitted";
  const error = await executeAgentSHFetch(fakeApi(7, curlError), request).then(
    () => assert.fail("fetch should fail"),
    (caught: Error) => caught,
  );
  assert.ok(!error.message.includes("no parseable HTTP response headers"), error.message);
  assert.ok(error.message.includes("code 7"), error.message);
  assert.ok(error.message.includes("Operation not permitted"), error.message);
});

test("a denied HTTPS connect is named as the denial, not a metadata mismatch", async () => {
  // The proxy's CONNECT answer is 200 in the dumped headers, but the request never got a final
  // response, so the reported status is 0. Before the fix this surfaced as a mismatch.
  const api = {
    toSupervisorPath: (path: string) => path,
    async exec(command: { command: string }) {
      const token = /__PI_FETCH_[0-9a-f]+__/.exec(command.command)![0];
      const b64 = (text: string) => Buffer.from(text).toString("base64");
      const headers = "HTTP/1.1 200 Connection established\n\n";
      const metadata = [35, 0, 0, headers.length, b64("https://buildbot.example/"), b64(headers)]
        .concat(b64("curl: (35) TLS connect error"))
        .join("\t");
      return {
        stdout: "",
        stderr: `\n${token}${metadata}\n`,
        exitCode: 35,
        exec_response: {
          guidance: {
            blocked: true,
            blocked_operation: "connect",
            blocked_target: "buildbot.example:443",
            policy_rule: "allow-nix-caches",
          },
        },
      };
    },
  };
  const error = await executeAgentSHFetch(api, {
    ...request,
    url: "https://buildbot.example/",
  }).then(
    () => assert.fail("fetch should fail"),
    (caught: Error) => caught,
  );
  assert.ok(error.message.includes("AgentSH denied: Connect over HTTPS: buildbot.example"));
  assert.ok(!error.message.includes("did not match"), error.message);
});
