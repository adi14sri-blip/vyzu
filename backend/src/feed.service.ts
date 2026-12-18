export interface RankablePost {
  id: string;
  authorId: string;
  publishedAt: Date | null;
  _count: { reactions: number; comments: number; reposts: number };
}

export function rankFeed<T extends RankablePost>(
  posts: T[],
  followedIds: ReadonlySet<string>,
  now = Date.now()
): T[] {
  return posts
    .map((post) => {
      const ageHours = Math.max(0, (now - (post.publishedAt?.getTime() ?? now)) / 3_600_000);
      const engagement = post._count.reactions * 1.8 + post._count.comments * 2.4 + post._count.reposts * 3;
      const relationshipBoost = followedIds.has(post.authorId) ? 1.6 : 1;
      return {
        post,
        score: ((engagement + 1) * relationshipBoost) / Math.pow(ageHours + 2, 0.65)
      };
    })
    .sort((a, b) => b.score - a.score
      || (b.post.publishedAt?.getTime() ?? 0) - (a.post.publishedAt?.getTime() ?? 0)
      || a.post.id.localeCompare(b.post.id))
    .map(({ post }) => post);
}
