import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { memo, useRef } from "react";
import { ActivityIndicator, Image, Pressable, type StyleProp, Text, View, type ViewStyle } from "react-native";
import { type PreviewImage, type PreviewItem, previewImageRpc } from "../shared/contracts";
import { pngDataUri } from "./images";

export type Zoom = "fit" | "1x" | "2x";

const CARD_PADDING = 10;

/** "widthDp 240 · showBackground" for the parameters worth showing (name and group are shown already). */
function paramSummary(item: PreviewItem | undefined) {
  if (!item) return undefined;
  const parts = Object.entries(item.params)
    .filter(([key]) => key !== "name" && key !== "group")
    .map(([key, value]) => (value === "true" ? key : `${key} ${value}`));
  if (item.provider) parts.push(`values from ${item.provider.slice(item.provider.lastIndexOf(".") + 1)}`);
  return parts.length ? parts.join(" · ") : undefined;
}

/** Display size in px: rendered pixels back to dp, then the zoom; "fit" also shrinks to the width. */
function displaySize(image: PreviewImage, zoom: Zoom, available: number) {
  const dp = 160 / (image.densityDpi || 420);
  const scale = zoom === "2x" ? 2 : 1;
  let width = image.width * dp * scale;
  let height = image.height * dp * scale;
  if (zoom === "fit" && width > available) {
    height = (height * available) / width;
    width = available;
  }
  return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
}

export interface CardProps {
  theme: PluginTheme;
  image: PreviewImage;
  item?: PreviewItem;
  zoom: Zoom;
  /** The card's width, for "fit". */
  width: number;
  style?: StyleProp<ViewStyle>;
  /** Show the group chip; off inside a group's section, whose header names it. */
  showGroup?: boolean;
  onOpenSource?(): void;
}

export const PreviewCard = memo(function PreviewCard({
  theme,
  image,
  item,
  zoom,
  width,
  style,
  showGroup = true,
  onOpenSource,
}: CardProps) {
  const fetchImage = useRpc(previewImageRpc);
  const toast = useToast();
  const query = useQuery({
    queryKey: ["compose-preview-image", image.id],
    queryFn: async () => pngDataUri(await fetchImage({ id: image.id })),
    enabled: image.width > 0,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60_000,
    retry: 1,
  });
  // Keep showing the previous render of this card while the new one loads, instead of flashing.
  const shown = useRef<{ uri: string; image: PreviewImage } | null>(null);
  if (query.data) shown.current = { uri: query.data, image };
  // No new picture to show (the render failed, or its image couldn't be loaded): don't keep the
  // old one beside the error, as if the preview still looked like that.
  else if (image.width === 0 || query.isError) shown.current = null;
  const current = shown.current;
  const available = Math.max(40, width - CARD_PADDING * 2 - 2);
  const size = current ? displaySize(current.image, zoom, available) : null;
  const summary = paramSummary(item);
  const muted = { fontSize: 11, color: theme.colors.foregroundMuted };

  const picture = current && size && (
    <Image
      source={{ uri: current.uri }}
      resizeMode="contain"
      accessibilityLabel={`Preview of ${image.label}`}
      style={{ width: size.width, height: size.height }}
    />
  );

  return (
    <View
      style={[
        {
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 8,
          backgroundColor: theme.colors.surface1,
          overflow: "hidden",
        },
        style,
      ]}
    >
      <Pressable
        onPress={onOpenSource}
        disabled={!onOpenSource}
        accessibilityRole={onOpenSource ? "link" : undefined}
        accessibilityHint={onOpenSource ? "Opens the preview function" : undefined}
        style={({ pressed }) => ({
          paddingHorizontal: CARD_PADDING,
          paddingVertical: 7,
          gap: 2,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        })}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground, flexShrink: 1 }}
            numberOfLines={1}
          >
            {image.label}
          </Text>
          {showGroup && image.group ? (
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 1,
                borderRadius: 4,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text style={muted} numberOfLines={1}>
                {image.group}
              </Text>
            </View>
          ) : null}
          {query.isFetching && current ? <ActivityIndicator size="small" color={theme.colors.foregroundMuted} /> : null}
        </View>
        {summary ? (
          <Text style={muted} numberOfLines={1}>
            {summary}
          </Text>
        ) : null}
      </Pressable>
      <View style={{ padding: CARD_PADDING, alignItems: zoom === "fit" ? "center" : "flex-start" }}>
        {image.error ? (
          <Pressable
            onLongPress={() => void copyText(image.error!).then(() => toast.show("Copied"))}
            style={{ flexDirection: "row", gap: 6, alignItems: "flex-start", alignSelf: "stretch" }}
          >
            <Icon name="TriangleAlert" size={14} color={theme.colors.statusDanger} />
            <Text selectable style={{ fontSize: 12, color: theme.colors.statusDanger, flexShrink: 1 }}>
              {image.error}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Copy error"
              hitSlop={6}
              onPress={() => void copyText(image.error!).then(() => toast.show("Copied"))}
            >
              <Icon name="Copy" size={13} color={theme.colors.foregroundMuted} />
            </Pressable>
          </Pressable>
        ) : null}
        {picture ? (
          size && size.width > available ? (
            <ScrollView horizontal style={{ alignSelf: "stretch" }}>
              {picture}
            </ScrollView>
          ) : (
            picture
          )
        ) : query.isError ? (
          <Text style={{ fontSize: 12, color: theme.colors.statusDanger }}>
            {query.error instanceof Error ? query.error.message : "The image could not be loaded"}
          </Text>
        ) : image.width > 0 ? (
          <View style={{ height: 60, justifyContent: "center" }}>
            <ActivityIndicator color={theme.colors.foregroundMuted} />
          </View>
        ) : null}
      </View>
    </View>
  );
});
