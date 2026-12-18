import type { FeedPost } from "../services/api";

export const demoPeople = [
  { username: "you", name: "Your story", initials: "Y", color: ["#7C3AED", "#06B6D4"] },
  { username: "maya.creates", name: "Maya Chen", initials: "MC", color: ["#EC4899", "#8B5CF6"] },
  { username: "jordan.trails", name: "Jordan Lee", initials: "JL", color: ["#06B6D4", "#2563EB"] },
  { username: "sam.cooks", name: "Sam Rivera", initials: "SR", color: ["#F97316", "#E11D48"] },
  { username: "noah.films", name: "Noah Park", initials: "NP", color: ["#10B981", "#0891B2"] }
] as const;

export const demoPosts: FeedPost[] = [
  {
    id: "demo-post-design",
    author: { id: "demo-maya", username: "maya.creates", displayName: "Maya Chen", isVerified: true },
    caption: "A little color goes a long way. What are you making this week? ✨",
    _count: { reactions: 128, comments: 18, reposts: 9 },
    createdAt: new Date(Date.now() - 34 * 60_000).toISOString()
  },
  {
    id: "demo-post-trail",
    author: { id: "demo-jordan", username: "jordan.trails", displayName: "Jordan Lee" },
    caption: "Found a quiet trail just outside the city. Leaving this here for your next reset. 🌿",
    _count: { reactions: 86, comments: 12, reposts: 4 },
    createdAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString()
  }
];

export const demoReels = [
  { creator: "maya.creates", title: "Tiny things, big joy", sound: "original audio · maya", colors: ["#35105B", "#9D174D"], views: "24.8K" },
  { creator: "sam.cooks", title: "The 15-minute noodle you’ll keep making", sound: "soft mornings · sam", colors: ["#7C2D12", "#B45309"], views: "8,420" },
  { creator: "jordan.trails", title: "POV: you take the long way home", sound: "field notes · jordan", colors: ["#064E3B", "#0E7490"], views: "12.1K" }
] as const;

export const demoConversations = [
  { name: "Maya Chen", handle: "maya.creates", message: "sent you the color palette!", time: "2m", unread: true, colors: ["#EC4899", "#8B5CF6"] },
  { name: "Weekend plans", handle: "3 people", message: "Jordan: Sunday works for me 🙌", time: "18m", unread: true, colors: ["#06B6D4", "#7C3AED"] },
  { name: "Sam Rivera", handle: "sam.cooks", message: "You: that recipe was unreal", time: "1h", unread: false, colors: ["#F97316", "#E11D48"] }
] as const;
