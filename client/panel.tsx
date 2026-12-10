import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginLayoutTab,
  type PluginWorkspaceLayoutState,
  type PluginWorkspacePanelProps,
  useSubscription,
  useTabState,
  useWorkspace,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { z } from "zod";
import {
  type CompileErrorInfo,
  type PreviewImage,
  type PreviewItem,
  type PreviewState,
  previewFileSubscription,
} from "../shared/contracts";
import { PreviewCard, type Zoom } from "./gallery";

const tabStateSchema = z.object({
  /** The file the panel is locked to, or null to follow the focused file tab. */
  pinned: z.string().nullable(),
  zoom: z.enum(["fit", "1x", "2x"]),
  /** Cards stacked, or in columns as wide as the panel allows. Optional: older tabs lack it. */
  layout: z.enum(["list", "grid"]).optional(),
  /** Collapsed group sections, by group name ("" for ungrouped). */
  collapsed: z.array(z.string()).optional(),
});
type TabState = z.infer<typeof tabStateSchema>;
const DEFAULT_TAB_STATE: TabState = { pinned: null, zoom: "fit" };

const MONO = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
});

const FILE_PANEL = "paseo/file";
/** Grid columns are at least this wide; the panel's width decides how many fit. */
const GRID_MIN_COLUMN = 200;
const GAP = 10;
const PADDING = 12;

function filePathOf(tab: PluginLayoutTab | undefined) {
  if (tab?.panelId !== FILE_PANEL) return null;
  const path = tab.params.path;
  return typeof path === "string" && path ? path : null;
}

/**
 * The file tab to follow: the focused tab when it's a file, else null (keep the last one). Also the
 * first visible file tab, for when the panel opens while focus is elsewhere.
 */
function selectFiles(state: PluginWorkspaceLayoutState) {
  const byId = new Map(state.tabs.map((tab) => [tab.id, tab]));
  const focused = filePathOf(state.focusedTabId ? byId.get(state.focusedTabId) : undefined);
  let visible: string | null = null;
  for (const pane of state.panes) {
    if (pane.kind !== "main" || !pane.activeTabId) continue;
    visible = filePathOf(byId.get(pane.activeTabId));
    if (visible) break;
  }
  return { focused, visible };
}

