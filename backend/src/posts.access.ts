import { Audience, FollowStatus } from "@prisma/client";
import { prisma } from "./db";
import { HttpError } from "./errors";

export async function assertCanViewPost(postId: string, viewerId: string) {
  const post = await prisma.post.findFirst({
    where: { id: postId, deletedAt: null, publishedAt: { not: null } },
    select: {
      id: true,
      authorId: true,
      audience: true,
      groupId: true,
      author: { select: { isPrivate: true } },
      group: { select: { visibility: true } },
      collaborators: { where: { userId: viewerId, acceptedAt: { not: null } }, select: { userId: true } }
    }
  });
  if (!post) throw new HttpError(404, "Post not found");
  if (post.authorId === viewerId || post.collaborators.length) return post;
  const [blocked, follow, closeFriend, groupMember] = await Promise.all([
    prisma.userBlock.findFirst({
      where: {
        OR: [
          { blockerId: viewerId, blockedId: post.authorId },
          { blockerId: post.authorId, blockedId: viewerId }
        ]
      },
      select: { id: true }
    }),
    prisma.follow.findUnique({
      where: { followerId_followingId: { followerId: viewerId, followingId: post.authorId } },
      select: { status: true }
    }),
    prisma.closeFriend.findUnique({
      where: { ownerId_memberId: { ownerId: post.authorId, memberId: viewerId } },
      select: { id: true }
    }),
    post.groupId
      ? prisma.groupMember.findUnique({
        where: { groupId_userId: { groupId: post.groupId, userId: viewerId } },
        select: { userId: true }
      })
      : Promise.resolve(null)
  ]);
  if (blocked) throw new HttpError(404, "Post not found");
  if (post.groupId && post.group?.visibility === "PRIVATE" && !groupMember) {
    throw new HttpError(404, "Post not found");
  }
  if (post.groupId && post.audience === Audience.GROUP) {
    if (groupMember) return post;
    throw new HttpError(404, "Post not found");
  }
  if (post.audience === Audience.PUBLIC && !post.author.isPrivate) return post;
  if (post.audience === Audience.FOLLOWERS && follow?.status === FollowStatus.ACCEPTED) return post;
  if (post.audience === Audience.CLOSE_FRIENDS && closeFriend) return post;
  throw new HttpError(404, "Post not found");
}
