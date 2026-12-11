import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { runCli } from "./cli";

const SETTINGS_FILES = ["settings.gradle.kts", "settings.gradle"];
const BUILD_FILES = ["build.gradle.kts", "build.gradle"];
/** Folders that never hold a Gradle module of the main build. */
const SKIP_DIRS = new Set([
  "build",
  "node_modules",
  "build-logic",
  "buildSrc",
  "gradle",
  "src",
  "Pods",
  "DerivedData",
]);
const MAX_DEPTH = 5;

export interface GradleModule {
  /** The Gradle project root: the folder with settings.gradle(.kts). */
  root: string;
  /** The module's folder. */
  dir: string;
  /** Its Gradle path, e.g. ":shared:core:designsystem" (":" for the root project). */
  path: string;
}

/**
 * The Gradle module a file belongs to: the nearest folder above it with a build file, inside the
 * nearest folder above that with a settings file. Assumes the default layout, where a module's
 * Gradle path mirrors its folder (`include(":a:b")` lives in `a/b`).
 */
export function moduleForFile(filePath: string): GradleModule | null {
  let moduleDir: string | null = null;
  let dir = dirname(filePath);
  for (;;) {
    if (!moduleDir && BUILD_FILES.some((name) => existsSync(join(dir, name)))) moduleDir = dir;
    if (moduleDir && SETTINGS_FILES.some((name) => existsSync(join(dir, name)))) {
      return { root: dir, dir: moduleDir, path: gradlePath(dir, moduleDir) };
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function gradlePath(root: string, moduleDir: string) {
  const rel = relative(root, moduleDir);
  return rel ? `:${rel.split(sep).join(":")}` : ":";
}

export type ModuleKind = "application" | "library" | "other";

/**
 * What kind of Android module a build file makes, from the plugins it names. Convention plugins
 * hide this, so "other" only means "not recognisably a plain Android module": such a module is
 * reached through an application that depends on it.
 */
export async function moduleKind(moduleDir: string): Promise<ModuleKind> {
  const text = await readBuildFile(moduleDir);
  if (!text) return "other";
  const plugins = appliedPlugins(text);
  if (/com\.android\.application|plugins\.android\.?application\b/i.test(plugins)) return "application";
  // The KMP Android library plugin (com.android.kotlin.multiplatform.library) can't be a target.
  if (/multiplatform/i.test(plugins)) return "other";
  if (/com\.android\.library|plugins\.android\.?library\b/i.test(plugins)) return "library";
  return "other";
}

/**
 * The build file without comments and without plugin declarations that aren't applied: a root
 * build file usually declares `alias(libs.plugins.android.application) apply false`, which only
 * puts the plugin on the classpath and doesn't make the root an app.
 */
export function appliedPlugins(text: string) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "")
    .split(/\r?\n/)
    .filter((line) => !/\bapply\s*\(?\s*false\b/.test(line))
    .join("\n");
}

async function readBuildFile(moduleDir: string) {
  for (const name of BUILD_FILES) {
    try {
      return await readFile(join(moduleDir, name), "utf8");
    } catch {
      // Try the next name.
    }
  }
  return null;
}

/** The project's Android application modules, nearest to `near` first. */
export async function applicationModules(root: string, near: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string, depth: number) {
    if (dir !== root && (await moduleKind(dir)) === "application") found.push(gradlePath(root, dir));
    if (depth >= MAX_DEPTH) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(
      entries
        .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name))
        .map((e) => walk(join(dir, e.name), depth + 1)),
    );
  }
  await walk(root, 0);
  if ((await moduleKind(root)) === "application") found.push(":");
  // Prefer an app that shares the most leading path segments with the file's module.
  const nearPath = gradlePath(root, near).split(":");
  const shared = (path: string) => {
    const parts = path.split(":");
    let n = 0;
    while (n < parts.length && parts[n] === nearPath[n]) n++;
    return n;
  };
  return found.sort((a, b) => shared(b) - shared(a) || a.localeCompare(b));
}

export interface DescribedApp {
  /** The Gradle path of an application module, e.g. ":instacart". */
  path: string;
  /** Its build variants, e.g. ["developerDrawerDebug"]. */
  variants: string[];
}

/**
 * Application modules and their variants, from the CLI's `describe`, which reads the Gradle model
 * instead of the build files. Convention plugins apply `com.android.application` from code that no
 * build file names, so `moduleKind` can't see those modules at all.
 *
 * `describe` configures the build, so one run is kept per project; a failed run is retried.
 */
const described = new Map<string, Promise<DescribedApp[] | null>>();

function describeApps(cli: string, root: string): Promise<DescribedApp[] | null> {
  let pending = described.get(root);
  if (!pending) {
    pending = runDescribe(cli, root);
    described.set(root, pending);
    void pending.then((apps) => {
      if (!apps) described.delete(root);
    });
  }
  return pending;
}

async function runDescribe(cli: string, root: string): Promise<DescribedApp[] | null> {
  try {
    const result = await runCli(cli, ["describe", "--project_dir", root], { cwd: root });
    return result.code === 0 ? parseDescribe(result.stdout) : null;
  } catch {
    // A CLI without `describe`, or one that can't start: the build files are the only evidence.
    return null;
  }
}

/** The `Task: :app` groups of `describe`, each with the `Variant:` lines below it. */
export function parseDescribe(stdout: string): DescribedApp[] {
  const apps: DescribedApp[] = [];
  let current: DescribedApp | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    const task = /^\s*Task:\s*(:.*?)\s*$/.exec(line);
    if (task) {
      current = { path: task[1]!, variants: [] };
      apps.push(current);
      continue;
    }
    const variant = /^\s+Variant:\s*(\S+)\s*$/.exec(line);
    if (variant && current) current.variants.push(variant[1]!);
  }
  return apps.filter((app) => app.variants.length > 0);
}

export interface Target {
  /** The `<reference>` given to the CLI. */
  ref: string;
  /** Whether previews of the file's module come through a dependent app (`list --all`). */
  all: boolean;
}

/**
 * Where to look for a module's previews, best first: the module itself when it is a plain Android
 * module, then each application module with `--all`, which reaches dependencies such as KMP
 * libraries that can't be targets themselves, then the module itself anyway, for Android modules
 * whose build files only apply convention plugins.
 */
export async function candidateTargets(cli: string, module: GradleModule): Promise<Target[]> {
  const targets: Target[] = [];
  const kind = await moduleKind(module.dir);
  if (kind !== "other") targets.push({ ref: module.path, all: false });
  for (const app of await appsFor(cli, module)) {
    if (app !== module.path) targets.push({ ref: app, all: true });
  }
  // Last, not first: for these modules an app with `--all` usually answers, and probing costs a build.
  if (kind === "other") targets.push({ ref: module.path, all: false });
  return targets;
}

/** The project's application modules that the CLI can list previews through. */
async function appsFor(cli: string, module: GradleModule): Promise<string[]> {
  const applications = await applicationModules(module.root, module.dir);
  if (applications.length) return applications;
  const apps = await describeApps(cli, module.root);
  // The CLI always builds `debug`, so an app that lacks that variant can't list previews.
  return (apps ?? []).filter((app) => app.variants.includes("debug")).map((app) => app.path);
}
