# Compose Preview

Compose Preview renders the Jetpack Compose `@Preview` functions of the Kotlin file you have open, in a Paseo panel. It renders them again when you save, so you can see UI changes beside the agent that is making them. The panel opens in the Explorer side area or as a workspace tab.

## How it works

The plugin uses the Android CLI's preview renderer, which builds your project with Gradle and renders previews to images without a device, an emulator or Android Studio. Previews in Compose Multiplatform shared code render through an Android app module that depends on them.

## Setup

- Install the Android CLI (`android`) on the machine that runs the Paseo daemon. The plugin finds it in `~/.local/bin` or on `PATH`, or you can set its path in Settings → Plugins → Compose Preview. The first render downloads the CLI's preview renderer, about 280 MB.
- The project needs an Android application module with Compose UI tooling as a debug dependency: `debugImplementation("androidx.compose.ui:ui-tooling")`. If it's missing, the panel says so.

## Capabilities

- Follows the focused Kotlin file, or stays pinned to one file.
- Shows each multipreview annotation and each `@PreviewParameter` value as its own card, in collapsible sections by preview group.
- Shows the previews as a list or a grid, at fit, 1x or 2x zoom.
- Tap a preview's title to open its source with the function highlighted.
- Compile errors link to the line, and render errors show on their card. The last good images stay visible until the build works again.
- Settings: the CLI path, rendering on save, and whether saves of other files in the project also re-render.

## Data

The plugin runs Gradle builds of your project and the Android CLI on the daemon machine. Rendered images stay in memory there and go only to the Paseo apps connected to your daemon. Nothing is sent anywhere else, apart from the CLI's own downloads of its renderer.
