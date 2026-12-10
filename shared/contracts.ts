import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/** One @Preview annotation the CLI listed for the file. A multipreview gives one per annotation. */
export const previewItemSchema = z.object({
  /** Stable within a file: the function plus its annotation's parameters. */
  key: z.string(),
  /** `<package>.<FileName>Kt.<function>`. */
  fqn: z.string(),
  functionName: z.string(),
  name: z.string().optional(),
  group: z.string().optional(),
  /** The annotation's parameters as the CLI reports them (all strings). */
  params: z.record(z.string(), z.string()),
  /** The PreviewParameterProvider class, for parameterized previews. */
  provider: z.string().optional(),
  /** 1-based line of the function in the file, when found. */
  line: z.number().optional(),
  /** 1-based line range of the whole preview, annotations to closing brace, when found. */
  startLine: z.number().optional(),
  endLine: z.number().optional(),
});
export type PreviewItem = z.infer<typeof previewItemSchema>;

/** One rendered image. A parameterized preview gives one per value. */
export const previewImageSchema = z.object({
  /** Fetch the PNG with `preview.image`. Unique per render, so it can be cached forever. */
  id: z.string(),
  /** The CLI's id of the rendered configuration; unique per annotation of a multipreview. */
  previewId: z.string(),
  /** The list item this image belongs to, when it could be matched. */
  key: z.string().optional(),
  fqn: z.string(),
  /** What the card shows: the preview's name, or its function name. */
  label: z.string(),
  group: z.string().optional(),
  /** The parameter value's index for a parameterized preview. */
  index: z.number(),
  /** PNG size in pixels. */
  width: z.number(),
  height: z.number(),
  /** The density it was rendered at, for showing it at its real size (dp = px * 160 / dpi). */
  densityDpi: z.number(),
  /** A render problem for this preview; there may be no image then (width 0). */
  error: z.string().optional(),
});
export type PreviewImage = z.infer<typeof previewImageSchema>;

export const compileErrorSchema = z.object({
  path: z.string(),
  line: z.number(),
  column: z.number(),
  message: z.string(),
});
export type CompileErrorInfo = z.infer<typeof compileErrorSchema>;

export const previewStateSchema = z.enum([
  /** Nothing to do: not a Kotlin file in a Gradle project, or automatic rendering is off. */
  "idle",
  /** Waiting for another render of this project to finish. */
  "queued",
  "building",
  "rendering",
  "ready",
  "error",
]);
export type PreviewState = z.infer<typeof previewStateSchema>;

export const previewFileSubscription = defineSubscription({
  name: "preview.file",
  input: z.object({
    filePath: z.string(),
    /** Bumped by the refresh button; a new value starts over. */
    refresh: z.number(),
  }),
  event: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("status"),
      state: previewStateSchema,
      message: z.string().optional(),
      /** Epoch ms the state was entered. */
      at: z.number(),
      /** Kotlin compiler errors from a failed build. */
      errors: z.array(compileErrorSchema).optional(),
      /** The full build output, for copying. */
      details: z.string().optional(),
      /** The CLI's build log file. */
      log: z.string().optional(),
    }),
    z.object({
      type: z.literal("previews"),
      /** The Gradle target the previews came from, e.g. ":app:androidApp". */
      target: z.string().optional(),
      items: z.array(previewItemSchema),
    }),
    z.object({
      type: z.literal("images"),
      /** Increments with each render of this subscription. */
      revision: z.number(),
      images: z.array(previewImageSchema),
      /** How long the build and render took, in ms. */
      elapsedMs: z.number(),
    }),
  ]),
});

export const previewImageRpc = defineRpc({
  name: "preview.image",
  input: z.object({ id: z.string() }),
  output: z.instanceof(Uint8Array),
});

export const checkCliRpc = defineRpc({
  name: "preview.check-cli",
  input: z.object({}),
  output: z.object({
    path: z.string(),
    version: z.string().optional(),
    error: z.string().optional(),
  }),
});
