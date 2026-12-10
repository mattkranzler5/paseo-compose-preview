# Paseo Compose Preview

A [Paseo](https://paseo.sh) plugin that renders the Jetpack Compose `@Preview` functions of the Kotlin file you're looking at, in a panel beside your agents. It re-renders when you save. It runs without a device, an emulator or Android Studio, using the Android CLI's preview renderer.

## Features

- **Follows the open file:** the panel shows the previews of the focused Kotlin file tab. Pin it to keep one file's previews in view while you edit others.
- **Renders on save:** saving the file, or any Kotlin file in the project, builds and renders again. Edits inside a function skip re-listing the previews, so a save costs one Gradle run.
- **Compose Multiplatform:** previews in shared `commonMain` code render through an Android app module that depends on them.
- **Multipreviews and parameters:** every annotation of a multipreview, and every value of a `@PreviewParameter` provider, gets its own card.
- **Groups:** previews with a `group` are shown in collapsible sections.
- **Layout and zoom:** a list or a grid, at Fit, 1x (real dp size) or 2x.
- **Jump to source:** tap a card's title to open the file with that preview highlighted.
- **Errors:** compile errors appear as clickable `File.kt:line:column` links. Render failures show on their card. You can copy any error, and the last good images stay visible, faded, until the build works again.

## Requirements

- Paseo 0.20.1 or later, with plugins turned on in **Settings → Plugins → Enable plugins**.
- The Android CLI (`android`) on the machine that runs the Paseo daemon. Install it with Google's script for your platform, then run `android update` now and then to stay current:

  ```sh
  # macOS (Apple silicon); use darwin_x86_64, linux_x86_64 or linux_arm64 for other machines
  curl -fsSL https://dl.google.com/android/cli/latest/darwin_arm64/install.sh | bash
  ```

  The first render downloads the CLI's preview renderer (about 280 MB).
- A Gradle project with an Android application module. That module needs Compose UI tooling as a debug dependency, which Android Studio projects usually already have:

  ```kotlin
  debugImplementation("androidx.compose.ui:ui-tooling") // or org.jetbrains.compose.ui:ui-tooling
  ```

  The module that holds the previews needs `ui-tooling-preview` for the `@Preview` annotation.

## Install

```sh
paseo plugin add github:mattkranzler5/paseo-compose-preview
```

Then open a Kotlin file, open the Command Center (Cmd+K or Ctrl+K) and run **Open Compose Preview**.

Plugins are trusted, unsandboxed code. This plugin's server side runs the `android` CLI, which runs Gradle builds of your project on the daemon machine. Read the source before you install it.

## How it works

1. The plugin finds the file's Gradle module and works out a render target:
   - a plain Android application or library module renders directly;
   - other modules, such as Kotlin Multiplatform libraries, render through an application module that depends on them, using `android preview list --all`.
2. `android preview list` builds the target and reports its previews. The plugin keeps the ones in this file, matching the package and the file's Kotlin class name (`ButtonPreviews.kt` → `ButtonPreviewsKt`).
3. `android preview render --daemon` builds again if needed and renders the PNGs, which the panel shows. The renderer stays running between renders and exits after 10 idle minutes.
4. A file watcher re-renders after saves. Builds of one project are queued one at a time, because two builds of the same project at once break each other.

The renderer caches what it has loaded. When a preview's annotation changes (`uiMode`, `widthDp` and so on) or a new preview appears, the plugin restarts it with `android preview release`. That makes the next render a few seconds slower. The renderer is shared, so this also applies to other projects using it.

## Settings

The settings live in **Settings → Plugins → Compose Preview**:

- **Android CLI path:** leave it empty to auto-detect. The plugin uses `~/.local/bin/android`, then `android` on the daemon's `PATH`. **Check the CLI** runs `android --version`.
- **Render automatically on save:** when off, use the panel's refresh button.
- **Re-render when other files change:** when off, only saves of the previewed file render. That helps on a busy machine, or when agents are editing other parts of the project.

## Limits

- Previews only. There are no interactive or animated previews, and no live updates while typing.
- The renderer always paints an opaque background, so previews have no transparency.
- Module paths are assumed to follow folders (`:a:b` lives in `a/b`). Projects that set a custom `projectDir` aren't mapped.
- A build of the same project started outside the plugin can collide with the plugin's build. The plugin retries once.

## Troubleshooting

- **"Rendering needs Compose UI tooling in the app":** add the `ui-tooling` debug dependency shown above to the app module named under the gallery.
- **"No Android application module was found":** previews render through an Android app module, and the project needs one that depends on the file's module.
- **"The Android CLI was not found":** install it, or set its path in settings.
- **Plugin errors:** run `paseo plugin logs paseo-compose-preview`.

## Development

```sh
git clone https://github.com/mattkranzler5/paseo-compose-preview
cd paseo-compose-preview
npm install
npm run typecheck
paseo plugin install "$PWD"
```

After each change, run `npm run typecheck && paseo plugin reload paseo-compose-preview`.

| Path | Purpose |
| --- | --- |
| `index.client.tsx`, `client/` | The panel, gallery cards, toolbar and settings screen (React Native, no DOM) |
| `index.server.ts`, `server/` | Runs the CLI, maps files to Gradle targets, lists and renders previews, queues builds, watches files |
| `shared/` | RPC and subscription contracts, and the settings schema |
