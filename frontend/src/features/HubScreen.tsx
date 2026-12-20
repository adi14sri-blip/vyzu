import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import Animated, { FadeInDown } from "react-native-reanimated";
import { AppButton, GlassSurface, Pill, SectionHeading } from "../components/Primitives";
import {
  fetchHubEvents,
  fetchHubGroups,
  fetchHubListings,
  joinHubGroup,
  rsvpHubEvent,
  saveHubListing,
  unsaveHubListing,
  type HubEvent,
  type HubGroup,
  type HubListing
} from "../services/api";
import { colors, radius, spacing } from "../theme/tokens";
import { webVerticalScrollStyle } from "../theme/web-scroll";

type HubSection = "For you" | "Groups" | "Marketplace" | "Events";

const PALETTES: ReadonlyArray<readonly [string, string]> = [
  ["#6D28D9", "#A21CAF"],
  ["#047857", "#0891B2"],
  ["#C2410C", "#BE123C"],
  ["#1E1B4B", "#4C1D95"],
  ["#134E4A", "#155E75"],
  ["#881337", "#9D174D"],
  ["#312E81", "#6D28D9"],
  ["#7C2D12", "#9A3412"]
];

function paletteFor(id: string): readonly [string, string] {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) hash = (hash * 33 + id.charCodeAt(index)) >>> 0;
  return PALETTES[hash % PALETTES.length]!;
}

function initialsFor(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "V";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
}

function formatPrice(listing: HubListing): string {
  const numeric = typeof listing.price === "number" ? listing.price : Number(listing.price);
  if (!Number.isFinite(numeric)) return `${listing.currency} ${listing.price}`;
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: listing.currency || "USD", maximumFractionDigits: 2 }).format(numeric);
  } catch {
    return `${listing.currency} ${numeric.toFixed(2)}`;
  }
}

function eventDateParts(startsAt: string): { day: string; date: string } {
  const date = new Date(startsAt);
  if (!Number.isFinite(date.getTime())) return { day: "TBD", date: "–" };
  const day = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"][date.getDay()] ?? "TBD";
  return { day, date: String(date.getDate()) };
}

function eventTimeLabel(startsAt: string, onlineUrl: string | null): string {
  const date = new Date(startsAt);
  const time = Number.isFinite(date.getTime())
    ? date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : "Date to be announced";
  return onlineUrl ? `Online · ${time}` : time;
}

const groupIcon = (mode: string): "people-outline" | "chatbubbles-outline" | "book-outline" =>
  mode === "CHAT" ? "chatbubbles-outline" : mode === "FORUM" ? "book-outline" : "people-outline";

const listingIcon = (category: string): "camera-outline" | "cafe-outline" | "flower-outline" | "pricetag-outline" => {
  const value = category.toLowerCase();
  if (value.includes("photo")) return "camera-outline";
  if (value.includes("home") || value.includes("kitchen")) return "cafe-outline";
  if (value.includes("garden") || value.includes("plant")) return "flower-outline";
  return "pricetag-outline";
};

