#!/usr/bin/env node
// `sudo` inside the AgentSH jail. setuid can't work there, so this passes the command
// to Pi, which asks the owner and runs the host's sudo with the same arguments,
// directory and environment, and relays stdin, output and the exit status.
import { connect } from "node:net";
import { constants } from "node:os";
import * as f from "./host-sudo-frames.mjs";

const socketPath = process.env.PI_HOST_SUDO_SOCKET;
if (!socketPath) {
  process.stderr.write("sudo: no Pi is running here to ask the owner\n");
  process.exit(1);
}
const socket = connect(socketPath);
let done = false;
socket.on("error", (error) => {
  if (done) return; // The result is in; a late write after Pi closed doesn't matter.
  process.stderr.write(`sudo: cannot reach Pi: ${error.message}\n`);
  process.exit(1);
});
// Input stops once the command has finished.
const finished = () => {
  done = true;
  process.stdin.removeAllListeners("data");
  process.stdin.destroy();
};
// Whoever read the output went away.
for (const out of [process.stdout, process.stderr])
  out.on("error", () => {
    finished();
    process.exitCode = 141;
    socket.destroy();
  });
socket.on("connect", () => {
  const request = { args: process.argv.slice(2), cwd: process.cwd(), env: process.env };
  socket.write(f.frame(f.REQUEST, JSON.stringify(request)));
  process.stdin.on("data", (chunk) => {
    if (!socket.write(f.frame(f.STDIN, chunk))) {
      process.stdin.pause();
      socket.once("drain", () => process.stdin.resume());
    }
  });
  process.stdin.on("end", () => done || socket.write(f.frame(f.STDIN_END)));
  process.stdin.on("error", () => done || socket.write(f.frame(f.STDIN_END)));
});
socket.on(
  "data",
  f.frameReader(
    Infinity,
    () => {},
    (type, data) => {
      const out =
        type === f.STDOUT ? process.stdout : type === f.STDERR ? process.stderr : undefined;
      // Output waits for whoever reads it.
      if (out && !out.write(data)) {
        socket.pause();
        out.once("drain", () => socket.resume());
      }
      if (type === f.REFUSED) {
        finished();
        process.stderr.write(`sudo: ${data.toString()}\n`);
        process.exitCode = 1;
        socket.destroy(); // Input still queued for Pi isn't needed any more.
      } else if (type === f.EXIT) {
        finished();
        const { code, signal } = JSON.parse(data.toString());
        process.exitCode = code ?? 128 + (constants.signals[signal] ?? 0);
        socket.destroy(); // Input still queued for Pi isn't needed any more.
      }
    },
  ),
);
socket.on("close", () => {
  if (!done) {
    process.stderr.write("sudo: Pi closed the connection\n");
    process.exitCode = 1;
  }
  finished();
});
// Stopping this command stops the root command too.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(signal, () => {
    socket.destroy();
    process.exit(128 + constants.signals[signal]);
  });
