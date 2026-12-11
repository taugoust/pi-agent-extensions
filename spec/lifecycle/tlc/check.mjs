#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  cpSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { analyze, matchExpected, parseDot } from "./graph.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const option = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? fallback : process.argv[at + 1];
};
const out = resolve(option("--out", mkdtempSync(join(tmpdir(), "lifecycle-tlc-"))));
mkdirSync(out, { recursive: true });
const deadline = Date.now() + Number(option("--timeout", "300")) * 1000;
const report = { semantics: "AG EF_user strictClean", checks: [], sources: {}, native: "tlx -tlc" };
const source = join(out, "source");
cpSync(root, source, {
  recursive: true,
  filter: (p) => p === root || p === here || p.endsWith(".qnt"),
});
for (const dir of [root, here]) {
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".qnt"))) {
    const path = join(dir, file);
    report.sources[path.slice(root.length + 1)] = createHash("sha256")
      .update(readFileSync(path))
      .digest("hex");
  }
}

// A timeout kills the process group, including an Apalache compiler server or Java child.
// A successful exit without the checker's explicit completion marker is still a failure.
async function run(command, args, label, timeout = 30000) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Lifecycle checker exceeded its total deadline");
  return await new Promise((resolveRun, reject) => {
    const logPath = join(out, `${label}.log`);
    // Quint exits immediately after stdout.write. A pipe can truncate its TLA+ output.
    const fd = openSync(logPath, "w");
    const child = spawn(command, args, { cwd: out, detached: true, stdio: ["ignore", fd, fd] });
    closeSync(fd);
    const timer = setTimeout(
      () => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          /* Already exited. */
        }
        reject(new Error(`${label} timed out`));
      },
      Math.min(timeout, remaining),
    );
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      const output = readFileSync(logPath, "utf8");
      if (signal) reject(new Error(`${label} ended with ${signal}`));
      else resolveRun({ status, output });
    });
  });
}

function complete(result, label) {
  if (result.status !== 0 || !result.output.includes("Model checking completed. No error"))
    throw new Error(`${label} did not complete successfully. See ${out}/${label}.log`);
  const count = result.output.match(/([\d,]+) distinct states found/);
  if (!count) throw new Error(`${label} omitted its complete state count`);
  return Number(count[1].replaceAll(",", ""));
}

function record(name, evidence) {
  report.checks.push({ name, ...evidence });
  console.log(`ok ${name} ${JSON.stringify(evidence)}`);
}

const temporal = String.raw`
RecoveryVars == <<s, pc, last, actor, fence, batch, notice, deliveryBit, recovering, reported>>
GraphView == [clean |-> strictClean, controls |-> controls,
              actor |-> actor, last |-> last, pc |-> pc,
              intent |-> s.goal.intent # NoIntent,
              trapClass |-> IF s.up /\ s.epoch = 1 /\ s.goal.status = GoalPaused
                  /\ s.goal.recorded = 0 /\ s.goal.intent = LaunchIntent(1)
                  /\ s.goal.intentEpoch = 1 /\ DOMAIN s.attempts = {} /\ pc = 2
                THEN "unallocated-intent" ELSE "unclassified-trap",
              raw |-> ToString(RecoveryVars)]
RecoveryNext == setup \/ user
RecoverySpec == q_init /\ [][RecoveryNext]_RecoveryVars
                /\ WF_RecoveryVars(setup) /\ WF_RecoveryVars(user)
RecoveryTerminates == <>[]strictClean
NoticeNext == setup \/ internalWake \/ sendNotice
NoticeSpec == q_init /\ [][NoticeNext]_RecoveryVars
              /\ WF_RecoveryVars(setup) /\ WF_RecoveryVars(internalWake)
              /\ SF_RecoveryVars(sendNotice)
SettledQuiescence == <>[][UNCHANGED deliveryBit]_RecoveryVars
`;

function config(slice, reference, plant, mode = "graph") {
  const spec =
    mode === "graph"
      ? "INIT q_init\nNEXT q_step"
      : `SPECIFICATION ${mode === "recovery" ? "RecoverySpec" : "NoticeSpec"}\nPROPERTY ${
          mode === "recovery" ? "RecoveryTerminates" : "SettledQuiescence"
        }`;
  return (
    `${spec}\nCHECK_DEADLOCK FALSE\nVIEW GraphView\nCONSTANTS\n` +
    `SLICE = ${slice}\nREFERENCE = ${reference ? "TRUE" : "FALSE"}\nPLANT = "${plant}"\n`
  );
}

