import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const previewSettings = defineSettings({
  id: "compose-preview",
  scope: "host",
  version: 1,
  schema: z.object({
    /** Absolute path to the Android CLI. Empty means auto-detect. */
    androidPath: z.string().default(""),
    /** Re-render when a Kotlin file in the project is saved. */
    autoRender: z.boolean().default(true),
    /**
     * Also re-render when another Kotlin file of the project is saved (a composable the previews
     * use may have changed). Off: only saves of the previewed file itself.
     */
    renderOnOtherFiles: z.boolean().default(true),
  }),
  migrate(values) {
    return (values ?? {}) as Record<string, unknown>;
  },
});
