import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { PreviewImage, PreviewItem } from "../shared/contracts";
import {
  type CliResult,
  type CompileError,
  buildLogPath,
  failureSummary,
  parseCompileErrors,
  parseJsonOutput,
  releaseRenderer,
  runCli,
} from "./cli";
import type { Target } from "./gradle";

/** A build or CLI failure, with what the panel needs to show it. */
export class PreviewBuildError extends Error {
  constructor(
    message: string,
    readonly errors: CompileError[],
    readonly details: string,
    readonly log?: string,
  ) {
    super(message);
  }
}

function buildError(result: CliResult, globalError?: string): PreviewBuildError {
  const errors = parseCompileErrors(result.stderr);
  const summary = failureSummary(result);
  const message = errors.length
    ? `Build failed: ${errors.length} compile error${errors.length === 1 ? "" : "s"}`
    : notAnAndroidTarget(result.stderr)
      ? "This module isn't an Android application or library, and no app module that depends on it was found."
      : summary || globalError || "The build failed";
  return new PreviewBuildError(message, errors, summary, buildLogPath(result.stderr));
}

function notAnAndroidTarget(stderr: string) {
  return /is not an Android application or library project/.test(stderr);
}

/**
 * A failure another run may not repeat: a build with no Kotlin compile errors usually lost a race
 * with another build of the same project (the user's, or another client's) over its outputs.
 */
function looksTransient(result: CliResult) {
  return (
    parseCompileErrors(result.stderr).length === 0 &&
    !notAnAndroidTarget(result.stderr) &&
    /What went wrong|BundleLibraryClassesWorkAction|Could not delete|Timeout waiting to lock/.test(result.stderr)
  );
}

interface RawPreview {
  methodFqn: string;
  name?: string;
  group?: string;
  previewParams?: Record<string, string>;
  parameterProvider?: { provider?: string };
}

/** What the file declares, for matching the CLI's fully qualified names to it. */
export interface FileFacts {
  /** `<package>.<FileName>Kt.` and `<package>.<Class>.` for classes declared in the file. */
  prefixes: string[];
}

export function fileFacts(filePath: string, text: string): FileFacts {
  const pkg = /^\s*package\s+([\w.`]+)/m.exec(text)?.[1]?.replace(/`/g, "") ?? "";
  const jvmName = /@file:JvmName\(\s*"([^"]+)"\s*\)/.exec(text)?.[1];
  const stem = basename(filePath).replace(/\.kt$/, "");
  const facade = jvmName ?? `${stem.charAt(0).toUpperCase()}${stem.slice(1)}Kt`;
  const classes = [...text.matchAll(/^\s*(?:(?:public|internal|private|data|sealed|abstract|open)\s+)*(?:class|object)\s+(\w+)/gm)].map(
    (m) => m[1]!,
  );
  const qualify = (name: string) => (pkg ? `${pkg}.${name}.` : `${name}.`);
  return { prefixes: [facade, ...classes].map(qualify) };
}

/** Whether the file mentions a preview at all, to skip building for files that can't have any. */
export function mayHavePreviews(text: string) {
  return /@\w*Preview/.test(text);
}

/**
 * What `preview list` would report for this file, as far as the source shows it: the package, the
 * facade name, and every run of annotations mentioning Preview with the declaration it annotates.
 * Bodies are left out, so an edit inside a function keeps the signature and can skip listing.
 */
export function previewSignature(text: string) {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const parts = [
    /^\s*package\s+([\w.`]+)/m.exec(code)?.[1] ?? "",
    /@file:JvmName\(\s*"([^"]+)"\s*\)/.exec(code)?.[1] ?? "",
  ];
  const annotated =
    /((?:@[\w.]+(?:\((?:[^()]|\([^()]*\))*\))?\s*)+)((?:(?:public|internal|private|protected|inline|actual|expect|data)\s+)*(?:fun\s+[\w`]+|annotation\s+class\s+\w+|class\s+\w+|object\s+\w+))/g;
  for (const match of code.matchAll(annotated)) {
    if (/Preview/.test(match[1]!)) parts.push(`${match[1]!.replace(/\s+/g, " ").trim()} ${match[2]!.replace(/\s+/g, " ")}`);
  }
  // A provider is named inside the parameter list, after the function name.
  for (const match of code.matchAll(/@PreviewParameter\s*\([^)]*\)/g)) parts.push(match[0].replace(/\s+/g, " "));
  return parts.join("\n");
}