function isAbsolute(path: string) {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

function joinPath(dir: string, path: string) {
  return `${dir.replace(/[\\/]+$/, "")}/${path.replace(/^\.?[\\/]+/, "")}`;
}

function baseName(path: string) {
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

interface Status {
  state: PreviewState;
  message?: string;
  at: number;
  errors?: CompileErrorInfo[];
  details?: string;
  log?: string;
}

interface Rendered {
  revision: number;
  images: PreviewImage[];
  elapsedMs: number;
}

function formatTime(at: number) {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export function PreviewPanel({ workspaceId, tab, theme }: PluginWorkspacePanelProps) {
  const [state, setState] = useTabState(tab, tabStateSchema, DEFAULT_TAB_STATE);
  const cardLayout = state.layout ?? "list";
  const update = useCallback((patch: Partial<TabState>) => setState({ ...state, ...patch }), [state, setState]);
  const directory = useWorkspace(workspaceId, (w) => w.directory);
  const layout = useWorkspaceLayout(workspaceId);
  const files = useWorkspaceLayout(workspaceId, selectFiles);

  // Follow the focused file tab; keep the last one while focus is on something else.
  const [followed, setFollowed] = useState<string | null>(() => files.focused ?? files.visible);
  useEffect(() => {
    if (files.focused) setFollowed(files.focused);
    else setFollowed((current) => current ?? files.visible);
  }, [files.focused, files.visible]);

  const tabPath = state.pinned ?? followed;
  const filePath = tabPath && directory && !isAbsolute(tabPath) ? joinPath(directory, tabPath) : tabPath;
  const fileName = filePath ? baseName(filePath) : null;
  const isKotlin = !!fileName?.endsWith(".kt");

  const { setTitle } = tab;
  useEffect(() => {
    setTitle(fileName && isKotlin ? `Preview · ${fileName}` : null);
  }, [fileName, isKotlin, setTitle]);

  const [refresh, setRefresh] = useState(0);
  const [status, setStatus] = useState<Status | null>(null);
  const [items, setItems] = useState<PreviewItem[] | null>(null);
  const [target, setTarget] = useState<string | undefined>();
  const [rendered, setRendered] = useState<Rendered | null>(null);

  // A different file starts from nothing; a refresh of the same file keeps the last images.
  const [shownFile, setShownFile] = useState(filePath);
  if (shownFile !== filePath) {
    setShownFile(filePath);
    setStatus(null);
    setItems(null);
    setRendered(null);
    setTarget(undefined);
  }

  const subscribedPath = isKotlin && filePath ? filePath : "";
  useSubscription(previewFileSubscription, { filePath: subscribedPath, refresh }, (event) => {
    if (event.type === "status") {
      setStatus({
        state: event.state,
        message: event.message,
        at: event.at,
        errors: event.errors,
        details: event.details,
        log: event.log,
      });
    } else if (event.type === "previews") {
      setItems(event.items);
      setTarget(event.target);
      if (event.items.length === 0) setRendered(null);
    } else {
      setRendered({ revision: event.revision, images: event.images, elapsedMs: event.elapsedMs });
    }
  });

  const busy = status?.state === "building" || status?.state === "rendering" || status?.state === "queued";
  const now = useNow(busy);

  const openFile = useCallback(
    (path: string, line?: number, lineEnd?: number) => {
      // Open it the way file tabs name it: relative to the workspace when they are.
      const relative =
        tabPath && !isAbsolute(tabPath) && directory && path.startsWith(`${directory.replace(/[\\/]+$/, "")}/`)
          ? path.slice(directory.replace(/[\\/]+$/, "").length + 1)
          : path;
      try {
        layout.open({
          panelId: FILE_PANEL,
          params: { path: relative, lineStart: line, lineEnd: line !== undefined && lineEnd !== undefined && lineEnd >= line ? lineEnd : undefined },
        });
      } catch {
        // The workspace isn't on this client any more.
      }
    },
    [layout, tabPath, directory],
  );

  const itemsByKey = useMemo(() => new Map((items ?? []).map((item) => [item.key, item])), [items]);
  const [width, setWidth] = useState(0);

  const muted = { fontSize: 12, color: theme.colors.foregroundMuted };

  let body: ReactNode;
  if (!filePath) {
    body = <Empty theme={theme} icon="FileCode" text="Open a Kotlin file with @Preview functions" />;
  } else if (!isKotlin) {
    body = <Empty theme={theme} icon="FileCode" text={`${fileName} isn't a Kotlin file. Open a Kotlin file with @Preview functions.`} />;
  } else if (status?.state === "idle" && !rendered) {
    body = <Empty theme={theme} icon="Eye" text={status.message ?? `No previews in ${fileName}`} />;
  } else if (!rendered && status?.state !== "error") {
    body = (
      <View style={{ padding: 12, gap: 8 }}>
        {(items ?? []).map((item) => (
          <View
            key={item.key}
            style={{
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 8,
              padding: 10,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>
              {item.name ?? item.functionName}
            </Text>
          </View>
        ))}
      </View>
    );
  } else {
    const faded = status?.state === "error";
    const inner = Math.max(0, width - PADDING * 2);
    const columns = cardLayout === "grid" ? Math.max(1, Math.floor((inner + GAP) / (GRID_MIN_COLUMN + GAP))) : 1;
    const cardWidth = columns > 1 ? Math.floor((inner - GAP * (columns - 1)) / columns) : inner;
    const sections = groupSections(rendered?.images ?? []);
    const collapsed = new Set(state.collapsed ?? []);
    const cards = (images: PreviewImage[], showGroup: boolean) => (
      <View
        style={{
          gap: GAP,
          ...(columns > 1 ? { flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start" } : null),
        }}
      >
        {images.map((image) => {
          const item = image.key ? itemsByKey.get(image.key) : undefined;
          return (
            <PreviewCard
              key={`${image.previewId}#${image.index}`}
              theme={theme}
              image={image}
              item={item}
              zoom={state.zoom}
              width={cardWidth}
              showGroup={showGroup}
              style={columns > 1 ? { width: cardWidth } : undefined}
              onOpenSource={
                filePath ? () => openFile(filePath, item?.startLine ?? item?.line, item?.endLine) : undefined
              }
            />
          );
        })}
      </View>
    );
    body = (
      <View style={{ padding: PADDING, gap: GAP }}>
        {status?.state === "error" ? <ErrorBox theme={theme} status={status} onOpen={openFile} /> : null}
        <View style={{ gap: GAP, opacity: faded ? 0.45 : 1 }}>
          {sections
            ? sections.map((section) => {
                const isCollapsed = collapsed.has(section.id);
                return (
                  <View key={section.id} style={{ gap: GAP }}>
                    <SectionHeader
                      theme={theme}
                      title={section.title}
                      count={section.images.length}
                      collapsed={isCollapsed}
                      onPress={() => {
                        const next = new Set(collapsed);
                        if (isCollapsed) next.delete(section.id);
                        else next.add(section.id);
                        update({ collapsed: [...next] });
                      }}
                    />
                    {isCollapsed ? null : cards(section.images, false)}
                  </View>
                );
              })
            : cards(rendered?.images ?? [], true)}
        </View>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <Toolbar
        theme={theme}
        fileName={isKotlin ? fileName : null}
        target={target}
        status={status}
        rendered={rendered}
        now={now}
        pinned={state.pinned !== null}
        onTogglePin={() => update({ pinned: state.pinned ? null : (filePath && tabPath) || null })}
        zoom={state.zoom}
        onZoom={(zoom) => update({ zoom })}
        layout={cardLayout}
        onToggleLayout={() => update({ layout: cardLayout === "grid" ? "list" : "grid" })}
        onRefresh={() => setRefresh((n) => n + 1)}
        canRefresh={isKotlin}
      />
      <ScrollView
        style={{ flex: 1 }}
        onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
        contentContainerStyle={{ flexGrow: 1 }}
      >
        {body}
      </ScrollView>
      {target && rendered ? (
        <Text style={[muted, { fontSize: 11, paddingHorizontal: 12, paddingVertical: 4 }]} numberOfLines={1}>
          Rendered through {target}
        </Text>
      ) : null}
    </View>
  );
}

interface Section {
  /** The group name, or "" for previews without one. */
  id: string;
  title: string;
  images: PreviewImage[];
}

/**
 * Sections by @Preview group, in the order each group first appears in the file, or null when no
 * preview has a group (then there is nothing to group by).
 */
function groupSections(images: PreviewImage[]): Section[] | null {
  if (!images.some((image) => image.group)) return null;
  const sections = new Map<string, Section>();
  for (const image of images) {
    const id = image.group ?? "";
    let section = sections.get(id);
    if (!section) {
      section = { id, title: id || "Ungrouped", images: [] };
      sections.set(id, section);
    }
    section.images.push(image);
  }
  return [...sections.values()];
}

function SectionHeader({
  theme,
  title,
  count,
  collapsed,
  onPress,
}: {
  theme: PluginTheme;
  title: string;
  count: number;
  collapsed: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ expanded: !collapsed }}
      accessibilityLabel={`${title}, ${count} preview${count === 1 ? "" : "s"}`}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingVertical: 4,
        paddingHorizontal: 2,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        opacity: pressed ? 0.7 : 1,
      })}
    >
      <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={14} color={theme.colors.foregroundMuted} />
      <Text
        style={{ fontSize: 12, lineHeight: 16, fontWeight: "600", color: theme.colors.foreground, flexShrink: 1 }}
        numberOfLines={1}
      >
        {title}
      </Text>
      <View
        style={{
          minWidth: 18,
          height: 16,
          paddingHorizontal: 5,
          borderRadius: 8,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: theme.colors.surface2,
        }}
      >
        <Text
          style={{
            fontSize: 10,
            lineHeight: 12,
            fontWeight: "600",
            color: theme.colors.foregroundMuted,
            fontVariant: ["tabular-nums"],
          }}
        >
          {count}
        </Text>
      </View>
    </Pressable>
  );
}

function Empty({ theme, icon, text }: { theme: PluginTheme; icon: string; text: string }) {
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 10 }}>
      <Icon name={icon} size={22} color={theme.colors.foregroundMuted} />
      <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted, textAlign: "center" }}>{text}</Text>
    </View>
  );
}

