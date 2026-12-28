import { lstat } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { dirname, isAbsolute } from "node:path";
import {
  UnsupportedTerminalOperationError,
  type HostedTerminal,
  type TerminalAttachment,
  type TerminalEvent,
  type TerminalHost,
  type TerminalHostDiscovery,
  type TerminalOutput,
  type TerminalRun,
  type TerminalSubscription,
} from "./types.js";

const MAX_FRAME = 16 * 1024 * 1024;
const CREDIT = 256 * 1024;
const REQUIRED_METHODS = [
  "terminal.run",
  "terminal.list",
  "terminal.get",
  "terminal.read",
  "terminal.attach",
  "events.subscribe",
  "terminal.kill",
];
type Frame = { kind: number; payload: Buffer };
type Hello = {
  generation: number;
  framed: boolean;
  version: string;
  core: { id: string };
  features: string[];
  methods: string[];
};
type RecordReply = {
  address: string;
  argv: string[];
  cwd: string;
  labels: Record<string, string>;
  pid?: number | null;
  state: "live" | "finished";
  exit_code?: number | null;
  signal?: number | null;
  cols: number;
  rows: number;
  keep?: boolean;
  parent?: string | null;
};
const terminal = (r: RecordReply): HostedTerminal => ({
  id: r.address,
  argv: r.argv,
  cwd: r.cwd,
  labels: r.labels,
  processId: r.pid ?? null,
  state: r.state,
  exitCode: r.exit_code ?? null,
  signal: r.signal ?? null,
  cols: r.cols,
  rows: r.rows,
  recovery: r.keep ?? false,
  parentId: r.parent ?? null,
});

export class HcRpcError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly kind?: string,
  ) {
    super(message);
    this.name = "HcRpcError";
  }
}

/** A bounded credit window. Returning from a yield acknowledges that payload's consumption. */
class Channel {
  private queue: Frame[] = [];
  private bytes = 0;
  private wake?: () => void;
  private ended = false;
  private failure?: Error;

  constructor(
    private readonly conn: Connection,
    readonly id: number,
  ) {}

  push(frame: Frame): void {
    if (frame.kind === 0) this.bytes += frame.payload.length;
    if (this.bytes > CREDIT || this.queue.length >= 4096)
      throw new Error("hc channel exceeded its receive window");
    this.queue.push(frame);
    this.wake?.();
  }

  end(error?: Error): void {
    this.ended = true;
    this.failure = error;
    if (error) {
      this.queue = [];
      this.bytes = 0;
    }
    this.wake?.();
  }

  send(kind: number, payload?: Uint8Array): void {
    if (this.ended) throw new Error("hc channel is closed");
    this.conn.frame(this.id, kind, payload);
  }

  close(): void {
    if (this.ended) return;
    this.conn.frame(this.id, 2);
    this.conn.channels.delete(this.id);
    this.queue = [];
    this.bytes = 0;
    this.end();
  }

  async *frames(): AsyncGenerator<Frame> {
    try {
      while (true) {
        const frame = this.queue.shift();
        if (frame) {
          if (frame.kind === 0) this.bytes -= frame.payload.length;
          yield frame;
          if (frame.kind === 0 && !this.ended) {
            const credit = Buffer.alloc(4);
            credit.writeUInt32LE(frame.payload.length);
            this.conn.frame(this.id, 1, credit);
          }
        } else {
          if (this.failure) throw this.failure;
          if (this.ended) return;
          await new Promise<void>((resolve) => {
            this.wake = resolve;
          });
        }
      }
    } finally {
      this.close();
    }
  }
}

class Connection {
  readonly channels = new Map<number, Channel>();
  private readonly socket: Socket;
  private buffer: Buffer = Buffer.alloc(0);
  private framed = false;
  private nextId = 1;
  private failure?: Error;
  private pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  constructor(
    path: string,
    private readonly timeoutMs: number,
  ) {
    this.socket = connect({ path });
    this.socket.on("error", (error) => this.close(error));
    this.socket.on("close", () =>
      this.close(new Error("hc connection closed. Request outcomes may be unknown")),
    );
    this.socket.on("data", (data: Buffer) => {
      try {
        this.receive(data);
      } catch (error) {
        this.close(error as Error);
      }
    });
  }

