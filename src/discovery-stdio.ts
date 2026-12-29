import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { createInterface } from "node:readline";
import { Transform } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { deserializeMessage, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import { withTimeout } from "./shared.js";
import type { StdioTransportConfig } from "./types.js";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SHELL = /^(?:sh|bash|dash|ash|ksh|zsh|csh|tcsh|fish|cmd|powershell|pwsh)(?:\.exe)?$/i;
const INLINE_ARGUMENT = / (?:-|\.{0,2}[/\\]|[A-Za-z]:[/\\]|@[\w.-]+\/)/;
const PINNED_PACKAGE = /^(?:@[\w.-]+\/)?\w[\w.-]*@\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;
const SHUTDOWN_GRACE_MS = 500;
const MAX_STDOUT_LINE_MIB = 16;

function isExecutable(command: string): boolean {
  if (typeof command !== "string" || !/^[\w./@+:\\ -]+$/.test(command) || command !== command.trim()) return false;
  // A separator in an inline path or scoped package doesn't make the command an executable path.
  if (command.includes(" ") && (!/[/\\]/.test(command) || INLINE_ARGUMENT.test(command))) return false;
  const name = path.win32.basename(command);
  return !SHELL.test(name) && !/\.(?:cmd|bat)$/i.test(name);
}

export function validateStdioConfig(config: StdioTransportConfig): void {
  const { command, args = [], cwd, env = {}, env_passthrough = [], timeout_ms } = config;
  if (!isExecutable(command)) {
    throw new Error("stdio 'command' must be a single executable, without shell syntax. Pass arguments in 'args'.");
  }
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string" && !arg.includes("\0"))) {
    throw new Error("stdio transport 'args' must be an array of strings without NUL characters.");
  }
  if (/^npx(?:\.exe)?$/i.test(path.win32.basename(command))) {
    const spec = args[args[0] === "-y" || args[0] === "--yes" ? 1 : 0];
    if (!spec || !PINNED_PACKAGE.test(spec)) {
      throw new Error("stdio npx requires a pinned package@version, optionally preceded by -y.");
    }
  }
  if (cwd !== undefined && (typeof cwd !== "string" || cwd.includes("\0"))) {
    throw new Error("stdio transport 'cwd' must be a string without NUL characters.");
  }
  if (!env || typeof env !== "object" || Object.getPrototypeOf(env) !== Object.prototype
    || !Object.values(env).every((value) => typeof value === "string" && !value.includes("\0"))) {
    throw new Error("stdio transport 'env' must be a plain object of strings without NUL characters.");
  }
  if (!Array.isArray(env_passthrough) || ![...env_passthrough, ...Object.keys(env)].every(
    (name) => typeof name === "string" && ENV_NAME.test(name) && !Object.hasOwn(Object.prototype, name),
  )) {
    throw new Error("stdio 'env_passthrough' and 'env' keys must be valid environment variable names.");
  }
  if (timeout_ms !== undefined && (!Number.isInteger(timeout_ms) || timeout_ms < 1 || timeout_ms > 2_147_483_647)) {
    throw new Error("stdio 'timeout_ms' must be a positive integer within the Node timer range.");
  }
}

function childEnvironment(config: StdioTransportConfig): Record<string, string> {
  const env = getDefaultEnvironment();
  for (const name of config.env_passthrough ?? []) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  for (const [name, value] of Object.entries(config.env ?? {})) {
    const reference = /^\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value)?.[1];
    if (!reference) {
      env[name] = value;
    } else if (Object.hasOwn(process.env, reference) && process.env[reference] !== undefined) {
      env[name] = process.env[reference];
    } else {
      throw new Error(`Missing env var '${reference}' for stdio environment variable '${name}'.`);
    }
  }
  return env;
}

// Count raw bytes before readline buffers or decodes even an unterminated message.
function limitStdoutLines(): Transform {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      for (const byte of chunk) {
        if (byte === 0x0a || byte === 0x0d) bytes = 0;
        else if (++bytes > MAX_STDOUT_LINE_MIB * 1024 * 1024) {
          return done(new Error(`stdio stdout line exceeds ${MAX_STDOUT_LINE_MIB} MiB.`));
        }
      }
      done(null, chunk);
    },
  });
}

// Own the process handle so even an SDK-initiated close during initialize can be
// awaited, and so package runners and their children share a private POSIX group.
export function discoveryStdioTransport(config: StdioTransportConfig): Transport {
  const group = process.platform !== "win32";
  const child = spawn(config.command, config.args ?? [], {
    shell: false,
    cwd: config.cwd,
    env: childEnvironment(config),
    stdio: ["pipe", "pipe", "ignore"],
    detached: group,
    windowsHide: true,
  });
  const started = once(child, "spawn");
  const closed = new Promise<void>((resolve) => child.once("close", () => {
    resolve();
    transport.onclose?.();
  }));

  function signal(sig: NodeJS.Signals | 0): boolean {
    if (!child.pid) return false;
    if (!group) return child.exitCode === null && child.signalCode === null && child.kill(sig);
    try {
      return process.kill(-child.pid, sig);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ESRCH") return false;
      // A group probe can return EPERM while the last process is exiting.
      // Wait out the grace period and still surface any real delivery error.
      if (sig === 0 && code === "EPERM") return true;
      throw error;
    }
  }

  async function shutdown(): Promise<void> {
    child.stdin.end();
    // EOF is MCP's graceful shutdown. Allow time for both it and SIGTERM
    // before escalating, even when a runner exits before its server does.
    for (const sig of ["SIGTERM", "SIGKILL"] as const) {
      const leaderClosed = await Promise.race([
        closed.then(() => true),
        delay(SHUTDOWN_GRACE_MS, false, { ref: false }),
      ]);
      if (leaderClosed && !signal(0)) return;
      if (leaderClosed) await delay(SHUTDOWN_GRACE_MS);
      if (!signal(sig)) break;
    }
    // Even a descendant outside our group cannot keep the pipes open forever.
    child.stdin.destroy();
    child.stdout.destroy();
    await withTimeout(closed, 2_000, "stdio process shutdown");
  }

  let closing: Promise<void> | undefined;
  const transport: Transport = {
    async start() {
      await started;
    },
    send(message) {
      // The SDK timer can win the deadline race. We close stdin on any timeout,
      // and initialize must never receive a cancellation notification.
      if ("method" in message && message.method === "notifications/cancelled") return Promise.resolve();
      return new Promise((resolve, reject) => {
        child.stdin.write(serializeMessage(message), (error) => error ? reject(error) : resolve());
      });
    },
    close() {
      return closing ??= shutdown();
    },
  };
  const lines = createInterface({ input: child.stdout.pipe(limitStdoutLines()), crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (closing) return;
    try {
      transport.onmessage?.(deserializeMessage(line));
    } catch (error) {
      transport.onerror?.(new Error("Invalid stdio JSON-RPC message.", { cause: error }));
    }
  });
  lines.on("error", (error) => transport.onerror?.(error));
  child.stdout.on("error", (error) => transport.onerror?.(error));
  child.stdin.on("error", (error) => transport.onerror?.(error));
  child.on("error", (error) => transport.onerror?.(error));
  return transport;
}