export function HubScreen({
  authenticated,
  onSignIn,
  onNotice
}: {
  authenticated: boolean;
  onSignIn: () => void;
  onNotice: (message: string) => void;
}) {
  const [section, setSection] = useState<HubSection>("For you");
  const [category, setCategory] = useState("For you");
  const [saved, setSaved] = useState<Set<string>>(new Set());
  const [joined, setJoined] = useState<Set<string>>(new Set());
  const [rsvped, setRsvped] = useState<Set<string>>(new Set());
  const [groups, setGroups] = useState<HubGroup[]>([]);
  const [listings, setListings] = useState<HubListing[]>([]);
  const [events, setEvents] = useState<HubEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const { width } = useWindowDimensions();
  const compact = width < 360;
  const maxWidth = width > 800 ? 720 : 620;
  const sections: HubSection[] = ["For you", "Groups", "Marketplace", "Events"];

  useEffect(() => {
    if (!authenticated) {
      setGroups([]);
      setListings([]);
      setEvents([]);
      setLoading(false);
      setLoadError(null);
      return;
    }
    let active = true;
    setLoading(true);
    setLoadError(null);
    void Promise.all([fetchHubGroups(), fetchHubListings(), fetchHubEvents()])
      .then(([groupResult, listingResult, eventResult]) => {
        if (!active) return;
        setGroups(groupResult.items);
        setListings(listingResult.items);
        setEvents(eventResult.items);
      })
      .catch((cause: unknown) => {
        if (active) setLoadError(cause instanceof Error ? cause.message : "Could not load the Hub.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [authenticated, refreshKey]);

  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
  const visibleGroups = useMemo(() => groups.filter((group) =>
    !normalizedQuery || [group.name, group.description ?? "", group.mode].some((value) => value.toLocaleLowerCase().includes(normalizedQuery))
  ), [groups, normalizedQuery]);
  const visibleListings = useMemo(() => listings.filter((listing) =>
    (category === "For you" || listing.category.toLowerCase().includes(category.toLowerCase())) &&
    (!normalizedQuery || [listing.title, listing.category, listing.description, listing.locationName ?? ""].some((value) => value.toLocaleLowerCase().includes(normalizedQuery)))
  ), [category, listings, normalizedQuery]);
  const visibleEvents = useMemo(() => events.filter((event) =>
    !normalizedQuery || [event.title, event.host?.displayName ?? "", event.locationName ?? ""].some((value) => value.toLocaleLowerCase().includes(normalizedQuery))
  ), [events, normalizedQuery]);
  const hasSearchResults =
    ((section === "For you" || section === "Groups") && visibleGroups.length > 0) ||
    ((section === "For you" || section === "Marketplace") && visibleListings.length > 0) ||
    ((section === "For you" || section === "Events") && visibleEvents.length > 0);

  const handleJoinGroup = useCallback(async (group: HubGroup) => {
    if (!authenticated) {
      onSignIn();
      return;
    }
    if (joined.has(group.id)) {
      onNotice(`You’re already part of ${group.name}.`);
      return;
    }
    setJoined((current) => new Set(current).add(group.id));
    setGroups((current) => current.map((item) => item.id === group.id
      ? { ...item, _count: { members: (item._count?.members ?? 0) + 1, posts: item._count?.posts ?? 0 } }
      : item));
    try {
      await joinHubGroup(group.id);
      onNotice(`Joined ${group.name}.`);
    } catch (cause) {
      setJoined((current) => {
        const next = new Set(current);
        next.delete(group.id);
        return next;
      });
      setGroups((current) => current.map((item) => item.id === group.id
        ? { ...item, _count: { members: Math.max(0, (item._count?.members ?? 1) - 1), posts: item._count?.posts ?? 0 } }
        : item));
      onNotice(cause instanceof Error ? cause.message : "Could not join that group.");
    }
  }, [authenticated, joined, onNotice, onSignIn]);

  const handleToggleSave = useCallback(async (listing: HubListing) => {
    if (!authenticated) {
      onSignIn();
      return;
    }
    const wasSaved = saved.has(listing.id);
    setSaved((current) => {
      const next = new Set(current);
      if (wasSaved) next.delete(listing.id);
      else next.add(listing.id);
      return next;
    });
    try {
      if (wasSaved) await unsaveHubListing(listing.id);
      else await saveHubListing(listing.id);
    } catch (cause) {
      setSaved((current) => {
        const next = new Set(current);
        if (wasSaved) next.add(listing.id);
        else next.delete(listing.id);
        return next;
      });
      onNotice(cause instanceof Error ? cause.message : "Could not update saved listings.");
    }
  }, [authenticated, onNotice, onSignIn, saved]);

  const handleRsvp = useCallback(async (event: HubEvent) => {
    if (!authenticated) {
      onSignIn();
      return;
    }
    if (rsvped.has(event.id)) {
      onNotice(`You’re already going to ${event.title}.`);
      return;
    }
    setRsvped((current) => new Set(current).add(event.id));
    setEvents((current) => current.map((item) => item.id === event.id
      ? { ...item, _count: { rsvps: (item._count?.rsvps ?? 0) + 1 } }
      : item));
    try {
      await rsvpHubEvent(event.id, "GOING");
      onNotice(`You’re going to ${event.title}.`);
    } catch (cause) {
      setRsvped((current) => {
        const next = new Set(current);
        next.delete(event.id);
        return next;
      });
      setEvents((current) => current.map((item) => item.id === event.id
        ? { ...item, _count: { rsvps: Math.max(0, (item._count?.rsvps ?? 1) - 1) } }
        : item));
      onNotice(cause instanceof Error ? cause.message : "Could not RSVP to that event.");
    }
  }, [authenticated, onNotice, onSignIn, rsvped]);

  const categories = useMemo(
    () => ["For you", ...new Set(listings.map((listing) => listing.category))].slice(0, 7),
    [listings]
  );

  const renderEmpty = (icon: "people-outline" | "storefront-outline" | "calendar-outline", title: string, copy: string) => (
    <View style={styles.emptyCard}>
      <Ionicons name={icon} size={24} color={colors.violetLight} />
      <Text style={styles.emptyTitle}>{title}</Text>
      <Text style={styles.emptyCopy}>{copy}</Text>
    </View>
  );

  return (
    <ScrollView style={[styles.root, webVerticalScrollStyle]} contentContainerStyle={[styles.content, { maxWidth, paddingHorizontal: Math.max(10, Math.min(spacing.md, width * 0.05)) }]} showsVerticalScrollIndicator>
      <View style={styles.header}>
        <View><Text style={styles.overline}>YOUR LITTLE CORNER OF</Text><Text style={styles.title}>The Hub <Text style={{ color: colors.violetLight }}>✳</Text></Text></View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={searchOpen ? "Close Hub search" : "Search the Hub"}
          onPress={() => {
            setSearchOpen((open) => !open);
            setSearchQuery("");
          }}
          style={styles.searchButton}
        ><Ionicons name={searchOpen ? "close-outline" : "search-outline"} size={19} color={colors.text} /></Pressable>
      </View>
      {searchOpen ? (
        <View style={styles.searchField}>
          <Ionicons name="search-outline" size={17} color={colors.textQuiet} />
          <TextInput
            accessibilityLabel="Search groups, listings, and events"
            autoFocus
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="Search groups, listings, and events"
            placeholderTextColor={colors.textQuiet}
            returnKeyType="search"
            autoCapitalize="none"
            style={styles.searchInput}
          />
          {searchQuery ? <Pressable accessibilityLabel="Clear search" onPress={() => setSearchQuery("")} hitSlop={8}><Ionicons name="close-circle" size={17} color={colors.textQuiet} /></Pressable> : null}
        </View>
      ) : null}
      {authenticated && loading ? (
        <View style={styles.loadingRow}><ActivityIndicator color={colors.violetLight} /><Text style={styles.loadingText}>Loading the Hub…</Text></View>
      ) : null}
      {authenticated && loadError ? (
        <View style={styles.emptyCard}>
          <Ionicons name="cloud-offline-outline" size={24} color={colors.violetLight} />
          <Text style={styles.emptyTitle}>The Hub couldn’t load</Text>
          <Text style={styles.emptyCopy}>{loadError}</Text>
          <Pressable onPress={() => setRefreshKey((value) => value + 1)} style={styles.retryButton}><Text style={styles.retryText}>Try again</Text></Pressable>
        </View>
      ) : null}
      {!authenticated ? (
        <View style={styles.emptyCard}>
          <Ionicons name="lock-closed-outline" size={24} color={colors.violetLight} />
          <Text style={styles.emptyTitle}>Sign in to explore the Hub</Text>
          <Text style={styles.emptyCopy}>Join real groups, browse marketplace listings, and RSVP to events hosted by the Vyzu community.</Text>
          <Pressable onPress={onSignIn} style={styles.retryButton}><Text style={styles.retryText}>Sign in</Text></Pressable>
        </View>
      ) : null}
      {normalizedQuery && !hasSearchResults && !loading ? (
        <View style={styles.emptySearch}><Ionicons name="search-outline" size={22} color={colors.violetLight} /><Text style={styles.emptySearchTitle}>Nothing found in {section.toLowerCase()}</Text><Text style={styles.emptySearchCopy}>Try a different name, topic, or location.</Text></View>
      ) : null}
      <Text style={styles.intro}>Find your people, your next find, or a reason to get together.</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabRail}>
        {sections.map((item) => <Pressable key={item} onPress={() => setSection(item)} style={[styles.sectionTab, section === item && styles.sectionTabActive]}><Text style={[styles.sectionTabText, section === item && styles.sectionTabTextActive]}>{item}</Text></Pressable>)}
      </ScrollView>

      {authenticated && !loadError && (section === "For you" || section === "Groups") ? (
        <View style={styles.section}>
          <SectionHeading title="Spaces that feel like yours" action="Explore all" onAction={() => setSection("Groups")} />
          {visibleGroups.length === 0 && !loading ? renderEmpty("people-outline", "No groups yet", "Start a public group and invite people who share your interests.") : null}
          {visibleGroups.slice(0, section === "Groups" ? visibleGroups.length : 2).map((group, index) => {
            const palette = paletteFor(group.id);
            const isJoined = joined.has(group.id);
            return (
              <Animated.View key={group.id} entering={FadeInDown.delay(Math.min(index, 6) * 60).duration(340)}>
                <GlassSurface intensity={18} style={StyleSheet.flatten([styles.groupCard, compact && styles.groupCardCompact])}>
                  <View style={[styles.groupCardContent, compact && styles.groupCardContentCompact]}>
                    <LinearGradient colors={[...palette]} style={[styles.groupCover, compact && styles.groupCoverCompact]}>
                      <View style={styles.coverOrb} />
                      <Ionicons name={groupIcon(group.mode)} size={28} color="rgba(255,255,255,0.88)" />
                      <Text style={styles.groupInitials}>{initialsFor(group.name)}</Text>
                      <View style={styles.groupCoverBadge}>
                        <Ionicons name="people" size={11} color="#FFFFFF" />
                        <Text style={styles.badgeText}>{(group._count?.members ?? 0).toLocaleString()}</Text>
                      </View>
                    </LinearGradient>
                    <View style={[styles.groupInfo, compact && styles.groupInfoCompact]}>
                      <Text style={styles.groupTag}>{group.mode}</Text>
                      <Text numberOfLines={2} style={styles.groupTitle}>{group.name}</Text>
                      <Text numberOfLines={2} style={styles.groupActivity}>
                        {group.description?.trim() || `${group._count?.posts ?? 0} ${(group._count?.posts ?? 0) === 1 ? "post" : "posts"} · ${(group._count?.members ?? 0).toLocaleString()} members`}
                      </Text>
                      <AppButton
                        title={isJoined ? "Joined" : "Meet the group"}
                        variant="outline"
                        onPress={() => { void handleJoinGroup(group); }}
                        style={styles.joinButton}
                        icon={<Ionicons name={isJoined ? "checkmark" : "add"} size={15} color={colors.text} />}
                      />
                    </View>
                  </View>
                </GlassSurface>
              </Animated.View>
            );
          })}
        </View>
      ) : null}

      {authenticated && !loadError && (section === "For you" || section === "Marketplace") ? (
        <View style={styles.section}>
          <SectionHeading title="Good things, close by" action="Marketplace" onAction={() => setSection("Marketplace")} />
          {categories.length > 1 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterRail}>
              {categories.map((item) => <Pill key={item} label={item} active={category === item} onPress={() => setCategory(item)} />)}
            </ScrollView>
          ) : null}
          {visibleListings.length === 0 && !loading ? renderEmpty("storefront-outline", "No listings yet", "When people list things for sale, they’ll show up here.") : null}
          <View style={styles.listingGrid}>
            {visibleListings.slice(0, section === "For you" ? 4 : visibleListings.length).map((item, index) => {
              const palette = paletteFor(item.id);
              const isSaved = saved.has(item.id);
              return (
                <Animated.View key={item.id} entering={FadeInDown.delay(Math.min(index, 6) * 50).duration(320)} style={[styles.listingCell, compact && styles.listingCellCompact]}>
                  <GlassSurface intensity={14} style={StyleSheet.flatten([styles.listingCard, compact && styles.listingCardCompact])}>
                    <LinearGradient colors={[...palette]} style={styles.listingArtwork}>
                      <View style={styles.listingHalo} />
                      <Ionicons name={listingIcon(item.category)} size={44} color="rgba(255,255,255,0.88)" />
                      <Pressable
                        onPress={() => { void handleToggleSave(item); }}
                        style={styles.saveListing}
                        accessibilityRole="button"
                        accessibilityLabel={isSaved ? `Remove ${item.title} from saved` : `Save ${item.title}`}
                      >
                        <Ionicons name={isSaved ? "heart" : "heart-outline"} size={17} color={isSaved ? colors.rose : "#FFFFFF"} />
                      </Pressable>
                      <View style={styles.priceTag}><Text style={styles.priceText}>{formatPrice(item)}</Text></View>
                    </LinearGradient>
                    <View style={styles.listingInfo}>
                      <Text numberOfLines={1} style={styles.listingTitle}>{item.title}</Text>
                      <Text numberOfLines={1} style={styles.listingMeta}>{item.category}{item.seller ? ` · ${item.seller.displayName}` : ""}</Text>
                      <View style={styles.locationRow}>
                        <Ionicons name="location-outline" size={11} color={colors.cyan} />
                        <Text numberOfLines={1} style={styles.locationText}>{item.locationName ?? "Location not set"}</Text>
                      </View>
                    </View>
                  </GlassSurface>
                </Animated.View>
              );
            })}
          </View>
          <AppButton title="List something lovely" variant="outline" onPress={() => onNotice("Creating marketplace listings inside the app is coming soon.")} icon={<Ionicons name="add-circle-outline" size={17} color={colors.text} />} style={{ marginTop: 10 }} />
        </View>
      ) : null}

      {authenticated && !loadError && (section === "For you" || section === "Events") ? (
        <View style={styles.section}>
          <SectionHeading title="Reasons to get together" action="Events" onAction={() => setSection("Events")} />
          {visibleEvents.length === 0 && !loading ? renderEmpty("calendar-outline", "No upcoming events yet", "Host something — a supper club, a workshop, or a walk.") : null}
          {visibleEvents.slice(0, section === "For you" ? 2 : visibleEvents.length).map((event, index) => {
            const palette = paletteFor(event.id);
            const { day, date } = eventDateParts(event.startsAt);
            const going = (event._count?.rsvps ?? 0) + (rsvped.has(event.id) ? 0 : 0);
            return (
              <Animated.View key={event.id} entering={FadeInDown.delay(Math.min(index, 6) * 60).duration(340)}>
                <GlassSurface intensity={16} style={styles.eventCard}>
                  <LinearGradient colors={[...palette]} style={styles.eventArt}>
                    <View style={styles.eventDate}><Text style={styles.eventDay}>{day}</Text><Text style={styles.eventDateText}>{date}</Text></View>
                    <View style={styles.eventGlow} />
                    <Ionicons name={index === 0 ? "restaurant-outline" : "color-palette-outline"} size={30} color="rgba(255,255,255,0.84)" />
                  </LinearGradient>
                  <View style={styles.eventInfo}>
                    <Text numberOfLines={2} style={styles.eventTitle}>{event.title}</Text>
                    <Text numberOfLines={1} style={styles.eventHost}>Hosted by {event.host?.displayName ?? "a Vyzu member"}</Text>
                    <View style={styles.eventMeta}>
                      <Ionicons name="location-outline" size={12} color={colors.textQuiet} />
                      <Text numberOfLines={1} style={styles.eventPlace}>{event.locationName ?? eventTimeLabel(event.startsAt, event.onlineUrl)}</Text>
                    </View>
                    <View style={styles.eventBottom}>
                      <Text style={styles.attendeeCount}><Ionicons name="people-outline" size={12} color={colors.violetLight} />  {going} going</Text>
                      <Pressable
                        onPress={() => { void handleRsvp(event); }}
                        style={[styles.rsvpButton, rsvped.has(event.id) && styles.rsvpButtonActive]}
                        accessibilityRole="button"
                        accessibilityLabel={rsvped.has(event.id) ? `Already going to ${event.title}` : `RSVP to ${event.title}`}
                      >
                        <Text style={styles.rsvpText}>{rsvped.has(event.id) ? "Going ✓" : "I’m in"}</Text>
                      </Pressable>
                    </View>
                  </View>
                </GlassSurface>
              </Animated.View>
            );
          })}
          <AppButton title="Host an event" variant="outline" onPress={() => onNotice("Creating events inside the app is coming soon.")} icon={<Ionicons name="calendar-outline" size={16} color={colors.text} />} />
        </View>
      ) : null}

      <View style={styles.neighborhoodCard}>
        <LinearGradient colors={["rgba(6,182,212,0.14)", "rgba(124,58,237,0.11)"]} style={StyleSheet.absoluteFill} />
        <View style={styles.neighborhoodIcon}><Ionicons name="navigate-outline" size={18} color={colors.cyan} /></View>
        <View style={{ flex: 1 }}><Text style={styles.neighborhoodTitle}>Your neighborhood, your pace</Text><Text style={styles.neighborhoodText}>Listings and events you see here come from the live Vyzu community.</Text></View>
      </View>
      <View style={{ height: 20 }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0, backgroundColor: "transparent" },
  content: { alignSelf: "center", width: "100%", padding: spacing.md, paddingTop: 18, gap: 12 },
  header: { flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between" },
  overline: { color: colors.textQuiet, fontSize: 8, letterSpacing: 1.7, fontWeight: "700", marginBottom: 5 },
  title: { color: colors.text, fontSize: 31, fontWeight: "800", letterSpacing: -1.5 },
  searchButton: { width: 40, height: 40, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  searchField: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: 9, paddingHorizontal: 13, borderRadius: 14, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.borderStrong },
  searchInput: { flex: 1, color: colors.text, fontSize: 12, paddingVertical: 9, outlineWidth: 0 },
  loadingRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8 },
  loadingText: { color: colors.textMuted, fontSize: 11 },
  emptyCard: { alignItems: "center", gap: 7, paddingVertical: 24, paddingHorizontal: 18, borderRadius: 16, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  emptyTitle: { color: colors.text, fontSize: 13, fontWeight: "700", marginTop: 3 },
  emptyCopy: { color: colors.textMuted, fontSize: 10.5, textAlign: "center", lineHeight: 16 },
  retryButton: { marginTop: 5, paddingHorizontal: 14, paddingVertical: 7, borderRadius: 99, backgroundColor: "rgba(124,58,237,0.2)", borderWidth: 1, borderColor: "rgba(167,139,250,0.3)" },
  retryText: { color: colors.violetLight, fontSize: 10.5, fontWeight: "800" },
  emptySearch: { alignItems: "center", paddingVertical: 17, paddingHorizontal: 15, borderRadius: 16, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, gap: 5 },
  emptySearchTitle: { color: colors.text, fontSize: 12, fontWeight: "700" },
  emptySearchCopy: { color: colors.textMuted, fontSize: 10, textAlign: "center" },
  intro: { color: colors.textMuted, fontSize: 12, lineHeight: 18, marginBottom: 3 },
  tabRail: { gap: 8, paddingVertical: 5 },
  sectionTab: { borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, paddingVertical: 9, paddingHorizontal: 15, borderRadius: 99 },
  sectionTabActive: { backgroundColor: "rgba(124,58,237,0.18)", borderColor: "rgba(167,139,250,0.38)" },
  sectionTabText: { color: colors.textMuted, fontSize: 11, fontWeight: "600" },
  sectionTabTextActive: { color: colors.violetLight },
  section: { marginTop: 7, gap: 11 },
  groupCard: { borderRadius: radius.md },
  groupCardContent: { flexDirection: "row", flex: 1, alignItems: "stretch" },
  groupCardContentCompact: { flexDirection: "column" },
  groupCardCompact: { minHeight: 0 },
  groupCoverCompact: { width: "100%", height: 94 },
  groupCover: { width: 122, alignItems: "center", justifyContent: "center", overflow: "hidden", paddingVertical: 10 },
  coverOrb: { position: "absolute", right: -25, top: -20, width: 120, height: 120, borderRadius: 80, backgroundColor: "rgba(255,255,255,0.14)" },
  groupInitials: { color: "rgba(255,255,255,0.9)", fontSize: 22, fontWeight: "900", letterSpacing: -1, marginTop: 5 },
  groupCoverBadge: { position: "absolute", bottom: 9, flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 5, borderRadius: 99, backgroundColor: "rgba(9,9,11,0.36)" },
  badgeText: { color: "#FFFFFF", fontSize: 8, fontWeight: "700" },
  groupInfo: { flex: 1, padding: 13, justifyContent: "center" },
  groupInfoCompact: { padding: 12 },
  groupTag: { color: colors.cyan, fontSize: 8, textTransform: "uppercase", letterSpacing: 1.1, fontWeight: "700" },
  groupTitle: { color: colors.text, fontSize: 15, fontWeight: "700", marginTop: 4 },
  groupActivity: { color: colors.textQuiet, fontSize: 9.5, marginTop: 4, lineHeight: 14 },
  joinButton: { marginTop: 10, alignSelf: "flex-start", minHeight: 32, paddingHorizontal: 11, borderRadius: 11 },
  filterRail: { gap: 7, paddingBottom: 1 },
  listingGrid: { flexDirection: "row", flexWrap: "wrap", marginHorizontal: -4 },
  listingCell: { width: "50%", paddingHorizontal: 4, marginBottom: 9 },
  listingCellCompact: { width: "100%" },
  listingCard: { overflow: "hidden", borderRadius: 17 },
  listingCardCompact: { width: "100%" },
  listingArtwork: { height: 118, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  listingHalo: { position: "absolute", right: -18, top: -50, width: 150, height: 150, borderRadius: 90, backgroundColor: "rgba(255,255,255,0.13)" },
  saveListing: { position: "absolute", top: 8, right: 8, width: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(9,9,11,0.27)" },
  priceTag: { position: "absolute", left: 8, bottom: 8, paddingHorizontal: 8, paddingVertical: 5, borderRadius: 8, backgroundColor: "rgba(9,9,11,0.52)" },
  priceText: { color: "#FFFFFF", fontSize: 10, fontWeight: "800" },
  listingInfo: { padding: 10 },
  listingTitle: { color: colors.text, fontSize: 11, fontWeight: "700" },
  listingMeta: { color: colors.textMuted, fontSize: 9, marginTop: 4 },
  locationRow: { flexDirection: "row", alignItems: "center", gap: 3, marginTop: 6 },
  locationText: { color: colors.textQuiet, fontSize: 8, flex: 1 },
  eventCard: { overflow: "hidden", flexDirection: "row", borderRadius: 18, minHeight: 130 },
  eventArt: { width: 112, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  eventDate: { position: "absolute", top: 9, left: 9, zIndex: 1, alignItems: "center", borderRadius: 9, backgroundColor: "rgba(9,9,11,0.3)", width: 34, paddingVertical: 4 },
  eventDay: { color: "rgba(255,255,255,0.8)", fontSize: 7, fontWeight: "800", letterSpacing: 0.6 },
  eventDateText: { color: "#FFFFFF", fontWeight: "800", fontSize: 14 },
  eventGlow: { position: "absolute", width: 100, height: 100, borderRadius: 60, backgroundColor: "rgba(255,255,255,0.12)", right: -45, bottom: -27 },
  eventInfo: { flex: 1, padding: 12, justifyContent: "center" },
  eventTitle: { color: colors.text, fontSize: 12, fontWeight: "700" },
  eventHost: { color: colors.textMuted, fontSize: 9, marginTop: 4 },
  eventMeta: { flexDirection: "row", alignItems: "center", gap: 4, marginTop: 7 },
  eventPlace: { color: colors.textQuiet, fontSize: 8, flex: 1 },
  eventBottom: { marginTop: 9, flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  attendeeCount: { color: colors.textMuted, fontSize: 8 },
  rsvpButton: { borderRadius: 9, backgroundColor: "rgba(124,58,237,0.2)", borderWidth: 1, borderColor: "rgba(167,139,250,0.26)", paddingHorizontal: 10, paddingVertical: 6 },
  rsvpButtonActive: { backgroundColor: "rgba(16,185,129,0.16)", borderColor: "rgba(16,185,129,0.34)" },
  rsvpText: { color: colors.violetLight, fontSize: 9, fontWeight: "700" },
  neighborhoodCard: { overflow: "hidden", flexDirection: "row", alignItems: "center", gap: 12, padding: 13, borderRadius: 17, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, marginTop: 4 },
  neighborhoodIcon: { width: 37, height: 37, borderRadius: 13, backgroundColor: "rgba(6,182,212,0.13)", alignItems: "center", justifyContent: "center" },
  neighborhoodTitle: { color: colors.text, fontSize: 10, fontWeight: "700" },
  neighborhoodText: { color: colors.textMuted, fontSize: 9, marginTop: 4, lineHeight: 13 }
});
