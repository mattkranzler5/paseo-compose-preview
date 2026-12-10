import { type FSWatcher, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import type { SubscriptionEvent, SubscriptionInput } from "@getpaseo/plugin";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { PreviewItem, PreviewState, previewFileSubscription } from "../shared/contracts";
import { describeError, isAbort, shutdownSignal } from "./cli";
import { type GradleModule, type Target, candidateTargets, moduleForFile } from "./gradle";
import {
  PreviewBuildError,
  fileFacts,
  listPreviews,
  mayHavePreviews,
  previewSignature,
  previewsInFile,
  renderPreviews,
} from "./previews";

type Input = SubscriptionInput<typeof previewFileSubscription>;
type Event = SubscriptionEvent<typeof previewFileSubscription>;

export interface SessionSettings {
  cli: string;
  autoRender: boolean;
  /** Re-render when another file of the project changes, not only this one. */
  otherFiles: boolean;
}

/** Quiet time after a save before rendering: the saved file itself, and any other file. */
const OWN_FILE_DEBOUNCE_MS = 250;
const OTHER_FILE_DEBOUNCE_MS = 1500;
/** How long a finished session's images stay fetchable, for a panel that still shows them. */
const IMAGE_GRACE_MS = 10 * 60_000;

// ---------------------------------------------------------------------------------------------
// Images, kept in memory for `preview.image`. Ids are unique per render, so clients cache them.

const MAX_IMAGE_BYTES = 200 * 1024 * 1024;
const images = new Map<string, { bytes: Uint8Array; session: number; revision: number }>();
let imageBytes = 0;

export function getImage(id: string) {
  return images.get(id)?.bytes;
}

function putImage(id: string, bytes: Uint8Array, session: number, revision: number) {
  images.set(id, { bytes, session, revision });
  imageBytes += bytes.byteLength;
  // Oldest first: Maps iterate in insertion order.
  for (const [oldId, entry] of images) {
    if (imageBytes <= MAX_IMAGE_BYTES) break;
    images.delete(oldId);
    imageBytes -= entry.bytes.byteLength;
  }
}

/** Drops a session's images older than `keepFrom` (all of them when undefined). */
function dropImages(session: number, keepFrom?: number) {
  for (const [id, entry] of images) {
    if (entry.session === session && (keepFrom === undefined || entry.revision < keepFrom)) {
      images.delete(id);
      imageBytes -= entry.bytes.byteLength;
    }
  }
}

export function clearImages() {
  images.clear();
  imageBytes = 0;
}

// ---------------------------------------------------------------------------------------------
// One queue per Gradle project: two builds of one project at once race on its outputs.

const queues = new Map<string, { tail: Promise<void>; waiting: number }>();

function enqueue<T>(root: string, job: () => Promise<T>, onWait: () => void): Promise<T> {
  let queue = queues.get(root);
  if (!queue) {
    queue = { tail: Promise.resolve(), waiting: 0 };
    queues.set(root, queue);
  }
  const q = queue;
  if (q.waiting > 0) onWait();
  q.waiting++;
  const run = q.tail.then(job);
  q.tail = run.then(
    () => undefined,
    () => undefined,
  ).finally(() => {
    q.waiting--;
    if (q.waiting === 0 && queues.get(root) === q) queues.delete(root);
  });
  return run;
}

// ---------------------------------------------------------------------------------------------
// One recursive watcher per Gradle project, shared by its sessions.

type ChangeListener = (path: string) => void;
const watchers = new Map<string, { watcher: FSWatcher | null; listeners: Set<ChangeListener> }>();
const IGNORED = [`${sep}build${sep}`, `${sep}.gradle${sep}`, `${sep}.git${sep}`, `${sep}.kotlin${sep}`, `${sep}node_modules${sep}`, `${sep}.idea${sep}`];

function watchProject(root: string, listener: ChangeListener): () => void {
  let entry = watchers.get(root);
  if (!entry) {
    const listeners = new Set<ChangeListener>();
    let watcher: FSWatcher | null = null;
    try {
      watcher = watch(root, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const name = filename.toString();
        if (!/\.kts?$/.test(name)) return;
        const path = resolve(join(root, name));
        if (IGNORED.some((part) => `${sep}${name}`.includes(part))) return;
        for (const l of listeners) l(path);
      });
      watcher.on("error", () => {
        // The project folder went away or the OS ran out of watches; renders still run on refresh.
      });
    } catch {
      // Recursive watching unsupported here; renders still run on refresh.
    }
    entry = { watcher, listeners };
    watchers.set(root, entry);
  }
  const e = entry;
  e.listeners.add(listener);
  return () => {
    e.listeners.delete(listener);
    if (e.listeners.size === 0) {
      e.watcher?.close();
      if (watchers.get(root) === e) watchers.delete(root);
    }
  };
}

