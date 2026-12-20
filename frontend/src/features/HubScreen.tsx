import { useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import Animated, { FadeInDown } from "react-native-reanimated";
import { AppButton, Avatar, GlassSurface, Pill, SectionHeading } from "../components/Primitives";
import { colors, radius, spacing } from "../theme/tokens";
import { webVerticalScrollStyle } from "../theme/web-scroll";

type HubSection = "For you" | "Groups" | "Marketplace" | "Events";

const groups = [
  { title: "Creative Corners", members: "12.8k", tag: "Design & making", color: ["#6D28D9", "#A21CAF"] as const, initials: "CC", posts: "88 new conversations" },
  { title: "Soft Life Outdoors", members: "8.2k", tag: "Nature & wellbeing", color: ["#047857", "#0891B2"] as const, initials: "SO", posts: "32 new conversations" },
  { title: "The Sunday Table", members: "5.4k", tag: "Food & recipes", color: ["#C2410C", "#BE123C"] as const, initials: "ST", posts: "14 new conversations" }
];
const listings = [
  { title: "35mm film camera", category: "Photography · Great condition", price: "$85", location: "Oakland · 2.4 mi", colors: ["#1E1B4B", "#4C1D95"] as const, icon: "camera-outline" as const },
  { title: "Hand-thrown ceramic set", category: "Home · Handmade", price: "$32", location: "Berkeley · 4.1 mi", colors: ["#134E4A", "#155E75"] as const, icon: "cafe-outline" as const },
  { title: "Sunday market flowers", category: "Home · Fresh this morning", price: "$18", location: "Oakland · 1.2 mi", colors: ["#881337", "#9D174D"] as const, icon: "flower-outline" as const }
];
const events = [
  { day: "SUN", date: "22", title: "Sunday supper club", host: "Sam Rivera", place: "Oakland · In person", attendees: "18 going", colors: ["#7C2D12", "#9A3412"] as const },
  { day: "THU", date: "26", title: "Make something, together", host: "Creative Corners", place: "Online · 6:30 PM", attendees: "42 interested", colors: ["#312E81", "#6D28D9"] as const }
];

export function HubScreen({ onNotice }: { onNotice: (message: string) => void }) {
  const [section, setSection] = useState<HubSection>("For you");
  const [category, setCategory] = useState("For you");
  const [saved, setSaved] = useState<string[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const { width } = useWindowDimensions();
  const compact = width < 360;
  const maxWidth = width > 800 ? 720 : 620;
  const sections: HubSection[] = ["For you", "Groups", "Marketplace", "Events"];
  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
  const visibleGroups = useMemo(() => groups.filter((group) =>
    !normalizedQuery || [group.title, group.tag, group.posts].some((value) => value.toLocaleLowerCase().includes(normalizedQuery))
  ), [normalizedQuery]);
  const visibleListings = useMemo(() => listings.filter((listing) =>
    (category === "For you" || listing.category.toLowerCase().includes(category.toLowerCase())) &&
    (!normalizedQuery || [listing.title, listing.category, listing.price, listing.location].some((value) => value.toLocaleLowerCase().includes(normalizedQuery)))
  ), [category, normalizedQuery]);
  const visibleEvents = useMemo(() => events.filter((event) =>
    !normalizedQuery || [event.title, event.host, event.place, event.attendees].some((value) => value.toLocaleLowerCase().includes(normalizedQuery))
  ), [normalizedQuery]);
  const hasSearchResults =
    ((section === "For you" || section === "Groups") && visibleGroups.length > 0) ||
    ((section === "For you" || section === "Marketplace") && visibleListings.length > 0) ||
    ((section === "For you" || section === "Events") && visibleEvents.length > 0);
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
      {normalizedQuery && !hasSearchResults ? (
        <View style={styles.emptySearch}><Ionicons name="search-outline" size={22} color={colors.violetLight} /><Text style={styles.emptySearchTitle}>Nothing found in {section.toLowerCase()}</Text><Text style={styles.emptySearchCopy}>Try a different name, topic, or location.</Text></View>
      ) : null}
      <Text style={styles.intro}>Find your people, your next find, or a reason to get together.</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabRail}>
        {sections.map((item) => <Pressable key={item} onPress={() => setSection(item)} style={[styles.sectionTab, section === item && styles.sectionTabActive]}><Text style={[styles.sectionTabText, section === item && styles.sectionTabTextActive]}>{item}</Text></Pressable>)}
      </ScrollView>
      {section === "For you" || section === "Groups" ? (
        <View style={styles.section}>
          <SectionHeading title="Spaces that feel like yours" action="Explore all" onAction={() => setSection("Groups")} />
          {visibleGroups.slice(0, section === "Groups" ? visibleGroups.length : 2).map((group, index) => (
            <Animated.View key={group.title} entering={FadeInDown.delay(index * 70).duration(360)}>
              <GlassSurface intensity={18} style={StyleSheet.flatten([styles.groupCard, compact && styles.groupCardCompact])}>
                <Pressable onPress={() => onNotice(`Opening ${group.title} requires a connected account.`)} style={[styles.groupCardContent, compact && styles.groupCardContentCompact]}>
                  <LinearGradient colors={[...group.color]} style={[styles.groupCover, compact && styles.groupCoverCompact]}><View style={styles.coverOrb} /><Text style={styles.groupInitials}>{group.initials}</Text><View style={styles.groupCoverBadge}><Ionicons name="people" size={11} color="#FFFFFF" /><Text style={styles.badgeText}>{group.members}</Text></View></LinearGradient>
                  <View style={[styles.groupInfo, compact && styles.groupInfoCompact]}><Text style={styles.groupTag}>{group.tag}</Text><Text style={styles.groupTitle}>{group.title}</Text><Text style={styles.groupActivity}>{group.posts}</Text><AppButton title="Meet the group" variant="outline" onPress={() => onNotice(`Join ${group.title} with a Vyzu account.`)} style={styles.joinButton} icon={<Ionicons name="add" size={15} color={colors.text} />} /></View>
                </Pressable>
              </GlassSurface>
            </Animated.View>
          ))}
        </View>
      ) : null}
      {section === "For you" || section === "Marketplace" ? (
        <View style={styles.section}>
          <SectionHeading title="Good things, close by" action="Marketplace" onAction={() => setSection("Marketplace")} />
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterRail}>
            {["For you", "Home", "Photography", "Handmade"].map((item) => <Pill key={item} label={item} active={category === item} onPress={() => setCategory(item)} />)}
          </ScrollView>
          <View style={styles.listingGrid}>
            {visibleListings.map((item, index) => (
              <Animated.View key={item.title} entering={FadeInDown.delay(index * 60).duration(340)} style={[styles.listingCell, compact && styles.listingCellCompact]}>
                <GlassSurface intensity={14} style={StyleSheet.flatten([styles.listingCard, compact && styles.listingCardCompact])}>
                  <LinearGradient colors={[...item.colors]} style={styles.listingArtwork}><View style={styles.listingHalo} /><Ionicons name={item.icon} size={44} color="rgba(255,255,255,0.88)" /><Pressable onPress={() => setSaved((current) => current.includes(item.title) ? current.filter((value) => value !== item.title) : [...current, item.title])} style={styles.saveListing}><Ionicons name={saved.includes(item.title) ? "heart" : "heart-outline"} size={17} color={saved.includes(item.title) ? colors.rose : "#FFFFFF"} /></Pressable><View style={styles.priceTag}><Text style={styles.priceText}>{item.price}</Text></View></LinearGradient>
                  <View style={styles.listingInfo}><Text numberOfLines={1} style={styles.listingTitle}>{item.title}</Text><Text numberOfLines={1} style={styles.listingMeta}>{item.category}</Text><View style={styles.locationRow}><Ionicons name="location-outline" size={11} color={colors.cyan} /><Text style={styles.locationText}>{item.location}</Text></View></View>
                </GlassSurface>
              </Animated.View>
            ))}
          </View>
          <AppButton title="List something lovely" variant="outline" onPress={() => onNotice("Listing creation will be connected to the creator studio.")} icon={<Ionicons name="add-circle-outline" size={17} color={colors.text} />} style={{ marginTop: 10 }} />
        </View>
      ) : null}
      {section === "For you" || section === "Events" ? (
        <View style={styles.section}>
          <SectionHeading title="Reasons to get together" action="Events" onAction={() => setSection("Events")} />
          {visibleEvents.map((event, index) => (
            <Animated.View key={event.title} entering={FadeInDown.delay(index * 70).duration(360)}>
            <GlassSurface intensity={16} style={styles.eventCard}>
              <LinearGradient colors={[...event.colors]} style={styles.eventArt}><View style={styles.eventDate}><Text style={styles.eventDay}>{event.day}</Text><Text style={styles.eventDateText}>{event.date}</Text></View><View style={styles.eventGlow} /><Ionicons name={index === 0 ? "restaurant-outline" : "color-palette-outline"} size={30} color="rgba(255,255,255,0.84)" /></LinearGradient>
              <View style={styles.eventInfo}><Text style={styles.eventTitle}>{event.title}</Text><Text style={styles.eventHost}>Hosted by {event.host}</Text><View style={styles.eventMeta}><Ionicons name="location-outline" size={12} color={colors.textQuiet} /><Text style={styles.eventPlace}>{event.place}</Text></View><View style={styles.eventBottom}><Text style={styles.attendeeCount}><Ionicons name="people-outline" size={12} color={colors.violetLight} />  {event.attendees}</Text><Pressable onPress={() => onNotice("Sign in to RSVP to events.")} style={styles.rsvpButton}><Text style={styles.rsvpText}>I’m in</Text></Pressable></View></View>
            </GlassSurface>
            </Animated.View>
          ))}
          <AppButton title="Host an event" variant="outline" onPress={() => onNotice("Event creation is ready to connect to your account.")} icon={<Ionicons name="calendar-outline" size={16} color={colors.text} />} />
        </View>
      ) : null}
      <View style={styles.neighborhoodCard}><LinearGradient colors={["rgba(6,182,212,0.14)", "rgba(124,58,237,0.11)"]} style={StyleSheet.absoluteFill} /><View style={styles.neighborhoodIcon}><Ionicons name="navigate-outline" size={18} color={colors.cyan} /></View><View style={{ flex: 1 }}><Text style={styles.neighborhoodTitle}>Your neighborhood, your pace</Text><Text style={styles.neighborhoodText}>Turn on location to discover nearby finds and gatherings.</Text></View><Ionicons name="chevron-forward" size={16} color={colors.textQuiet} /></View>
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
  groupCardContent: { flexDirection: "row", flex: 1 },
  groupCardContentCompact: { flexDirection: "column" },
  groupCardCompact: { minHeight: 0 },
  groupCoverCompact: { width: "100%", height: 94 },
  groupCover: { width: 122, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  coverOrb: { position: "absolute", right: -25, top: -20, width: 120, height: 120, borderRadius: 80, backgroundColor: "rgba(255,255,255,0.14)" },
  groupInitials: { color: "rgba(255,255,255,0.9)", fontSize: 38, fontWeight: "900", letterSpacing: -3 },
  groupCoverBadge: { position: "absolute", bottom: 9, flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 5, borderRadius: 99, backgroundColor: "rgba(9,9,11,0.36)" },
  badgeText: { color: "#FFFFFF", fontSize: 8, fontWeight: "700" },
  groupInfo: { flex: 1, padding: 13, justifyContent: "center" },
  groupInfoCompact: { padding: 12 },
  groupTag: { color: colors.cyan, fontSize: 8, textTransform: "uppercase", letterSpacing: 1.1, fontWeight: "700" },
  groupTitle: { color: colors.text, fontSize: 15, fontWeight: "700", marginTop: 4 },
  groupActivity: { color: colors.textQuiet, fontSize: 9, marginTop: 4 },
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
  locationText: { color: colors.textQuiet, fontSize: 8 },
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
  eventPlace: { color: colors.textQuiet, fontSize: 8 },
  eventBottom: { marginTop: 9, flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  attendeeCount: { color: colors.textMuted, fontSize: 8 },
  rsvpButton: { borderRadius: 9, backgroundColor: "rgba(124,58,237,0.2)", borderWidth: 1, borderColor: "rgba(167,139,250,0.26)", paddingHorizontal: 10, paddingVertical: 6 },
  rsvpText: { color: colors.violetLight, fontSize: 9, fontWeight: "700" },
  neighborhoodCard: { overflow: "hidden", flexDirection: "row", alignItems: "center", gap: 12, padding: 13, borderRadius: 17, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, marginTop: 4 },
  neighborhoodIcon: { width: 37, height: 37, borderRadius: 13, backgroundColor: "rgba(6,182,212,0.13)", alignItems: "center", justifyContent: "center" },
  neighborhoodTitle: { color: colors.text, fontSize: 10, fontWeight: "700" },
  neighborhoodText: { color: colors.textMuted, fontSize: 9, marginTop: 4, lineHeight: 13 }
});