  close(error = new Error("hc client disconnected. Request outcomes may be unknown")): void {
    if (this.failure) return;
    this.failure = error;
    this.socket.destroy();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    for (const channel of this.channels.values()) channel.end(error);
    this.channels.clear();
  }

  private write(data: Buffer): void {
    if (this.failure) throw this.failure;
    if (this.socket.writableLength + data.length > MAX_FRAME + 9) {
      const error = new Error("hc outgoing buffer is full");
      this.close(error);
      throw error;
    }
    this.socket.write(data);
  }

  frame(channel: number, kind: number, payload: Uint8Array = new Uint8Array()): void {
    if (payload.length > MAX_FRAME) throw new Error("hc frame exceeds 16 MiB");
    const data = Buffer.allocUnsafe(9 + payload.length);
    data.writeUInt32LE(channel, 0);
    data.writeUInt8(kind, 4);
    data.writeUInt32LE(payload.length, 5);
    data.set(payload, 9);
    this.write(data);
  }

  request<T, R = T>(
    method: string,
    params: object,
    decode: (result: R) => T = (r) => r as unknown as T,
  ): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(
        () =>
          this.close(
            new Error(
              `hc ${method} timed out. Request outcome may be unknown. Nothing was retried`,
            ),
          ),
        this.timeoutMs,
      );
      this.pending.set(id, {
        timer,
        reject,
        resolve: (result) => {
          try {
            resolve(decode(result as R));
          } catch (error) {
            reject(error);
            this.close(error as Error);
          }
        },
      });
      try {
        const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        if (this.framed) this.frame(0, 0, payload);
        else this.write(Buffer.concat([payload, Buffer.from("\n")]));
      } catch (error) {
        this.close(error as Error);
      }
    });
  }

  openChannel(id: number): Channel {
    if (!Number.isInteger(id) || id <= 0 || id > 0xffffffff || this.channels.has(id))
      throw new Error("hc returned an invalid channel");
    const channel = new Channel(this, id);
    this.channels.set(id, channel);
    return channel;
  }

  private reply(payload: Buffer): void {
    const message = JSON.parse(payload.toString("utf8"));
    const pending = this.pending.get(message.id);
    if (!pending) throw new Error("hc returned an unexpected RPC reply");
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error)
      pending.reject(
        new HcRpcError(message.error.message, message.error.code, message.error.data?.kind),
      );
    else pending.resolve(message.result);
  }

  private receive(data: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, data]);
    if (!this.framed) {
      const newline = this.buffer.indexOf(10);
      if (newline < 0) {
        if (this.buffer.length > MAX_FRAME) throw new Error("hc hello exceeds 16 MiB");
        return;
      }
      if (newline > MAX_FRAME) throw new Error("hc hello exceeds 16 MiB");
      const hello = this.buffer.subarray(0, newline);
      this.buffer = this.buffer.subarray(newline + 1);
      this.reply(hello);
      // Set during hello decoding, before processing any bytes following its newline.
      if (!this.framed) return;
    }
    while (this.buffer.length >= 9) {
      const channel = this.buffer.readUInt32LE(0);
      const kind = this.buffer[4];
      const length = this.buffer.readUInt32LE(5);
      if (length > MAX_FRAME) throw new Error("hc frame exceeds 16 MiB");
      if (this.buffer.length < length + 9) return;
      const payload = this.buffer.subarray(9, length + 9);
      this.buffer = this.buffer.subarray(length + 9);
      if (channel === 0) {
        if (kind !== 0) throw new Error("hc returned a non-data RPC frame");
        this.reply(payload);
      } else {
        const stream = this.channels.get(channel);
        if (stream) {
          stream.push({ kind, payload });
          if (kind === 2) {
            stream.end();
            this.channels.delete(channel);
          }
        }
      }
    }
  }

  hello(): Promise<Hello> {
    return this.request(
      "hello",
      {
        generation: 1,
        framed: true,
        features: ["automatic_input", "resize_notifications"],
      },
      (reply: Hello) => {
        if (
          reply.generation !== 1 ||
          reply.framed !== true ||
          !REQUIRED_METHODS.every((method) => reply.methods.includes(method))
        )
          throw new UnsupportedTerminalOperationError(
            "hc does not support the required framed API",
          );
        this.framed = true;
        return reply;
      },
    );
  }
}

