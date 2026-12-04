// Preloaded into the real runner.mjs by the differential test (node --import).
//
// When the test arms it, the runner stops in its close handler right before it reads
// cancel-requested, until the test releases it. That is the window between "the command
// exited" and "the runner published", where a cancel request can arrive (B6).
//
//   CTL/arm-<id>       the test armed the hold for this job
//   CTL/held-<id>      the runner is holding
//   CTL/release-<id>   a FIFO. Writing to it releases the runner
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";

const fs = createRequire(import.meta.url)("node:fs");
const ctl = process.env.DIFF_CTL;
const readFileSync = fs.readFileSync;

fs.readFileSync = function (path, ...rest) {
  if (ctl && typeof path === "string" && path.endsWith("/cancel-requested")) {
    const dir = dirname(path);
    const id = basename(dir);
    const arm = join(ctl, `arm-${id}`);
    // Only the close handler reads the marker after process.json exists.
    if (fs.existsSync(join(dir, "process.json")) && fs.existsSync(arm)) {
      fs.rmSync(arm, { force: true });
      fs.writeFileSync(join(ctl, `held-${id}`), String(process.pid));
      readFileSync(join(ctl, `release-${id}`));
    }
  }
  return readFileSync.call(this, path, ...rest);
};
syncBuiltinESMExports();