/** Forgets per-project state, for a fresh start of the plugin. */
export function resetSessionState() {
  queues.clear();
  targetCache.clear();
}

export function closeWatchers() {
  for (const { watcher } of watchers.values()) watcher?.close();
  watchers.clear();
}

// ---------------------------------------------------------------------------------------------
// Which target reaches a module's previews, learned once per module.

const targetCache = new Map<string, Target>();

// ---------------------------------------------------------------------------------------------

let nextSession = 1;

/**
 * Lists, renders and watches one file for one subscriber. Returns at once and keeps working until
 * the subscriber leaves or the plugin stops: returning a promise would close the subscription.
 */
export function startPreviewSession(
  input: Input,
  context: PluginSubscriptionContext<Event>,
  readSettings: () => Promise<SessionSettings>,
): void {
  const stop = new AbortController();
  for (const source of [context.signal, shutdownSignal()]) {
    if (source.aborted) stop.abort();
    else source.addEventListener("abort", () => stop.abort(), { once: true });
  }
  void new Session(input.filePath, context.push, stop.signal, readSettings).start().catch((error) => {
    if (isAbort(error) || stop.signal.aborted) return;
    console.error("[compose-preview] session failed:", describeError(error));
    void context.push({ type: "status", state: "error", message: describeError(error), at: Date.now() });
  });
}

class Session {
  private readonly id = nextSession++;
  private revision = 0;
  private module: GradleModule | null = null;
  private items: PreviewItem[] | null = null;
  /** `previewSignature` of the file when `items` were listed. */
  private listedSignature: string | null = null;
  private target: Target | null = null;
  private running = false;
  /** A change arrived while running: run again after. `true` when this file itself changed. */
  private pending: { ownFile: boolean } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerOwnFile = false;
  private lastStatus = "";

  /** Absolute and normalized, to compare with the watcher's paths. */
  private readonly filePath: string;

  constructor(
    filePath: string,
    private readonly push: (event: Event) => Promise<void>,
    private readonly signal: AbortSignal,
    private readonly readSettings: () => Promise<SessionSettings>,
  ) {
    this.filePath = resolve(filePath);
  }

  async start() {
    const name = basename(this.filePath);
    if (!this.filePath.endsWith(".kt")) {
      this.status("idle", "Open a Kotlin file with @Preview functions");
      return;
    }
    this.module = moduleForFile(this.filePath);
    if (!this.module) {
      this.status("idle", `${name} isn't in a Gradle project`);
      return;
    }
    // Cancelled before it started (the subscriber left, or the plugin is stopping): a listener added
    // to an aborted signal never runs, so don't start watching at all.
    if (this.signal.aborted) return;
    const unwatch = watchProject(this.module.root, (path) => this.onChange(path));
    this.signal.addEventListener(
      "abort",
      () => {
        unwatch();
        if (this.timer) clearTimeout(this.timer);
        // A refresh replaces this session while the panel still shows its images, and cards it
        // mounts meanwhile (an expanded group) load them, so keep them until the build is surely
        // done. The size cap evicts them sooner if needed.
        const id = this.id;
        setTimeout(() => dropImages(id), IMAGE_GRACE_MS).unref();
      },
      { once: true },
    );
    this.request(true);
  }