function stableJson(value: Record<string, string>) {
  return JSON.stringify(Object.keys(value).sort().map((k) => [k, value[k]]));
}

function toItem(raw: RawPreview): PreviewItem {
  const params = raw.previewParams ?? {};
  return {
    key: `${raw.methodFqn}|${stableJson(params)}`,
    fqn: raw.methodFqn,
    functionName: raw.methodFqn.slice(raw.methodFqn.lastIndexOf(".") + 1),
    name: raw.name,
    group: raw.group,
    params,
    provider: raw.parameterProvider?.provider,
  };
}

export interface ListResult {
  items: PreviewItem[];
}

/** Every preview the target sees. Builds the target (and its dependencies) first. */
export async function listPreviews(
  cli: string,
  root: string,
  target: Target,
  signal: AbortSignal,
): Promise<ListResult> {
  const args = ["preview", "list", target.ref, "--format", "json"];
  if (target.all) args.push("--all");
  let result = await runCli(cli, args, { cwd: root, signal });
  if (result.code !== 0 && looksTransient(result)) result = await runCli(cli, args, { cwd: root, signal });
  const json = parseJsonOutput(result.stdout) as
    | { success?: boolean; globalError?: string; previews?: RawPreview[] }
    | null;
  if (result.code !== 0 || !json?.success) throw buildError(result, json?.globalError);
  return { items: (json.previews ?? []).map(toItem) };
}

/** The file's previews, in the order their functions appear in it (the CLI lists them by name). */
export function previewsInFile(items: PreviewItem[], facts: FileFacts, text: string) {
  const position = (item: PreviewItem) => {
    const match = new RegExp(`\\bfun\\s+${item.functionName}\\s*\\(`).exec(text);
    return match ? match.index : Number.MAX_SAFE_INTEGER;
  };
  const lines = text.split("\n");
  const lineAt = (offset: number) => text.slice(0, offset).split("\n").length;
  return items
    .filter((item) => {
      const prefix = facts.prefixes.find((p) => item.fqn.startsWith(p));
      // The function itself must follow, not a nested class's member.
      return prefix !== undefined && !item.fqn.slice(prefix.length).includes(".");
    })
    .map((item, i) => ({ item, i, at: position(item) }))
    .sort((a, b) => a.at - b.at || a.i - b.i)
    .map(({ item, at }) => {
      if (at === Number.MAX_SAFE_INTEGER) return item;
      const line = lineAt(at);
      return {
        ...item,
        line,
        startLine: annotationsStart(lines, line),
        endLine: functionEnd(text, at, lines.length),
      };
    });
}

/** The first line of the annotations (and KDoc) right above line `line` (1-based). */
function annotationsStart(lines: string[], line: number) {
  let start = line;
  let open = 0; // unclosed ")" seen scanning upwards: inside a multi-line annotation's arguments
  let inDoc = false;
  for (let i = line - 2; i >= 0; i--) {
    const t = lines[i]!.trim();
    if (inDoc) {
      start = i + 1;
      if (t.startsWith("/**")) inDoc = false;
      continue;
    }
    open += (t.match(/\)/g)?.length ?? 0) - (t.match(/\(/g)?.length ?? 0);
    if (open > 0 || t.startsWith("@")) {
      start = i + 1;
    } else if (t.endsWith("*/")) {
      start = i + 1;
      inDoc = !t.startsWith("/**");
    } else {
      break;
    }
    if (open < 0) open = 0;
  }
  return start;
}

/**
 * The last line of the function declared at `offset`: its block's closing brace, or for an
 * expression body the line before the next blank line or top-level declaration. Skips strings,
 * characters and comments while matching brackets.
 */
