import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { step } from "./watch-machine.mjs";

const jobId = /^job-[0-9a-f]{24}$/;
function names(directory) {
  try {
    return fs.readdirSync(directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}
function read(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}
function watches(root, id, owner) {
  const resultPath = path.join(root, "jobs", id, "result.json");
  const found = [];
  // A systemd job's owner cannot transfer through pane adoption. Legacy native pane jobs
  // can change owner, so callers without that guarantee keep the host-wide fallback.
  const owners =
    owner === undefined
      ? names(path.join(root, "watches"))
      : [createHash("sha256").update(owner).digest("hex").slice(0, 32)];
  for (const key of owners) {
    if (!/^[0-9a-f]{32}$/.test(key)) continue;
    const directory = path.join(root, "watches", key);
    for (const name of names(directory)) {
      if (!/^watch-[0-9a-f]{24}\.json$/.test(name)) continue;
      const file = path.join(directory, name);
      const w = read(file);
      const interest = step(w ?? {}, {
        type: "retention-interest",
        resultPath,
        stop: fs.existsSync(file + ".stop"),
      });
      if (interest.needed) found.push({ directory, file, durable: interest.durable });
    }
  }
  return found;
}
export function retainedOutput(root, id) {
  return path.join(root, "watch-output", id);
}
function copyLog(source, target) {
  let input;
  try {
    input = fs.openSync(
      source,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    fs.writeFileSync(target, "", { mode: 0o600 });
    return;
  }
  let output;
  try {
    const stat = fs.fstatSync(input);
    if (!stat.isFile() || stat.uid !== process.getuid?.()) {
      throw new Error("Watched job output is not a same-user regular file");
    }
    output = fs.openSync(target, "wx", 0o600);
    const buffer = Buffer.alloc(65536);
    let offset = 0;
    while (offset < stat.size) {
      const count = fs.readSync(
        input,
        buffer,
        0,
        Math.min(buffer.length, stat.size - offset),
        offset,
      );
      if (count === 0) break;
      fs.writeFileSync(output, buffer.subarray(0, count));
      offset += count;
    }
  } finally {
    fs.closeSync(input);
    if (output !== undefined) fs.closeSync(output);
  }
}
/** Called under the job lock before deletion. Watch files still have just one writer. */
export function retainWatchedOutput(root, id, owner) {
  if (!jobId.test(id)) throw new Error("Invalid watched job ID");
  if (watches(root, id, owner).length === 0) return;
  const target = retainedOutput(root, id);
  const source = path.join(root, "jobs", id);
  // Owner cleanup may have saved an earlier snapshot of a still-running job. Refresh it before
  // the actual removal, while scans still use the original record.
  if (
    fs.existsSync(path.join(target, "removal.json")) &&
    !fs.existsSync(path.join(source, "metadata.json"))
  )
    return;
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  try {
    copyLog(path.join(source, "output.log"), path.join(target, "output.log"));
    const position = read(path.join(source, "output-position.json"));
    if (position) {
      const stat = fs.statSync(path.join(target, "output.log"));
      position.sourceInode = position.inode;
      position.inode = stat.ino;
      position.size = stat.size;
      fs.writeFileSync(path.join(target, "output-position.json"), JSON.stringify(position), {
        mode: 0o600,
      });
    }
    fs.writeFileSync(path.join(target, "removal.json"), JSON.stringify({ jobId: id }), {
      mode: 0o600,
    });
  } catch (error) {
    fs.rmSync(target, { recursive: true, force: true });
    throw error;
  }
}
export function watchOutputLocation(w) {
  if (!w.jobOutput || !w.resultPath) return undefined;
  const directory = path.dirname(w.resultPath);
  const id = path.basename(directory);
  if (!jobId.test(id)) return undefined;
  const root = path.dirname(path.dirname(directory));
  return { root, id, directory: retainedOutput(root, id) };
}
/** An ended or unwatched watch no longer owns the retained bytes. */
export function releaseWatchedOutput(w) {
  const location = watchOutputLocation(w);
  if (!location) return;
  if (watches(location.root, location.id).length === 0) {
    fs.rmSync(location.directory, { recursive: true, force: true });
  }
}
/** Recover abandoned handoffs without changing any watch records. */
export async function sweepWatchedOutput(root, serviceAlive, withJobLock, onlyId) {
  const ids = onlyId === undefined ? names(path.join(root, "watch-output")) : [onlyId];
  for (const id of ids) {
    if (!jobId.test(id)) continue;
    if (onlyId !== undefined && !fs.existsSync(retainedOutput(root, id))) continue;
    await withJobLock(id, async () => {
      const handoff = fs.existsSync(path.join(retainedOutput(root, id), "removal.json"));
      if (step({}, { type: "retention-sweep", handoff, services: [] }).remove && !handoff) {
        fs.rmSync(retainedOutput(root, id), { recursive: true, force: true });
        return;
      }
      const active = watches(root, id);
      const services = [];
      for (const { directory } of active) {
        let service;
        try {
          service = fs.readFileSync(path.join(directory, "service"), "utf8").trim();
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        const valid = jobId.test(service ?? "");
        services.push({ valid, alive: valid ? await serviceAlive(service) : false });
      }
      if (
        step(
          {},
          {
            type: "retention-sweep",
            handoff,
            preserve: active.some((watch) => watch.durable),
            services,
          },
        ).remove
      )
        fs.rmSync(retainedOutput(root, id), { recursive: true, force: true });
    });
  }
}