async function check(slice, reference, plant = "", mode = "graph", oracle = false) {
  const label = `${reference ? "reference" : "main"}-${slice}-${plant || "base"}-${mode}`;
  const cfg = join(out, `${label}.cfg`);
  writeFileSync(cfg, config(slice, reference, plant, mode));
  const graphPath = join(out, label);
  const args = [
    "check",
    "finite.tla",
    "-config",
    cfg,
    "-tlc",
    "-workers",
    "1",
    "-maxmem",
    "256",
    "-spill",
    "off",
    "-view",
    "-dumpTrace",
    "json",
    `${graphPath}.trace.json`,
  ];
  if (mode === "graph") args.push("-dump", "dot,actionlabels", graphPath);
  const result = await run("tlx", args, label);
  if (mode !== "graph") {
    const property = mode === "recovery" ? "RecoveryTerminates" : "SettledQuiescence";
    if (result.status === 0) complete(result, label);
    else if (
      !result.output.includes(`Temporal property ${property} was violated`) ||
      !result.output.includes(property)
    )
      throw new Error(`${label} failed without the expected temporal counterexample`);
    const jar = process.env.TLA2TOOLS_JAR;
    if (!jar) throw new Error("TLA2TOOLS_JAR is required for the Java TLC oracle");
    const java = await run(
      "java",
      [
        "-Xmx512m",
        "-cp",
        [jar, process.env.CLASSPATH].filter(Boolean).join(":"),
        "tlc2.TLC",
        "-workers",
        "1",
        "-config",
        cfg,
        "finite.tla",
      ],
      `${label}-oracle`,
    );
    if (java.status === 0) complete(java, `${label}-oracle`);
    else if (!java.output.includes("Temporal properties were violated"))
      throw new Error(`${label} Java TLC oracle failed without a temporal counterexample`);
    if ((java.status === 0) !== (result.status === 0))
      throw new Error(`${label} temporal verdict differs from Java TLC`);
    return { violated: result.status !== 0, label };
  }
  const count = complete(result, label);
  const graph = parseDot(readFileSync(`${graphPath}.dot`, "utf8"));
  const analysis = analyze(graph);
  if (count !== analysis.states) throw new Error(`${label} exported an incomplete graph`);
  if (oracle) {
    const jar = process.env.TLA2TOOLS_JAR;
    if (!jar) throw new Error("TLA2TOOLS_JAR is required for the Java TLC oracle");
    const javaArgs = [
      "-Xmx512m",
      "-cp",
      [jar, process.env.CLASSPATH].filter(Boolean).join(":"),
      "tlc2.TLC",
      "-workers",
      "1",
      "-config",
      cfg,
      "-view",
      "-dump",
      "dot,actionlabels",
      `${graphPath}-oracle`,
      "finite.tla",
    ];
    const java = await run("java", javaArgs, `${label}-oracle`);
    const javaCount = complete(java, `${label}-oracle`);
    const javaGraph = parseDot(readFileSync(`${graphPath}-oracle.dot`, "utf8"));
    const javaAnalysis = analyze(javaGraph);
    // Fingerprint IDs differ across engines. Compare the complete labelled edge multiset
    // and state multiset after ALIAS, as well as counts and fixed-point verdicts.
    const signatures = (g) => {
      const sig = (id) => JSON.stringify(g.nodes.get(id));
      return {
        nodes: [...g.nodes.keys()].map(sig).sort(),
        edges: g.edges.map(([a, b]) => `${sig(a)} -> ${sig(b)}`).sort(),
      };
    };
    if (
      count !== javaCount ||
      JSON.stringify(signatures(graph)) !== JSON.stringify(signatures(javaGraph)) ||
      analysis.traps.length !== javaAnalysis.traps.length
    )
      throw new Error(`${label} differs from the Java TLC graph oracle`);
  }
  return { graph, analysis, label };
}