function ErrorBox({
  theme,
  status,
  onOpen,
}: {
  theme: PluginTheme;
  status: Status;
  onOpen(path: string, line?: number): void;
}) {
  const toast = useToast();
  const [expanded, setExpanded] = useState(false);
  const copyAll = () => {
    const text = [
      status.message,
      ...(status.errors ?? []).map((e) => `${e.path}:${e.line}:${e.column} ${e.message}`),
      status.details && !status.errors?.length ? status.details : undefined,
      status.log ? `Build log: ${status.log}` : undefined,
    ]
      .filter(Boolean)
      .join("\n");
    void copyText(text).then(() => toast.show("Copied"));
  };
  const mono = { fontFamily: MONO, fontSize: 11, color: theme.colors.foreground };
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        borderRadius: 8,
        padding: 10,
        gap: 8,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
        <Icon name="TriangleAlert" size={14} color={theme.colors.statusDanger} />
        <Text selectable style={{ flex: 1, fontSize: 12, fontWeight: "600", color: theme.colors.statusDanger }}>
          {status.message ?? "The build failed"}
        </Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Copy error" hitSlop={6} onPress={copyAll}>
          <Icon name="Copy" size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>
      {(status.errors ?? []).map((error, i) => (
        <Pressable
          key={`${error.path}:${error.line}:${error.column}:${i}`}
          onPress={() => onOpen(error.path, error.line)}
          accessibilityRole="link"
          style={({ pressed }) => ({
            gap: 2,
            padding: 4,
            borderRadius: 4,
            backgroundColor: pressed ? theme.colors.surface2 : "transparent",
          })}
        >
          <Text style={[mono, { color: theme.colors.accent }]} numberOfLines={1}>
            {baseName(error.path)}:{error.line}:{error.column}
          </Text>
          <Text selectable style={mono}>
            {error.message}
          </Text>
        </Pressable>
      ))}
      {!status.errors?.length && status.details && status.details !== status.message ? (
        <View style={{ gap: 4 }}>
          <Pressable onPress={() => setExpanded((e) => !e)} accessibilityRole="button">
            <Text style={{ fontSize: 11, color: theme.colors.accent }}>{expanded ? "Hide details" : "Show details"}</Text>
          </Pressable>
          {expanded ? (
            <ScrollView horizontal style={{ maxHeight: 240 }}>
              <Text selectable style={mono}>
                {status.details}
              </Text>
            </ScrollView>
          ) : null}
        </View>
      ) : null}
      {status.log ? (
        <Text selectable style={{ fontSize: 11, color: theme.colors.foregroundMuted }} numberOfLines={2}>
          Build log: {status.log}
        </Text>
      ) : null}
    </View>
  );
}