  private onChange(path: string) {
    const ownFile = path === this.filePath;
    if (this.timer) clearTimeout(this.timer);
    this.timerOwnFile ||= ownFile;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        const own = this.timerOwnFile;
        this.timerOwnFile = false;
        this.readSettings().then(
          (s) => {
            if (s.autoRender && (own || s.otherFiles)) this.request(own);
          },
          (error: unknown) => this.status("error", `Settings could not be read: ${describeError(error)}`),
        );
      },
      this.timerOwnFile ? OWN_FILE_DEBOUNCE_MS : OTHER_FILE_DEBOUNCE_MS,
    );
  }

  /** Runs a cycle now, or once the running one ends. */
  private request(ownFile: boolean) {
    if (this.signal.aborted) return;
    if (this.running) {
      this.pending = { ownFile: ownFile || (this.pending?.ownFile ?? false) };
      return;
    }
    this.running = true;
    void this.cycle(ownFile)
      .catch((error) => {
        if (isAbort(error) || this.signal.aborted) return;
        if (error instanceof PreviewBuildError) {
          this.status("error", error.message, {
            errors: error.errors,
            details: error.details,
            log: error.log,
          });
        } else {
          this.status("error", describeError(error));
        }
      })
      .finally(() => {
        this.running = false;
        const next = this.pending;
        this.pending = null;
        if (next) this.request(next.ownFile);
      });
  }

  private async cycle(ownFileChanged: boolean) {
    const module = this.module!;
    const name = basename(this.filePath);
    const text = await readFile(this.filePath, "utf8").catch(() => null);
    if (text === null) {
      this.forgetList();
      this.sendPreviews([]);
      this.status("idle", `${name} can't be read`);
      return;
    }
    if (!mayHavePreviews(text)) {
      this.forgetList();
      this.sendPreviews([]);
      this.status("idle", `No previews in ${name}`);
      return;
    }
    const settings = await this.readSettings();
    const started = Date.now();
    await enqueue(
      module.root,
      async () => {
        this.signal.throwIfAborted();
        // List only when the previews may have changed: on the first run, or when this file's
        // preview annotations or names did. Otherwise render straight away (it builds too), which
        // saves a whole Gradle run per save. Another file's change never changes this file's list.
        const signature = previewSignature(text);
        const listed = !(this.items && this.target && (!ownFileChanged || signature === this.listedSignature));
        if (listed) {
          this.status("building", "Building…");
          const found = await this.findPreviews(settings.cli, module, text);
          this.items = found.items;
          this.target = found.target;
          this.listedSignature = signature;
          this.sendPreviews(found.items, found.target?.ref);
        }
        const items = this.items;
        if (!items?.length || !this.target) {
          this.status("idle", `No previews in ${name}`);
          return;
        }
        const count = items.length;
        const what = `${count} preview${count === 1 ? "" : "s"}`;
        if (listed) this.status("rendering", `Rendering ${what}…`);
        else this.status("building", `Building and rendering ${what}…`);
        const result = await renderPreviews(settings.cli, module.root, this.target, items, this.signal);
        this.signal.throwIfAborted();
        const revision = ++this.revision;
        for (const image of result.images) {
          if (image.bytes) putImage(image.id, image.bytes, this.id, revision);
        }
        // Keep the previous revision a while: the panel may still be loading it.
        dropImages(this.id, revision - 1);
        void this.push({
          type: "images",
          revision,
          images: result.images.map(({ bytes: _bytes, ...image }) => image),
          elapsedMs: Date.now() - started,
        });
        const failed = result.images.filter((image) => image.error).length;
        if (failed) {
          this.status("error", `${failed} of ${result.images.length} previews failed to render`);
        } else {
          this.status("ready", undefined);
        }
      },
      () => this.status("queued", "Waiting for another build of this project…"),
    );
  }

  /** The file lost its previews (or can't be read): list again when they come back, even unchanged. */
  private forgetList() {
    this.items = null;
    this.listedSignature = null;
  }

  /** Lists the file's previews, probing targets until one has them (remembered per module). */
  private async findPreviews(cli: string, module: GradleModule, text: string) {
    const facts = fileFacts(this.filePath, text);
    const cacheKey = `${module.root}\0${module.path}`;
    const cached = targetCache.get(cacheKey);
    const candidates = cached ? [cached] : await candidateTargets(module);
    if (!candidates.length) {
      throw new PreviewBuildError(
        "No Android application module was found to render this file. Previews render through an app module that depends on this module.",
        [],
        "",
      );
    }
    let firstError: unknown = null;
    for (const target of candidates) {
      try {
        const listed = await listPreviews(cli, module.root, target, this.signal);
        const items = previewsInFile(listed.items, facts, text);
        if (items.length) {
          targetCache.set(cacheKey, target);
          return { items, target };
        }
      } catch (error) {
        if (isAbort(error)) throw error;
        // A compile error fails every target the same way: report it rather than probing on.
        if (error instanceof PreviewBuildError && error.errors.length) throw error;
        firstError ??= error;
      }
    }
    if (cached) {
      // The file's previews may have moved out of the cached target's reach; probe again next time.
      targetCache.delete(cacheKey);
    }
    if (firstError) throw firstError;
    return { items: [] as PreviewItem[], target: null };
  }

  private lastPreviews = "";

  private sendPreviews(items: PreviewItem[], target?: string) {
    const key = JSON.stringify([items, target]);
    if (key === this.lastPreviews) return;
    this.lastPreviews = key;
    void this.push({ type: "previews", items, target });
  }

  private status(
    state: PreviewState,
    message: string | undefined,
    extra: Pick<Extract<Event, { type: "status" }>, "errors" | "details" | "log"> = {},
  ) {
    if (this.signal.aborted) return;
    const key = JSON.stringify([state, message, extra]);
    if (key === this.lastStatus) return;
    this.lastStatus = key;
    void this.push({ type: "status", state, message, at: Date.now(), ...extra });
  }
}