try {
  const tests = readdirSync(here)
    .filter((f) => f.endsWith(".test.mjs"))
    .map((f) => join(here, f));
  if (!tests.length) throw new Error("Lifecycle checker tests are missing");
  const tested = await run(
    "node",
    ["--experimental-transform-types", "--test", ...tests],
    "checker-tests",
  );
  if (tested.status !== 0) throw new Error(`Checker tests failed. See ${out}/checker-tests.log`);
  const product = await run(
    "node",
    ["--experimental-transform-types", join(here, "product-conformance.mjs")],
    "product-conformance",
  );
  if (product.status !== 0) throw new Error("Product correspondence probes failed");
  report.productFacts = JSON.parse(
    product.output.slice(product.output.indexOf("{"), product.output.lastIndexOf("}") + 1),
  );
  if (
    Object.keys(report.productFacts).length !== 13 ||
    Object.values(report.productFacts).some((value) => value !== true)
  )
    throw new Error(
      "Current-main lifecycle facts changed. Update the envelope and expected classes",
    );
  const compiled = await run(
    "quint",
    ["compile", join(source, "tlc/finite.qnt"), "--target", "tlaplus", "--verbosity", "0"],
    "compile",
    120000,
  );
  const start = compiled.output.indexOf("-------------------------------- MODULE finite");
  const end = [...compiled.output.matchAll(/^=+$/gm)].at(-1)?.index ?? -1;
  if (compiled.status !== 0 || start < 0 || end < start)
    throw new Error(`Quint TLA+ compilation failed. See ${out}/compile.log`);
  writeFileSync(
    join(out, "finite.tla"),
    compiled.output.slice(start, end) +
      temporal +
      "\n=============================================================================\n",
  );
  const expected = JSON.parse(readFileSync(join(here, "expected.json"), "utf8"));
  const mainClasses = new Set();
  const mainEvidence = [];
  for (const reference of [false, true]) {
    for (let slice = 0; slice < 10; slice++) {
      const { graph, analysis, label } = await check(slice, reference, "", "graph", true);
      const traps = analysis.traps.map((id) => ({
        class: graph.nodes.get(id).trapClass,
        trace: analysis.trace(id),
      }));
      const denied = analysis.denied.map((id) => ({
        class:
          slice === 1 ? "receipt-resume" : slice === 2 ? "stale-batch-reap" : "unknown-control",
        trace: analysis.trace(id),
      }));
      const classes = new Set([...traps, ...denied].map((x) => x.class));
      if (reference) matchExpected(classes, []);
      else {
        for (const key of classes) mainClasses.add(key);
        mainEvidence.push(...traps, ...denied);
      }
      const minimal = [...classes].map(
        (key) =>
          [...traps, ...denied]
            .filter((x) => x.class === key)
            .sort((a, b) => a.trace.length - b.trace.length)[0],
      );
      record(label, {
        states: analysis.states,
        edges: analysis.edges,
        traps: analysis.traps.length,
        denied: analysis.denied.length,
        minimal,
      });
      const live = await check(slice, reference, "", "recovery");
      if (live.violated !== (!reference && [0, 3, 7, 9].includes(slice)))
        throw new Error(`${live.label} changed its fair recovery verdict`);
      record(live.label, { violated: live.violated });
    }
  }
  const quietMain = await check(3, false, "", "notice");
  const quietReference = await check(3, true, "", "notice");
  if (!quietMain.violated || quietReference.violated)
    throw new Error("Quiescence baseline changed");
  const terminal = await check(8, true, "", "notice");
  if (terminal.violated) throw new Error("A final notice followed by stuttering is not a storm");
  record("terminal-notice-then-stutter", { violated: terminal.violated });
  mainClasses.add("same-content-notifications");
  matchExpected(
    mainClasses,
    expected.map((x) => x.class),
  );
  for (const item of expected.filter((x) => x.trace)) {
    const minimal = mainEvidence
      .filter((x) => x.class === item.class)
      .sort((a, b) => a.trace.length - b.trace.length)[0];
    if (JSON.stringify(minimal?.trace) !== JSON.stringify(item.trace))
      throw new Error(`Expected minimal trace changed for ${item.class}`);
  }
  record("main-expected-classes", { classes: [...mainClasses] });
  for (const [plant, slice, mode] of [
    ["receipt", 1, "graph"],
    ["batch", 2, "graph"],
    ["start-intent", 0, "graph"],
    ["notifications", 3, "notice"],
    ["retention-release", 4, "graph"],
    ["retention-report", 4, "graph"],
  ]) {
    const result = await check(slice, true, plant, mode);
    const caught =
      mode === "notice"
        ? result.violated
        : result.analysis.traps.length > 0 || result.analysis.denied.length > 0;
    if (!caught) throw new Error(`Semantic plant ${plant} escaped`);
    record(`plant-${plant}`, {
      caught,
      trace:
        mode === "graph"
          ? result.analysis.trace(result.analysis.traps[0] ?? result.analysis.denied[0])
          : result.label,
    });
  }
  report.ok = true;
} catch (error) {
  report.ok = false;
  report.error = error.message;
  console.error(error.message);
  process.exitCode = 1;
} finally {
  writeFileSync(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Lifecycle evidence ${out}`);
}