/** Explicit local socket only. Does not discover environment hints or start a daemon. */
export class HcTerminal implements TerminalHost {
  readonly capabilities = { attach: "framed", guardedMutations: "none" } as const;

  private constructor(
    private readonly conn: Connection,
    readonly discovery: TerminalHostDiscovery,
  ) {}

  static async discover(options: { socketPath: string; timeoutMs?: number }): Promise<HcTerminal> {
    const { socketPath, timeoutMs = 5_000 } = options;
    if (!isAbsolute(socketPath)) throw new Error("hc requires an absolute socket path");
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000)
      throw new Error("hc request deadline must be between zero and 60000 milliseconds");
    const [socket, directory] = await Promise.all([lstat(socketPath), lstat(dirname(socketPath))]);
    const uid = process.getuid!();
    if (
      !socket.isSocket() ||
      socket.uid !== uid ||
      !directory.isDirectory() ||
      directory.uid !== uid ||
      (directory.mode & 0o077) !== 0
    )
      throw new Error("hc requires a same-user socket in a private directory");
    const conn = new Connection(socketPath, timeoutMs);
    try {
      const hello = await conn.hello();
      return new HcTerminal(
        conn,
        Object.freeze({
          kind: "hc",
          socketPath,
          version: hello.version,
          coreId: hello.core.id,
          features: Object.freeze([...hello.features]),
        }),
      );
    } catch (error) {
      conn.close(error as Error);
      throw error;
    }
  }

  run(launch: TerminalRun): Promise<HostedTerminal> {
    if (!isAbsolute(launch.argv[0]) || !isAbsolute(launch.cwd))
      throw new Error("hc launch requires an absolute executable and working directory");
    return this.conn.request(
      "terminal.run",
      {
        argv: launch.argv,
        cwd: launch.cwd,
        env: launch.env,
        labels: launch.labels,
        no_parent: true,
        outlive_parent: true,
        no_notify: true,
        keep: false,
      },
      terminal,
    );
  }

  list(
    options: { all?: boolean; labels?: Record<string, string> } = {},
  ): Promise<HostedTerminal[]> {
    return this.conn.request(
      "terminal.list",
      { all: options.all, labels: options.labels },
      (r: { terminals: RecordReply[] }) => r.terminals.map(terminal),
    );
  }

  get(id: string): Promise<HostedTerminal> {
    return this.conn.request("terminal.get", { terminal: id }, terminal);
  }

  read(id: string, historyLines = 0): Promise<{ text: string; complete: boolean; how: string }> {
    return this.conn.request("terminal.read", { terminal: id, lines: historyLines });
  }

  /** Unconditional signal escalation. Caller authorization is required. Not an ownership fence. */
  kill(id: string): Promise<HostedTerminal> {
    return this.conn.request("terminal.kill", { terminal: id }, terminal);
  }

  async attach(
    id: string,
    options: { cols: number; rows: number; observe?: boolean; history?: number },
  ): Promise<TerminalAttachment> {
    const observe = options.observe ?? false;
    const resizeNotifications = observe && this.discovery.features.includes("resize_notifications");
    if (observe && !resizeNotifications)
      throw new UnsupportedTerminalOperationError(
        "hc observer resize notifications are unavailable",
      );
    return this.conn.request(
      "terminal.attach",
      {
        terminal: id,
        cols: options.cols,
        rows: options.rows,
        observe,
        history: options.history,
        resumed: true,
        resize_notifications: resizeNotifications,
      },
      (reply: { channel: number; automatic_input?: boolean; resize_notifications?: boolean }) => {
        if (observe && (!resizeNotifications || !reply.resize_notifications))
          throw new UnsupportedTerminalOperationError(
            "hc observer resize notifications are unavailable",
          );
        const channel = this.conn.openChannel(reply.channel);
        const automaticInput =
          this.discovery.features.includes("automatic_input") && reply.automatic_input === true;
        return {
          automaticInput,
          send(data: Uint8Array, source: "human" | "automatic") {
            if (observe)
              throw new UnsupportedTerminalOperationError("hc observer cannot send input");
            if (source !== "human" && source !== "automatic")
              throw new Error("hc input source is required");
            if (source === "automatic" && !automaticInput)
              throw new UnsupportedTerminalOperationError("hc automatic input was not negotiated");
            channel.send(source === "automatic" ? 6 : 0, data);
          },
          resize(cols: number, rows: number) {
            if (observe) throw new UnsupportedTerminalOperationError("hc observer cannot resize");
            const size = Buffer.alloc(4);
            size.writeUInt16LE(cols, 0);
            size.writeUInt16LE(rows, 2);
            channel.send(3, size);
          },
          close: () => channel.close(),
          async *[Symbol.asyncIterator](): AsyncGenerator<TerminalOutput> {
            for await (const frame of channel.frames()) {
              if (frame.kind === 0) yield { kind: "data", data: frame.payload };
              else if (frame.kind === 3 && frame.payload.length === 4)
                yield {
                  kind: "resize",
                  cols: frame.payload.readUInt16LE(0),
                  rows: frame.payload.readUInt16LE(2),
                };
              else if (frame.kind === 2)
                yield {
                  kind: "close",
                  reason: frame.payload.length ? JSON.parse(frame.payload.toString("utf8")) : null,
                };
              else throw new Error("hc returned an unsupported attach frame");
            }
          },
        };
      },
    );
  }

  async subscribe(
    options: { terminal?: string; labels?: Record<string, string> } = {},
  ): Promise<TerminalSubscription> {
    return this.conn.request(
      "events.subscribe",
      {
        terminal: options.terminal,
        labels: options.labels,
      },
      (reply: { channel: number; seq: number; terminals: RecordReply[] }) => {
        const channel = this.conn.openChannel(reply.channel);
        return {
          snapshot: { seq: reply.seq, terminals: reply.terminals.map(terminal) },
          close: () => channel.close(),
          async *[Symbol.asyncIterator](): AsyncGenerator<TerminalEvent> {
            let buffered = "";
            for await (const frame of channel.frames()) {
              if (frame.kind === 2) return;
              if (frame.kind !== 0) throw new Error("hc returned an unsupported event frame");
              // Decode after collecting a complete line, including split UTF-8 characters.
              buffered += frame.payload.toString("latin1");
              if (buffered.length > MAX_FRAME) throw new Error("hc event exceeds 16 MiB");
              let newline: number;
              while ((newline = buffered.indexOf("\n")) >= 0) {
                const message = JSON.parse(
                  Buffer.from(buffered.slice(0, newline), "latin1").toString("utf8"),
                );
                buffered = buffered.slice(newline + 1);
                const p = message.params;
                if (message.method === "event") yield { kind: "event", ...p };
                else if (message.method === "heartbeat") yield { kind: "heartbeat", seq: p.seq };
                else if (message.method === "missed")
                  yield {
                    kind: "missed",
                    seq: p.seq,
                    terminals: p.terminals.map(terminal),
                  };
                else throw new Error("hc returned an unsupported event notification");
              }
            }
          },
        };
      },
    );
  }

  dispose(): void {
    this.conn.close();
  }
}
