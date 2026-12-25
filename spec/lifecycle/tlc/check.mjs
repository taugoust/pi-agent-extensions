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
import {
  analyze,
  completedCount,
  frozenWitness,
  graphSignatures,
  matchExpected,
  noticeLasso,
  parseDotFile,
} from "./graph.mjs";
import { parseDot as parseStringOracle } from "./graph-string-oracle.mjs";
import { engineSecondsFor, tierPlan } from "./tiers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const option = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? fallback : process.argv[at + 1];
};
const out = resolve(option("--out", undefined) ?? mkdtempSync(join(tmpdir(), "lifecycle-tlc-")));
mkdirSync(out, { recursive: true });
const plan = tierPlan(option("--tier", "regular"));
const started = Date.now();
const deadline = started + Number(option("--timeout", String(plan.deadlineSeconds))) * 1000;
const report = {
  semantics: "AG EF_user strictClean",
  coverage: plan,
  checks: [],
  sources: {},
  native: "tlx -tlc",
};
const source = join(out, "source");
cpSync(root, source, {
  recursive: true,
  filter: (p) => p === root || p === here || p.endsWith(".qnt"),
});
function inputHashes() {
  const hashes = {};
  for (const dir of [root, here]) {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".qnt") || (dir === here && /\.(mjs|json)$/.test(f)))
      .sort();
    for (const file of files) {
      const path = join(dir, file);
      hashes[path.slice(root.length + 1)] = createHash("sha256")
        .update(readFileSync(path))
        .digest("hex");
    }
  }
  return hashes;
}
report.sources = inputHashes();

