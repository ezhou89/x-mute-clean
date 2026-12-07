export interface ReplyResult {
  id: string
  text: string
  authorId: string
  authorUsername: string
  inReplyToUserId: string | null
  /** ISO created_at from tweet.fields, when requested. */
  createdAt: string | null
  /** Parent tweet id from referenced_tweets type=replied_to (no expansion). */
  parentTweetId: string | null
}

export interface SearchResult {
  replies: ReplyResult[]
  postsRead: number
  /** True when maxPages was hit while more (OLDER) pages remained. */
  truncated: boolean
}

export interface XClient {
  searchReplies(query: string, sinceId: string | undefined, maxPages: number): Promise<SearchResult>
  mute(userId: string): Promise<void>
  unmute(myUserId: string, userId: string): Promise<void>
  block(userId: string): Promise<void>
  getMutedIds(): Promise<string[]>
  getFollowingIds(): Promise<string[]>
  resolveUsernames(usernames: string[]): Promise<Map<string, string>>
  getMyUserId(): Promise<string>
}