function IconButton({
  theme,
  icon,
  label,
  onPress,
  active,
  disabled,
}: {
  theme: PluginTheme;
  icon: string;
  label: string;
  onPress(): void;
  active?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active, disabled }}
      onPress={onPress}
      disabled={disabled}
      hitSlop={6}
      style={{
        padding: 5,
        borderRadius: 6,
        opacity: disabled ? 0.4 : 1,
        backgroundColor: active ? theme.colors.surface2 : "transparent",
      }}
    >
      <Icon name={icon} size={15} color={active ? theme.colors.accent : theme.colors.foregroundMuted} />
    </Pressable>
  );
}

const ZOOMS: { value: Zoom; label: string }[] = [
  { value: "fit", label: "Fit" },
  { value: "1x", label: "1x" },
  { value: "2x", label: "2x" },
];

function statusLine(status: Status | null, rendered: Rendered | null, now: number) {
  if (!status) return { text: "Starting…", tone: "muted" as const };
  const seconds = Math.max(0, Math.round((now - status.at) / 1000));
  switch (status.state) {
    case "queued":
    case "building":
    case "rendering":
      return { text: `${status.message ?? "Working…"}${seconds >= 2 ? ` ${seconds}s` : ""}`, tone: "busy" as const };
    case "ready":
      return {
        text: `Ready · ${formatTime(status.at)}${rendered ? ` · ${(rendered.elapsedMs / 1000).toFixed(1)}s` : ""}`,
        tone: "ok" as const,
      };
    case "error":
      return { text: status.message ?? "Failed", tone: "error" as const };
    default:
      return { text: status.message ?? "", tone: "muted" as const };
  }
}