function functionEnd(text: string, offset: number, lineCount: number) {
  let depth = 0;
  let sawParams = false;
  let i = offset;
  for (; i < text.length; i++) {
    const c = text[i]!;
    const next = text[i + 1];
    if (c === "/" && next === "/") {
      i = text.indexOf("\n", i);
      if (i === -1) break;
      continue;
    }
    if (c === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close === -1) break;
      i = close + 1;
      continue;
    }
    if (c === '"' || c === "'") {
      const triple = c === '"' && text.startsWith('"""', i);
      if (triple) {
        const close = text.indexOf('"""', i + 3);
        if (close === -1) break;
        i = close + 2;
        continue;
      }
      for (i++; i < text.length && text[i] !== c && text[i] !== "\n"; i++) if (text[i] === "\\") i++;
      continue;
    }
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") {
      depth--;
      if (depth === 0 && c === ")") sawParams = true;
      if (depth === 0 && c === "}") return lineAt(text, i);
    } else if (sawParams && depth === 0 && c === "=") {
      // Expression body: up to the next blank line or a line starting at column 0.
      const rest = text.slice(i);
      const stop = /\n\s*\n|\n(?=\S)/.exec(rest);
      return stop ? lineAt(text, i + stop.index) : lineCount;
    }
  }
  return lineCount;
}

function lineAt(text: string, offset: number) {
  return text.slice(0, offset).split("\n").length;
}

interface RawResult {
  previewId: string;
  methodFqn: string;
  imagePath?: string;
  componentTreePath?: string;
  issues?: { severity?: string; message?: string; status?: string; missingClasses?: string[] }[];
}

export interface RenderedImage extends PreviewImage {
  bytes?: Uint8Array;
}

export interface RenderResult {
  images: RenderedImage[];
}

const MISSING_TOOLING =
  "Rendering needs Compose UI tooling in the app. Add debugImplementation(\"androidx.compose.ui:ui-tooling\") (or org.jetbrains.compose.ui:ui-tooling) to the app module that renders this file.";

function issueText(issues: RawResult["issues"]) {
  if (!issues?.length) return undefined;
  if (issues.some((i) => i.missingClasses?.some((c) => c.endsWith("ComposeViewAdapter")))) return MISSING_TOOLING;
  return issues
    .map((i) => {
      const missing = i.missingClasses?.length ? ` (missing: ${i.missingClasses.join(", ")})` : "";
      return `${i.message ?? i.status ?? "Render failed"}${missing}`;
    })
    .join("\n");
}

/** The renderer daemon keeps old classes: a preview added since it loaded them is "not found". */
function staleRenderer(results: RawResult[]) {
  return results.some((r) =>
    r.issues?.some((i) => i.status === "VALIDATION_ERROR" && /not found/i.test(i.message ?? "")),
  );
}