// A timeout kills the process group, including an Apalache compiler server or Java child.
// A successful exit without the checker's explicit completion marker is still a failure.
async function run(command, args, label, timeout = 30000, extraEnv = {}) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Lifecycle checker exceeded its total deadline");
  return await new Promise((resolveRun, reject) => {
    const logPath = join(out, `${label}.log`);
    // Quint exits immediately after stdout.write. A pipe can truncate its TLA+ output.
    const fd = openSync(logPath, "w");
    const child = spawn(command, args, {
      cwd: out,
      detached: true,
      stdio: ["ignore", fd, fd],
      env: { ...process.env, ...extraEnv },
    });
    closeSync(fd);
    const timer = setTimeout(
      () => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          /* Already exited. */
        }
        reject(new Error(`${label} timed out:\n${readFileSync(logPath, "utf8")}`));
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
  try {
    return completedCount(result);
  } catch (error) {
    throw new Error(`${label}. ${error.message}. See ${out}/${label}.log`);
  }
}

function record(name, evidence) {
  report.checks.push({ name, ...evidence });
  console.log(`ok ${name} ${JSON.stringify(evidence)}`);
}

const temporal = String.raw`
RecoveryVars == m
GraphView == [clean |-> strictClean, controls |-> controls, coverage |-> coverage,
              actor |-> actor, last |-> last, pc |-> pc,
              intent |-> s.goal.intent # NoIntent, hung |-> hungLive,
              watchHung |-> hungWatchLive,
              pending |-> Cardinality(DOMAIN m.rpc),
              responseRank |-> responseRank, continuation |-> continuation,
              seedTrace |-> ToString(seedTrace),
              trapClass |-> IF unresponsiveDescendant THEN "owner-and-descendant-hung"
                ELSE IF pendingDescendant THEN "pending-descendant-control"
                ELSE IF hungLive THEN "hung-live-worker"
                ELSE IF terminalGoalOrphan THEN "terminal-goal-orphan-watch"
                ELSE IF hungWatchLive THEN "unclassified-watch-trap"
                ELSE IF s.up /\ s.epoch = 1 /\ s.goal.status = GoalPaused
                  /\ s.goal.recorded = 0 /\ s.goal.intent = LaunchIntent(1)
                  /\ s.goal.intentEpoch = 1 /\ DOMAIN s.attempts = {} /\ pc = 2
                THEN "unallocated-intent" ELSE "unclassified-trap",
              raw |-> m]
RpcSpec == q_init /\ [][q_step]_m /\ (\A id \in RPC_IDS: WF_m(handleRpc(id)))
RpcProgress == \A id \in RPC_IDS:
  []((id \in DOMAIN m.rpc) => <>((id \notin DOMAIN m.rpc) \/ (id \in m.hung)))
WatchSpec == q_init /\ [][q_step]_m
  /\ (\A id \in RPC_IDS: WF_m(handleRpc(id)))
  /\ (\A j \in WATCH_IDS: WF_m(watchResponse(j)))
  /\ (\A j \in WATCH_IDS: WF_m(watchSupervisor(j)))
  /\ (\A j \in WATCH_IDS: WF_m(idleRunnerExit(j)))
WatchProgress == \A j \in WATCH_IDS:
  /\ (\A old \in {FALSE, TRUE}:
    []((j \in m.watchStop /\ activeWatch(m, j) /\ j \in m.runnerAlive
        /\ (j \in m.runnerGeneration) = old) =>
      <>(j \in m.watchStopped \/ j \in m.watchHung \/ j \notin m.runnerAlive
        \/ (j \in m.runnerGeneration) # old \/ ~watchOwnerResponsive(m, j))))
  /\ (\A old \in {FALSE, TRUE}:
    []((j \in m.watchStop /\ activeWatch(m, j) /\ j \notin m.runnerAlive
        /\ j \in m.runnerCancelled /\ watchOwnerResponsive(m, j)
        /\ (j \in m.runnerGeneration) = old) =>
      <>((j \in m.runnerGeneration) # old \/ ~activeWatch(m, j)
        \/ ~watchOwnerResponsive(m, j))))
  /\ []((j \in m.runnerAlive /\ ~activeWatch(m, j)) =>
    <>(j \notin m.runnerAlive \/ j \in m.watchHung))
NoticeNext == setup \/ internalWake \/ sendNotice
NoticeSpec == q_init /\ [][NoticeNext]_m
              /\ WF_m(setup) /\ WF_m(internalWake) /\ SF_m(sendNotice)
SettledQuiescence == <>[][UNCHANGED m.deliveryBit]_m
`;

function config(slice, reference, plant, mode = "graph") {
  const specName = mode === "rpc" ? "RpcSpec" : mode === "watch" ? "WatchSpec" : "NoticeSpec";
  const property =
    mode === "rpc" ? "RpcProgress" : mode === "watch" ? "WatchProgress" : "SettledQuiescence";
  const spec =
    mode === "graph"
      ? "INIT q_init\nNEXT q_step"
      : `SPECIFICATION ${specName}\nPROPERTY ${property}`;
  return (
    `${spec}\nCHECK_DEADLOCK FALSE\nINVARIANT rpcTargets\nINVARIANT watchTargets\n` +
    `INVARIANT seedValid\nVIEW GraphView\nCONSTANTS\n` +
    `SLICE = ${slice}\nREFERENCE = ${reference ? "TRUE" : "FALSE"}\nPLANT = "${plant}"\n`
  );
}

async function readGraph(path, label) {
  const graph = await parseDotFile(path, { hashRaw: true });
  const analysis = analyze(graph);
  const signatures = graphSignatures(graph);
  if (plan.tier === "regular") {
    const original = parseStringOracle(readFileSync(path, "utf8"));
    for (const node of original.nodes.values())
      node.raw = createHash("sha256").update(node.raw).digest("hex");
    const previous = analyze(original);
    if (
      JSON.stringify(signatures) !== JSON.stringify(graphSignatures(original)) ||
      JSON.stringify(graph.initial) !== JSON.stringify(original.initial)
    )
      throw new Error(`${label} streaming/string graph signatures differ`);
    for (const [id, node] of graph.nodes) {
      if (
        JSON.stringify(node) !== JSON.stringify(original.nodes.get(id)) ||
        analysis.good.has(id) !== previous.good.has(id) ||
        analysis.witness.get(id) !== previous.witness.get(id) ||
        JSON.stringify(analysis.trace(id)) !== JSON.stringify(previous.trace(id))
      )
        throw new Error(`${label} streaming/string observation, verdict or trace differs`);
    }
    if (
      JSON.stringify(analysis.traps) !== JSON.stringify(previous.traps) ||
      JSON.stringify(analysis.denied) !== JSON.stringify(previous.denied) ||
      analysis.responseEdges !== previous.responseEdges ||
      analysis.normalizedStates !== previous.normalizedStates
    )
      throw new Error(`${label} streaming/string recovery analyses differ`);
    record(`${label}-parser-equivalence`, signatures);
  }
  return { graph, analysis, signatures };
}

let activeEnginePairs = 0;
async function check(...args) {
  if (activeEnginePairs >= plan.maxConcurrentEnginePairs)
    throw new Error("Lifecycle engine-pair concurrency limit exceeded");
  activeEnginePairs++;
  report.maxObservedEnginePairs = Math.max(report.maxObservedEnginePairs ?? 0, activeEnginePairs);
  try {
    return await checkPair(...args);
  } finally {
    activeEnginePairs--;
  }
}

async function checkPair(slice, reference, plant = "", mode = "graph", oracle = false) {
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
    "4",
    "-maxmem",
    "1024",
    "-spill",
    "off",
    "-view",
    "-dumpTrace",
    "json",
    `${graphPath}.trace.json`,
  ];
  if (mode === "graph") args.push("-dump", "dot,actionlabels", graphPath);
  const needsOracle = mode !== "graph" || oracle;
  const jar = process.env.TLA2TOOLS_JAR;
  if (needsOracle && !jar) throw new Error("TLA2TOOLS_JAR is required for Java TLC");
  const javaArgs = [
    "-Xmx1024m",
    "-XX:+UseParallelGC",
    "-cp",
    [jar, process.env.CLASSPATH].filter(Boolean).join(":"),
    "tlc2.TLC",
    "-workers",
    "4",
    "-config",
    cfg,
  ];
  if (mode === "graph") javaArgs.push("-view", "-dump", "dot,actionlabels", `${graphPath}-oracle`);
  javaArgs.push("finite.tla");
  // The engines are independent. Bound each child separately and compare only completed runs.
  const engineTimeout = engineSecondsFor(plan.tier, slice, mode) * 1000;
  // Concurrent native compilers must not publish into the same mutable JIT cache.
  const cache = join(process.env.TLX_CACHE ?? join(out, "tlx-cache"), plant ? "plants" : "base");
  mkdirSync(cache, { recursive: true });
  const pair = await Promise.allSettled([
    run("tlx", args, label, engineTimeout, { TLX_CACHE: cache }),
    needsOracle
      ? run("java", javaArgs, `${label}-oracle`, engineTimeout)
      : Promise.resolve(undefined),
  ]);
  const failures = pair.filter((entry) => entry.status === "rejected");
  if (failures.length) throw new Error(failures.map((entry) => entry.reason.message).join("\n"));
  const [result, java] = pair.map((entry) => entry.value);
  if (mode !== "graph") {
    const property =
      mode === "rpc" ? "RpcProgress" : mode === "watch" ? "WatchProgress" : "SettledQuiescence";
    if (result.status === 0) complete(result, label);
    else if (
      !result.output.includes(`Temporal property ${property} was violated`) ||
      !result.output.includes(property)
    )
      throw new Error(`${label} failed without the expected temporal counterexample`);
    if (java.status === 0) complete(java, `${label}-oracle`);
    else if (!java.output.includes("Temporal properties were violated"))
      throw new Error(`${label} Java TLC oracle failed without a temporal counterexample`);
    if ((java.status === 0) !== (result.status === 0))
      throw new Error(`${label} temporal verdict differs from Java TLC`);
    const lasso =
      mode === "notice" && result.status !== 0
        ? noticeLasso(JSON.parse(readFileSync(`${graphPath}.trace.json`, "utf8")))
        : undefined;
    return { violated: result.status !== 0, label, lasso };
  }
  const count = complete(result, label);
  const { graph, analysis, signatures } = await readGraph(`${graphPath}.dot`, label);
  if (![...graph.nodes.values()].some((node) => node.coverage))
    throw new Error(`${label} did not reach its declared semantic coverage boundary`);
  if (count !== analysis.states) throw new Error(`${label} exported an incomplete graph`);
  if (oracle) {
    const javaCount = complete(java, `${label}-oracle`);
    const compared = await readGraph(`${graphPath}-oracle.dot`, `${label}-oracle`);
    // Fingerprint IDs differ. Fold every complete node and edge, preserving multiplicity.
    if (
      count !== javaCount ||
      JSON.stringify(signatures) !== JSON.stringify(compared.signatures) ||
      analysis.traps.length !== compared.analysis.traps.length ||
      analysis.denied.length !== compared.analysis.denied.length ||
      analysis.responseEdges !== compared.analysis.responseEdges ||
      analysis.normalizedStates !== compared.analysis.normalizedStates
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
    60000,
  );
  if (tested.status !== 0)
    throw new Error(`Checker tests failed:\n${tested.output}\nSee ${out}/checker-tests.log`);
  const product = await run(
    "node",
    ["--experimental-transform-types", join(here, "product-conformance.mjs")],
    "product-conformance",
  );
  if (product.status !== 0) throw new Error("Product correspondence probes failed");
  report.productFacts = JSON.parse(
    product.output.slice(product.output.indexOf("{"), product.output.lastIndexOf("}") + 1),
  );
  const expectedFacts = JSON.parse(readFileSync(join(here, "product-facts.json"), "utf8"));
  const { pendingDescendantTrace, hungWatchTrace, ...booleanFacts } = report.productFacts;
  const entries = (facts) => Object.entries(facts).sort(([a], [b]) => a.localeCompare(b));
  if (JSON.stringify(entries(booleanFacts)) !== JSON.stringify(entries(expectedFacts)))
    throw new Error(
      "Current-main lifecycle facts changed. Update the envelope and expected classes",
    );
  const expectedTrace = JSON.parse(readFileSync(join(here, "pending-trace.json"), "utf8"));
  const actualTrace = pendingDescendantTrace?.map((step) => [
    step.accepted,
    step.borrower,
    step.borrowerReaped,
    step.goal,
    step.ownerProcessAlive,
  ]);
  if (JSON.stringify(actualTrace) !== JSON.stringify(expectedTrace))
    throw new Error("Current-main pending-descendant control trace changed");
  const watchKeys = [
    "replacementIdChanged",
    "ownershipVerified",
    "launches",
    "shutdownCalls",
    "workerAlive",
    "workerExited",
    "runnerRecordExists",
    "ownerCancelStatus",
    "watchOffsetBefore",
    "watchOffsetAfter",
    "unreadBytesPreserved",
    "stopMarkerRemains",
    "tombstonePublished",
    "deadJobCleanup",
    "goalStatus",
    "resumeDispatches",
    "successorAllocated",
    "previousAttempt",
    "nextAttempt",
    "childIdentityChanged",
    "sessionFilePreserved",
    "inheritedOwnerVerified",
    "workerLaunches",
  ];
  const watchTrace = hungWatchTrace?.map((step) => [
    step.accepted,
    step.runnerAlive,
    step.watchStatus,
    Object.fromEntries(watchKeys.filter((key) => key in step).map((key) => [key, step[key]])),
  ]);
  const expectedWatchTrace = JSON.parse(readFileSync(join(here, "watch-trace.json"), "utf8"));
  if (JSON.stringify(watchTrace) !== JSON.stringify(expectedWatchTrace))
    throw new Error("Current-main watch supervisor/orphan trace changed");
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
  const checkPlants = async (entries) => {
    for (const [plant, slice, mode] of entries) {
      const result = await check(slice, true, plant, mode, mode === "graph");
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
            : result.lasso,
      });
    }
  };
  const checkBase = async () => {
    const mainClasses = new Set();
    const mainEvidence = [];
    for (const reference of [false, true]) {
      for (const slice of plan.slices) {
        const { graph, analysis, label } = await check(slice, reference, "", "graph", true);
        // Inspect every failure, but retain only the same first-shortest trace per class.
        // Keeping a full copied path for every deep trap needlessly multiplies memory.
        const evidence = new Map();
        const observe = (kind, id) => {
          const trace = analysis.trace(id);
          const previous = evidence.get(kind);
          if (!previous || trace.length < previous.trace.length)
            evidence.set(kind, { class: kind, trace });
        };
        for (const id of analysis.traps) observe(graph.nodes.get(id).trapClass, id);
        for (const id of analysis.denied)
          observe(
            slice === 1 ? "receipt-resume" : slice === 2 ? "stale-batch-reap" : "unknown-control",
            id,
          );
        const classes = new Set(evidence.keys());
        const minimal = [...evidence.values()];
        if (!reference) {
          for (const key of classes) mainClasses.add(key);
          for (const item of expected.filter((x) => x.trace && plan.classes.includes(x.class))) {
            const targets = new Set(
              analysis.traps.filter((id) => graph.nodes.get(id).trapClass === item.class),
            );
            const deniedClass =
              slice === 1 ? "receipt-resume" : slice === 2 ? "stale-batch-reap" : "unknown-control";
            if (item.class === deniedClass) for (const id of analysis.denied) targets.add(id);
            mainEvidence.push({ class: item.class, ...frozenWitness(graph, targets, item.trace) });
          }
        }
        record(label, {
          states: analysis.states,
          edges: analysis.edges,
          traps: analysis.traps.length,
          denied: analysis.denied.length,
          minimal,
          responseEdges: analysis.responseEdges,
          normalizedStates: analysis.normalizedStates,
        });
        if (reference) matchExpected(classes, []);
        if ([5, 11, 12].includes(slice)) {
          const watch = await check(slice, reference, "", "watch");
          if (watch.violated) throw new Error(`${watch.label} failed fair watch protocol progress`);
          record(watch.label, { violated: watch.violated });
        }
        if ([1, 5, 7].includes(slice)) {
          if (![...graph.nodes.values()].some((node) => node.pending > 0 && !node.hung))
            throw new Error(`${label} missed already-pending responsive RPC states`);
          const live = await check(slice, reference, "", "rpc");
          if (live.violated) throw new Error(`${live.label} failed per-worker fair RPC progress`);
          record(live.label, { violated: live.violated });
        }
      }
    }
    if (plan.notice) {
      const quietMain = await check(3, false, "", "notice");
      const quietReference = await check(3, true, "", "notice");
      if (quietMain.violated || quietReference.violated)
        throw new Error("Unchanged waiting content must not repeat a notice in either model");
      const terminal = await check(8, true, "", "notice");
      if (terminal.violated)
        throw new Error("A final notice followed by stuttering is not a storm");
      record("terminal-notice-then-stutter", { violated: terminal.violated });
      const suppressed = await check(10, false, "", "notice");
      if (suppressed.violated)
        throw new Error("Active Goal coordinator must suppress terminal notices");
      record("active-goal-notice-suppressed", { violated: suppressed.violated });
      record("main-notification-quiescence", {
        mainViolated: quietMain.violated,
        referenceViolated: quietReference.violated,
      });
    }
    matchExpected(mainClasses, plan.classes);
    for (const item of expected.filter((x) => x.trace && plan.classes.includes(x.class))) {
      const evidence = mainEvidence.filter((x) => x.class === item.class);
      const shortest = Math.min(...evidence.map((x) => x.shortest));
      if (shortest !== item.trace.length || !evidence.some((x) => x.reproducible))
        throw new Error(`Expected minimal trace changed for ${item.class}`);
    }
    record("main-expected-classes", { classes: [...mainClasses] });
  };
  // Two sequential pipelines overlap only small plants with base checks. Large plant
  // graphs wait until both pipelines finish, preserving the total and per-engine budgets.
  const phases = await Promise.allSettled([checkBase(), checkPlants(plan.overlapPlants)]);
  const failures = phases.filter((entry) => entry.status === "rejected");
  if (failures.length) throw new Error(failures.map((entry) => entry.reason.message).join("\n"));
  await checkPlants(plan.plants.filter((entry) => !plan.overlapPlants.includes(entry)));
  if (JSON.stringify(inputHashes()) !== JSON.stringify(report.sources))
    throw new Error("Lifecycle checker inputs changed while checking. Rerun a stable snapshot");
  if (Date.now() > deadline) throw new Error("Lifecycle checker exceeded its total deadline");
  report.ok = true;
} catch (error) {
  report.ok = false;
  report.error = error.message;
  console.error(error.message);
  process.exitCode = 1;
} finally {
  report.elapsedMilliseconds = Date.now() - started;
  writeFileSync(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Lifecycle evidence ${out}`);
}
