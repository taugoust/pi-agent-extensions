// Preloaded into the real runner.mjs by the differential test (node --import).
//
// When the test arms it, the runner stops right before it writes its result, until the test
// releases it. That is the window between "the command exited" and "the runner published",
// where a cancel request can arrive (B6).
//
//   CTL/arm-<id>       the test armed the hold for this job
//   CTL/held-<id>      the runner is holding
//   CTL/release-<id>   a FIFO. Writing to it releases the runner
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";

const fs = createRequire(import.meta.url)("node:fs");
const ctl = process.env.DIFF_CTL;
const readFileSync = fs.readFileSync;
const writeFileSync = fs.writeFileSync;

fs.writeFileSync = function (path, ...rest) {
  if (ctl && typeof path === "string" && basename(path).startsWith("result.json.candidate-")) {
    const dir = dirname(path);
    const id = basename(dir);
    const arm = join(ctl, `arm-${id}`);
    // Only a runner whose command ran publishes after process.json exists.
    if (fs.existsSync(join(dir, "process.json")) && fs.existsSync(arm)) {
      fs.rmSync(arm, { force: true });
      writeFileSync(join(ctl, `held-${id}`), String(process.pid));
      readFileSync(join(ctl, `release-${id}`));
    }
  }
  return writeFileSync.call(this, path, ...rest);
};
syncBuiltinESMExports();
