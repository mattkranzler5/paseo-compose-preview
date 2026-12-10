import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsInput, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import type { z } from "zod";
import { checkCliRpc } from "../shared/contracts";
import { previewSettings } from "../shared/settings";

type Values = z.infer<typeof previewSettings.schema>;
const SAVE_DELAY_MS = 600;

export function PreviewSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(previewSettings);
  const checkCli = useRpc(checkCliRpc);
  const [check, setCheck] = useState<string | null>(null);

  // Text fields save once typing pauses, against the newest revision, instead of on every key:
  // each save bumps the revision, so saving per keystroke races itself into conflicts.
  const latest = useRef(settings);
  latest.current = settings;
  const pendingPatch = useRef<Partial<Values>>({});
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flush = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    const current = latest.current;
    const patch = pendingPatch.current;
    pendingPatch.current = {};
    if (current.status !== "ready" || Object.keys(patch).length === 0) return;
    void current.save({ ...current.values, ...patch }, current.revision);
  }, []);
  useEffect(() => flush, [flush]);
  const saveSoon = useCallback(
    (patch: Partial<Values>) => {
      pendingPatch.current = { ...pendingPatch.current, ...patch };
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(flush, SAVE_DELAY_MS);
    },
    [flush],
  );
  const saveNow = useCallback(
    (patch: Partial<Values>) => {
      pendingPatch.current = { ...pendingPatch.current, ...patch };
      flush();
    },
    [flush],
  );

  if (settings.status === "loading") return null;
  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Compose Preview">
        <SettingsAction
          label="Settings could not be read"
          hint={settings.error}
          actionLabel="Reset"
          onPress={() => void settings.reset()}
        />
      </SettingsSection>
    );
  }
  const { values } = settings;

  return (
    <View style={{ gap: 16 }}>
      <SettingsSection title="Android CLI">
        <SettingsInput
          label="Android CLI path"
          hint="Leave empty to use ~/.local/bin/android, then android on the daemon's PATH."
          initialValue={values.androidPath}
          placeholder="Auto-detect"
          onChangeText={(androidPath) => saveSoon({ androidPath })}
          error={settings.saveError}
        />
        <SettingsAction
          label="Check the CLI"
          hint={check ?? undefined}
          actionLabel="Run android --version"
          onPress={() => {
            flush();
            setCheck("Checking…");
            checkCli({}).then(
              (result) => setCheck(result.error ?? `Found ${result.path}, version ${result.version}`),
              (error: unknown) => setCheck(String(error)),
            );
          }}
        />
      </SettingsSection>
      <SettingsSection title="Rendering">
        <SettingsSwitch
          label="Render automatically on save"
          hint="Builds and renders again when a Kotlin file in the project is saved. When off, use the panel's refresh button."
          value={values.autoRender}
          onValueChange={(autoRender) => saveNow({ autoRender })}
        />
        <SettingsSwitch
          label="Re-render when other files change"
          hint="Also renders again when any other Kotlin file in the project is saved, such as a composable the previews use. Turn off on a busy machine, or when agents edit other parts of the project: then only saves of the previewed file render, and the refresh button picks up other changes."
          value={values.renderOnOtherFiles}
          disabled={!values.autoRender}
          onValueChange={(renderOnOtherFiles) => saveNow({ renderOnOtherFiles })}
        />
      </SettingsSection>
      <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
        Previews render through an Android app module of the project, which needs Compose UI tooling as a debug
        dependency: debugImplementation("androidx.compose.ui:ui-tooling").
      </Text>
    </View>
  );
}
