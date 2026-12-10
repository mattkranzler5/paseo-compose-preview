import type { PluginServerContext } from "@getpaseo/plugin/server";
import { cliVersion, describeError, resolveAndroidCli, startLifecycle, stopAllChildren } from "./server/cli";
import { resetRenderState } from "./server/previews";
import { clearImages, closeWatchers, getImage, resetSessionState, startPreviewSession } from "./server/session";
import { checkCliRpc, previewFileSubscription, previewImageRpc } from "./shared/contracts";
import { previewSettings } from "./shared/settings";

export default function contribute(server: PluginServerContext) {
  // Start clean even if the host runs this again without loading the modules afresh.
  startLifecycle();
  resetSessionState();
  resetRenderState();
  const settings = server.registerSettings(previewSettings);

  async function readSettings() {
    const state = await settings.read();
    const values =
      state.status === "ready" ? state.values : { androidPath: "", autoRender: true, renderOnOtherFiles: true };
    return {
      cli: resolveAndroidCli(values.androidPath),
      autoRender: values.autoRender,
      otherFiles: values.renderOnOtherFiles,
    };
  }

  server.handle(previewFileSubscription, (input, context) => {
    startPreviewSession(input, context, readSettings);
  });

  server.handle(previewImageRpc, ({ id }) => {
    const bytes = getImage(id);
    if (!bytes) throw new Error("This preview image is no longer available; refresh to render it again.");
    return bytes;
  });

  server.handle(checkCliRpc, async () => {
    const { cli } = await readSettings();
    try {
      return { path: cli, version: await cliVersion(cli) };
    } catch (error) {
      return { path: cli, error: describeError(error) };
    }
  });

  return async () => {
    closeWatchers();
    await stopAllChildren();
    clearImages();
    resetSessionState();
    resetRenderState();
  };
}
