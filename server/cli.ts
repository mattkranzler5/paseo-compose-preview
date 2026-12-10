import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";

const EXE = process.platform === "win32" ? "android.exe" : "android";

/**
 * Finds the Android CLI: the setting, then ~/.local/bin (where its installer puts it), then PATH.
 * The daemon's PATH is often not the login shell's, so a bare `android` is the last resort.
 */
export function resolveAndroidCli(configured: string): string {
  const trimmed = configured.trim();
  if (trimmed) return trimmed;
  const candidates = [join(homedir(), ".local", "bin", EXE)];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir) candidates.push(join(dir, EXE));
  }
  return candidates.find((path) => existsSync(path)) ?? EXE;
}

/** Every CLI child this plugin started, so the entry cleanup can stop them all. */
const liveChildren = new Set<ChildProcess>();

/**
 * Aborted by the plugin's cleanup, so nothing starts another CLI after unload. Recreated when the
 * plugin starts, in case the host runs `contribute` again without loading the module afresh.
 */
let shutdown = new AbortController();

export function shutdownSignal(): AbortSignal {
  return shutdown.signal;
}

export function startLifecycle() {
  if (shutdown.signal.aborted) shutdown = new AbortController();
}

export async function stopAllChildren() {
  shutdown.abort();
  await Promise.all([...liveChildren].map((child) => terminateProcess(child, "SIGTERM")));
  liveChildren.clear();
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export class CliNotFoundError extends Error {
  constructor(readonly path: string) {
    super(
      `The Android CLI was not found (${path}). Install it (see the plugin's README), or set its path in Settings → Plugins → Compose Preview.`,
    );
  }
}

/**
 * Runs the CLI to completion and collects its output. Unlike execCommand, a non-zero exit is a
 * result, not an error: the CLI reports build failures as exit 1 with JSON on stdout. Aborting
 * `signal` (or the plugin's shutdown) stops the child.
 */
export function runCli(
  cli: string,
  args: string[],
  options: { cwd: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<CliResult> {
  const shutdownSignal = shutdown.signal;
  const timeoutMs = options.timeoutMs ?? 15 * 60_000;
  return new Promise((resolve, reject) => {
    if (shutdownSignal.aborted || options.signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const child = spawnProcess(cli, args, {
      cwd: options.cwd,
      stdio: "pipe",
      env: process.env,
    });
    liveChildren.add(child);
    let stdout = "";
    let stderr = "";
    let aborted = false;
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      // Keep the end: the CLI's progress bars can be long, the errors come last.
      stderr = (stderr + chunk).slice(-200_000);
    });
    const stop = () => {
      aborted = true;
      void terminateProcess(child, "SIGTERM");
    };
    // A timeout is a failure to report, not a cancellation to ignore.
    const timer = setTimeout(() => {
      timedOut = true;
      void terminateProcess(child, "SIGTERM");
    }, timeoutMs);
    options.signal?.addEventListener("abort", stop, { once: true });
    shutdownSignal.addEventListener("abort", stop, { once: true });
    const done = () => {
      clearTimeout(timer);
      liveChildren.delete(child);
      options.signal?.removeEventListener("abort", stop);
      shutdownSignal.removeEventListener("abort", stop);
    };
    child.once("error", (error: NodeJS.ErrnoException) => {
      done();
      reject(error.code === "ENOENT" ? new CliNotFoundError(cli) : error);
    });
    child.once("close", (code) => {
      done();
      if (aborted) reject(new DOMException("Aborted", "AbortError"));
      else if (timedOut) {
        const minutes = Math.round(timeoutMs / 60_000);
        reject(
          new Error(
            `The Android CLI didn't finish within ${minutes >= 1 ? `${minutes} minute${minutes === 1 ? "" : "s"}` : `${Math.max(1, Math.round(timeoutMs / 1000))} s`} and was stopped (android ${args.slice(0, 2).join(" ")}).`,
          ),
        );
      } else resolve({ code, stdout, stderr });
    });
  });
}

export function isAbort(error: unknown) {
  return (error as { name?: unknown })?.name === "AbortError";
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** The JSON object the CLI prints on stdout, or null when there is none. */
export function parseJsonOutput(stdout: string): unknown {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start === -1 || end < start) return null;
  try {
    return JSON.parse(stdout.slice(start, end + 1));
  } catch {
    return null;
  }
}

export interface CompileError {
  path: string;
  line: number;
  column: number;
  message: string;
}

/** Kotlin compiler diagnostics on stderr: `e: file:///abs/File.kt:19:59 message`. */
export function parseCompileErrors(stderr: string): CompileError[] {
  const errors: CompileError[] = [];
  const seen = new Set<string>();
  for (const match of stderr.matchAll(/^e: (?:file:\/\/)?(.+?):(\d+):(\d+) (.+)$/gm)) {
    const [, rawPath, line, column, message] = match;
    const path = decodeURIComponent(rawPath!);
    const key = `${path}:${line}:${column}:${message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    errors.push({ path, line: Number(line), column: Number(column), message: message!.trim() });
  }
  return errors;
}

/** Gradle's "* What went wrong:" block, without the stack of "> " prefixes' noise. */
export function whatWentWrong(stderr: string): string | undefined {
  const blocks: string[] = [];
  for (const match of stderr.matchAll(/\* What went wrong:\n([\s\S]*?)(?=\n\* |\n\n|$)/g)) {
    const block = match[1]!.trim();
    if (block && !blocks.includes(block)) blocks.push(block);
  }
  return blocks.length ? blocks.join("\n\n") : undefined;
}

export function buildLogPath(stderr: string): string | undefined {
  return /^Build log: (.+)$/m.exec(stderr)?.[1]?.trim();
}

/** A short, plain reason for a failed CLI run, for when there is no JSON to go on. */
export function failureSummary(result: CliResult): string {
  const tail = result.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("Build log:") && !/\[#+/.test(line))
    .slice(-6)
    .join("\n");
  return whatWentWrong(result.stderr) ?? (tail || `The Android CLI exited with code ${result.code}`);
}

/** Frees the shared preview renderer. It is global: other projects' next render starts cold. */
export async function releaseRenderer(cli: string, cwd: string) {
  try {
    await runCli(cli, ["preview", "release"], { cwd, timeoutMs: 30_000 });
  } catch {
    // Nothing to free, or the CLI is gone; the retry will say which.
  }
}

export async function cliVersion(cli: string): Promise<string> {
  const result = await runCli(cli, ["--version"], { cwd: homedir(), timeoutMs: 30_000 });
  if (result.code !== 0) throw new Error(failureSummary(result));
  return result.stdout.trim().split(/\r?\n/).pop() ?? "";
}