function Toolbar(props: {
  theme: PluginTheme;
  fileName: string | null;
  target?: string;
  status: Status | null;
  rendered: Rendered | null;
  now: number;
  pinned: boolean;
  onTogglePin(): void;
  zoom: Zoom;
  onZoom(zoom: Zoom): void;
  layout: "list" | "grid";
  onToggleLayout(): void;
  onRefresh(): void;
  canRefresh: boolean;
}) {
  const { theme } = props;
  const line = props.fileName ? statusLine(props.status, props.rendered, props.now) : null;
  const dot =
    line?.tone === "ok"
      ? theme.colors.statusSuccess
      : line?.tone === "error"
        ? theme.colors.statusDanger
        : line?.tone === "busy"
          ? theme.colors.statusWarning
          : theme.colors.foregroundMuted;
  return (
    <View
      style={{
        gap: 6,
        paddingHorizontal: 8,
        paddingVertical: 6,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <Icon name="FileCode" size={14} color={theme.colors.foregroundMuted} />
        <Text
          style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground, flexShrink: 1 }}
          numberOfLines={1}
        >
          {props.fileName ?? "No Kotlin file"}
        </Text>
        <View style={{ flex: 1 }} />
        <IconButton
          theme={theme}
          icon={props.layout === "grid" ? "List" : "LayoutGrid"}
          label={props.layout === "grid" ? "Show as a list" : "Show as a grid"}
          onPress={props.onToggleLayout}
        />
        <IconButton
          theme={theme}
          icon="Pin"
          label={props.pinned ? "Unpin: follow the open file" : "Pin to this file"}
          active={props.pinned}
          disabled={!props.fileName && !props.pinned}
          onPress={props.onTogglePin}
        />
        <IconButton
          theme={theme}
          icon="RefreshCw"
          label="Build and render again"
          disabled={!props.canRefresh}
          onPress={props.onRefresh}
        />
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        {line ? (
          <>
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: dot }} />
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted, flexShrink: 1 }} numberOfLines={1}>
              {line.text}
            </Text>
          </>
        ) : null}
        <View style={{ flex: 1 }} />
        <View
          style={{
            flexDirection: "row",
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 6,
            overflow: "hidden",
          }}
        >
          {ZOOMS.map((zoom) => {
            const selected = props.zoom === zoom.value;
            return (
              <Pressable
                key={zoom.value}
                accessibilityRole="button"
                accessibilityLabel={`Zoom ${zoom.label}`}
                accessibilityState={{ selected }}
                onPress={() => props.onZoom(zoom.value)}
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 2,
                  backgroundColor: selected ? theme.colors.surface2 : "transparent",
                }}
              >
                <Text
                  style={{
                    fontSize: 11,
                    color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontWeight: selected ? "600" : "400",
                  }}
                >
                  {zoom.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    </View>
  );
}
