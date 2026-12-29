import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export const READ_ENDPOINT_TOOL_NAME = "mcp_aql_read";
export const SYNTHETIC_INTROSPECT_OPERATION = "introspect";
export const DEFAULT_TIMEOUT_MS = 30_000;

export function normalizeSnakeCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

const ENV_REFERENCE = /^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;

const MAX_REDACTION_DEPTH = 64;

function redactField(key: string, value: unknown, allowEnvReferences: boolean): boolean {
  // An exact "${env:VAR}" in configuration names the source of a secret.
  if (allowEnvReferences && typeof value === "string" && ENV_REFERENCE.test(value)) return false;
  const lowerKey = key.toLowerCase();
  return /(authorization|secret|password)/i.test(lowerKey) ||
    (lowerKey.includes("token") && !lowerKey.endsWith("_env"));
}

export function deepRedact<T>(value: T, { redactJsonStrings = false } = {}): T {
  const ancestors = new WeakSet<object>();

  function redactText(text: string, depth: number): string {
    if (SECRET_VALUE_PREFIX.test(text)) return "<redacted>";
    if (!redactJsonStrings) return text;

    // Preserve any leading gate code, but never guess where a partial token ends.
    const fallback = () => text.replace(/confirmation[_-]?token[\s\S]*/i, "<redacted>");
    if (!/^\s*[\[{"]/.test(text)) return fallback();
    let decoded: unknown;
    try {
      decoded = JSON.parse(text);
    } catch {
      return fallback();
    }
    return JSON.stringify(visit(decoded, depth + 1));
  }

  function visit(node: unknown, depth: number): unknown {
    // Count decoded strings and containers against the same recursion limit.
    if (depth > MAX_REDACTION_DEPTH) return "<redacted>";
    if (typeof node === "string") return redactText(node, depth);
    if (!node || typeof node !== "object") return node;
    if (ancestors.has(node)) return "<redacted>";
    ancestors.add(node);
    const output = Array.isArray(node)
      ? node.map((entry) => visit(entry, depth + 1))
      : Object.fromEntries(Object.entries(node).map(([key, entry]) => [
          key, redactField(key, entry, !redactJsonStrings) ? "<redacted>" : visit(entry, depth + 1),
        ]));
    ancestors.delete(node);
    return output;
  }

  return visit(value, 0) as T;
}

// Well-known credential prefixes: GitHub tokens and fine-grained PATs, GitLab PATs, OpenAI/
// Anthropic-style keys, Slack tokens, Google API keys, AWS access key ids. Case-sensitive, so
// ordinary words ("SK-learn") are not mistaken for keys.
const SECRET_VALUE_PREFIX = /^(gh[opus]_|github_pat_|glpat-|sk-|xox[abprs]-|AIza[0-9A-Za-z_-]{20}|AKIA[0-9A-Z]{12})/;
// Token boundaries exclude "-" and "_" so "postgres-sk-..." is not mistaken for an "sk-" key.
const SECRET_EMBEDDED = /(?<![A-Za-z0-9_-])(?:(?:gh[opus]_|github_pat_|glpat-|sk-|xox[abprs]-)[A-Za-z0-9_-]+|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}(?![A-Za-z0-9]))/g;
// Userinfo ends at the last @ in the authority, even when the password contains a raw @.
export function redactUrlUserinfo(value: string, replacement = "<redacted>@"): string {
  return value.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/?#\s]+@/gi, "$1" + replacement);
}

const SECRET_NAME = /token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|bearer|credential|authorization|(?:^|[-_])auth(?:$|[-_])/i;
const NON_SECRET_AUTH_FLAG = /^(?:no[-_]auth|auth[-_](?:mode|type|method|provider|scheme|url|endpoint|port|host|domain|region|flow|scopes?|timeout))$/i;

function isSecretFlag(word: string): boolean {
  if (/^-k$/i.test(word)) return true;
  const name = /^--?([\w-]+)$/.exec(word)?.[1];
  return !!name && !NON_SECRET_AUTH_FLAG.test(name) && SECRET_NAME.test(name);
}

function redactLaunchWord(word: string, previous: string, inCommand: boolean): string {
  // A password can start with a dash. Only flags known to take secrets consume the next word.
  if (isSecretFlag(previous)) return "<redacted>";
  const equals = word.indexOf("=");
  if (equals > 0 && isSecretFlag(word.slice(0, equals))) return word.slice(0, equals + 1) + "<redacted>";
  if (/^-k./i.test(word)) return word.slice(0, 2) + "<redacted>";

  const assignment = /^(--env=|-e)?([A-Za-z_][A-Za-z0-9_]*)=/.exec(word);
  if (assignment) {
    const [, prefix, name] = assignment;
    // Keep masking shell environment prefixes. Docker -e/--env also carries ordinary settings.
    const inline = inCommand && !prefix && previous !== "-e" && previous !== "--env";
    if (inline || SECRET_NAME.test(name) || /^key$/i.test(name)) return assignment[0] + "<redacted>";
  }
  // A shell's -c argument can itself be a command. Mask the whole argument if it embeds a secret flag.
  for (const [, flag] of word.matchAll(/(?:^|\s)(--?[\w-]+)(?=[\s=])/g)) {
    if (isSecretFlag(flag)) return "<redacted>";
  }
  return redactUrlUserinfo(word).replace(SECRET_EMBEDDED, "<redacted>");
}

// Keep quoted and backslash-escaped spans in one word, including --flag="two words".
// Matching the original text preserves quoting and whitespace on untouched launch arguments.
const COMMAND_WORD = /(?:[^\s"'\\]|\\[\s\S]|"(?:[^"\\]|\\[\s\S])*(?:"|$)|'[^']*(?:'|$))+/g;

/**
 * Stdio launch configs are written into committed discovery bundles and generated adapters,
 * so they are redacted by position as well as by key name: every env value that is not an
 * exact "\${env:VAR}" reference, the value after a secret-like flag (or in --flag=value form),
 * URL userinfo, and credential-shaped substrings of args and command. Other transport keys
 * get the usual key-name redaction.
 */
export function redactStdioTransport(transport: Record<string, unknown>): Record<string, unknown> {
  const output = deepRedact(transport);
  let previous = "";
  function redactWord(word: string, inCommand: boolean): string {
    const quoted = inCommand && (word[0] === '"' || word[0] === "'") && word.endsWith(word[0]);
    const value = quoted ? word.slice(1, -1) : word;
    const result = redactLaunchWord(value, previous, inCommand);
    previous = value;
    return result === value ? word : result;
  }
  if (typeof transport.command === "string") {
    output.command = transport.command.replace(COMMAND_WORD, (word) => redactWord(word, true));
  }
  if (Array.isArray(transport.args)) {
    output.args = transport.args.map((arg) => typeof arg === "string" ? redactWord(arg, false) : arg);
  }
  if (typeof transport.cwd === "string" && path.win32.isAbsolute(transport.cwd)) {
    output.cwd = "<redacted>";
  }
  if (transport.env !== undefined) {
    // Judged on the original values: deepRedact would already have rewritten secret-named keys.
    output.env = transport.env && typeof transport.env === "object" && !Array.isArray(transport.env)
      ? Object.fromEntries(
          Object.entries(transport.env as Record<string, unknown>).map(([name, value]) => [
            name,
            typeof value === "string" && ENV_REFERENCE.test(value) ? value : "<redacted>",
          ]),
        )
      : "<redacted>";
  }
  return output;
}

export function firstTextContent(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content) || content.length === 0) {
    return "{}";
  }

  const first = content[0] as { text?: unknown };
  return typeof first.text === "string" ? first.text : "{}";
}

export function parseJsonText<T>(text: string, label: string): T {
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} returned malformed JSON: ${detail}`, { cause: error });
  }
}

export async function withTimeout<T>(promise: Promise<T>, timeoutMs = DEFAULT_TIMEOUT_MS, label = "operation"): Promise<T> {
  let timeoutId: NodeJS.Timeout | undefined;

  try {
    // NOTE: Promise.race does not abort the underlying request; true cancellation requires AbortSignal plumbing.
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

export async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function parseArgs(argv: string[]): Record<string, string> {
  const output: Record<string, string> = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      continue;
    }

    const key = token.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for ${token}.`);
    }

    output[key] = value;
    index += 1;
  }

  return output;
}

// A header value of the exact form "${env:VAR_NAME}" is read from the environment, so
// per-tenant identifiers (project or workspace ids) stay out of committed configs. The
// placeholder, not the resolved value, is what lands in capture_config_redacted and is
// carried into the generated adapter, which resolves it the same way at connect time.
export function resolveHeaderEnv(
  headers: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const match = /^\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
    if (!match) {
      resolved[name] = value;
      continue;
    }
    const envValue = env[match[1]];
    if (!envValue) {
      throw new Error(`Missing env var '${match[1]}' for header '${name}'.`);
    }
    resolved[name] = envValue;
  }
  return resolved;
}