/** Width and height from a PNG's IHDR chunk. */
export function pngSize(bytes: Uint8Array) {
  if (bytes.length < 24) return { width: 0, height: 0 };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** What a render's component tree says about the configuration it rendered. */
interface TreeFacts {
  width?: number;
  height?: number;
  densityDpi?: number;
  uiMode?: number;
  fontScale?: number;
}

/** How well a listed item's parameters explain a rendered configuration; higher is better. */
function fitScore(item: PreviewItem, tree: TreeFacts | undefined) {
  if (!tree) return 0;
  const p = item.params;
  let score = 0;
  const near = (a: number, b: number) => Math.abs(a - b) <= 2;
  if (tree.uiMode !== undefined) score += Number(p.uiMode ?? 0) === tree.uiMode ? 2 : -2;
  if (tree.fontScale !== undefined) score += Number(p.fontScale ?? 1) === tree.fontScale ? 2 : -2;
  const px = (tree.densityDpi ?? 420) / 160;
  if (p.widthDp && tree.width) score += near(Number(p.widthDp) * px, tree.width) ? 3 : -3;
  if (p.heightDp && tree.height) score += near(Number(p.heightDp) * px, tree.height) ? 3 : -3;
  return score;
}

/**
 * Pairs each rendered preview id with a listed item, one item per id. A function with one
 * annotation is simple. For a multipreview, the id names the annotation when it has a name;
 * unnamed ones are told apart by what the component tree says was rendered (size, uiMode,
 * fontScale), then by order.
 */
function matchItems(results: RawResult[], items: PreviewItem[], trees: Map<string, TreeFacts>) {
  const matched = new Map<string, PreviewItem>();
  const ids = [...new Set(results.map((r) => r.previewId))];
  for (const fqn of new Set(results.map((r) => r.methodFqn))) {
    const candidates = items.filter((item) => item.fqn === fqn);
    const fqnIds = ids.filter((id) => results.find((r) => r.previewId === id)!.methodFqn === fqn);
    if (candidates.length <= 1) {
      for (const id of fqnIds) if (candidates[0]) matched.set(id, candidates[0]);
      continue;
    }
    const free = new Set(candidates);
    const rest: string[] = [];
    for (const id of fqnIds) {
      const suffix = id.slice(fqn.length);
      const named = candidates.find((item) => item.name && free.has(item) && suffix.startsWith(`_${item.name}_`));
      if (named) {
        matched.set(id, named);
        free.delete(named);
      } else {
        rest.push(id);
      }
    }
    for (const id of rest) {
      let best: PreviewItem | undefined;
      let bestScore = Number.NEGATIVE_INFINITY;
      for (const item of free) {
        const score = fitScore(item, trees.get(id));
        if (score > bestScore) {
          best = item;
          bestScore = score;
        }
      }
      if (best) {
        matched.set(id, best);
        free.delete(best);
      }
    }
  }
  return matched;
}

let nextImageId = 1;

/**
 * Each preview function's annotations (as list keys) when it was last rendered, per project. The
 * renderer daemon caches annotation parameters: after an edit to uiMode, backgroundColor, widthDp
 * and so on it keeps rendering the old ones, and a new preview is "not found". It has to be freed
 * (`android preview release`) to see them.
 */
const renderedAnnotations = new Map<string, Map<string, string>>();

export function resetRenderState() {
  renderedAnnotations.clear();
}

function annotationSignatures(items: PreviewItem[]) {
  const signatures = new Map<string, string>();
  for (const fqn of new Set(items.map((item) => item.fqn))) {
    signatures.set(
      fqn,
      items
        .filter((item) => item.fqn === fqn)
        .map((item) => item.key)
        .sort()
        .join("\n"),
    );
  }
  return signatures;
}

/**
 * Whether the renderer may hold stale annotations for these previews: a function's annotations
 * changed since this plugin last rendered it, or this is the plugin's first render of the project
 * (they may have changed while it wasn't running). Doesn't record anything: the signatures are
 * committed only once a render succeeded, so a failed one is checked again next time.
 */
function annotationsChanged(root: string, signatures: Map<string, string>) {
  const known = renderedAnnotations.get(root);
  if (!known) return true;
  for (const [fqn, signature] of signatures) {
    const before = known.get(fqn);
    // A function not rendered before needs nothing: when it's new to the renderer too, the render
    // reports it "not found" and is retried after a release.
    if (before !== undefined && before !== signature) return true;
  }
  return false;
}

function commitAnnotations(root: string, signatures: Map<string, string>) {
  let known = renderedAnnotations.get(root);
  if (!known) {
    known = new Map();
    renderedAnnotations.set(root, known);
  }
  for (const [fqn, signature] of signatures) known.set(fqn, signature);
}

async function readTree(path: string | undefined): Promise<TreeFacts | undefined> {
  if (!path) return undefined;
  try {
    const tree = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    const num = (key: string) => (typeof tree[key] === "number" ? (tree[key] as number) : undefined);
    return {
      width: num("width"),
      height: num("height"),
      densityDpi: num("densityDpi"),
      uiMode: num("uiMode"),
      fontScale: num("fontScale"),
    };
  } catch {
    return undefined;
  }
}

/**
 * Renders the given previews and reads the PNGs into memory. Builds first. Frees the renderer
 * first when annotations changed, and retries once after freeing it when it reports stale classes,
 * and once after a build race.
 */
export async function renderPreviews(
  cli: string,
  root: string,
  target: Target,
  items: PreviewItem[],
  signal: AbortSignal,
): Promise<RenderResult> {
  const fqns = [...new Set(items.map((item) => item.fqn))];
  const signatures = annotationSignatures(items);
  if (annotationsChanged(root, signatures)) await releaseRenderer(cli, root);
  const outDir = await mkdtemp(join(tmpdir(), "paseo-compose-preview-"));
  try {
    const args = ["preview", "render", target.ref, "--daemon", "--component-tree", "--format", "json", "-o", outDir];
    for (const fqn of fqns) args.push("--fqn", fqn);
    let result = await runCli(cli, args, { cwd: root, signal });
    let json = parseJsonOutput(result.stdout) as
      | { success?: boolean; globalError?: string; results?: RawResult[] }
      | null;
    if (json?.results && staleRenderer(json.results)) {
      await releaseRenderer(cli, root);
      result = await runCli(cli, args, { cwd: root, signal });
      json = parseJsonOutput(result.stdout) as typeof json;
    } else if (!json?.results?.length && result.code !== 0 && looksTransient(result)) {
      result = await runCli(cli, args, { cwd: root, signal });
      json = parseJsonOutput(result.stdout) as typeof json;
    }
    // A failed build has no results; a failed render of some previews still has the others.
    if (!json?.results?.length) {
      if (result.code !== 0 || !json?.success) throw buildError(result, json?.globalError);
      commitAnnotations(root, signatures);
      return { images: [] };
    }
    // The renderer has now seen these annotations.
    commitAnnotations(root, signatures);
    const raw = json.results;
    const trees = new Map<string, TreeFacts>();
    const treeByPath = new Map<string, TreeFacts | undefined>();
    for (const r of raw) {
      const tree = await readTree(r.componentTreePath);
      if (r.componentTreePath) treeByPath.set(r.componentTreePath, tree);
      if (tree && !trees.has(r.previewId)) trees.set(r.previewId, tree);
    }
    const matched = matchItems(raw, items, trees);
    // Results come sorted by preview id; keep the order of the items (the order in the file).
    const order = (r: RawResult) => {
      const item = matched.get(r.previewId);
      return item ? items.indexOf(item) : items.length;
    };
    const results = [...raw].sort((a, b) => order(a) - order(b));
    const images: RenderedImage[] = [];
    for (const r of results) {
      const item = matched.get(r.previewId);
      const index = Number(/_(\d+)\.png$/.exec(r.imagePath ?? "")?.[1] ?? 0);
      const error = issueText(r.issues);
      let bytes: Uint8Array | undefined;
      if (r.imagePath) {
        try {
          bytes = await readFile(r.imagePath);
        } catch {
          // No image for this one; the error says why.
        }
      }
      const tree = r.componentTreePath ? treeByPath.get(r.componentTreePath) : undefined;
      const densityDpi = tree?.densityDpi && tree.densityDpi > 0 ? tree.densityDpi : 420;
      const size = bytes ? pngSize(bytes) : { width: 0, height: 0 };
      const functionName = r.methodFqn.slice(r.methodFqn.lastIndexOf(".") + 1);
      const base = item?.name ?? functionName;
      const values = results.filter((o) => o.previewId === r.previewId).length;
      images.push({
        id: `img-${nextImageId++}`,
        previewId: r.previewId,
        key: item?.key,
        fqn: r.methodFqn,
        label: values > 1 ? `${base} [${index}]` : base,
        group: item?.group,
        index,
        width: size.width,
        height: size.height,
        densityDpi,
        error: error ?? (bytes ? undefined : "The renderer produced no image"),
        bytes,
      });
    }
    return { images };
  } finally {
    void rm(outDir, { recursive: true, force: true });
  }
}
