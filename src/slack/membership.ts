import type { SlackUser } from "./slack-client.ts";

const DEFAULT_TTL_MS = 5 * 60_000;

const MAX_CACHED_USERS = 10_000;

export interface SlackMembershipOptions {
  slack: { userInfo(userId: string): Promise<SlackUser | null> };
  workspaceIds: readonly string[];
  /** A promotion, demotion or deactivation takes effect within this window. */
  ttlMs?: number;
  now?: () => number;
}

/** Admits only full, active, human members of an approved workspace. */
export class SlackMembership {
  private readonly options: SlackMembershipOptions;
  private readonly decisions = new Map<string, { admitted: boolean; expiresAt: number }>();

  constructor(options: SlackMembershipOptions) {
    this.options = options;
  }

  /** Fails startup when users:read is absent instead of rejecting every sender. */
  async verify(botUserId: string): Promise<void> {
    await this.options.slack.userInfo(botUserId);
  }

  /** Throws when Slack cannot answer; the caller must not treat that as a decision. */
  async admits(userId: string): Promise<boolean> {
    const now = this.options.now?.() ?? Date.now();
    const cached = this.decisions.get(userId);

    if (cached && cached.expiresAt > now) {
      return cached.admitted;
    }

    const user = await this.options.slack.userInfo(userId);

    const admitted =
      user !== null &&
      this.options.workspaceIds.includes(user.teamId) &&
      !user.deleted &&
      !user.isBot &&
      !user.isRestricted &&
      !user.isUltraRestricted &&
      !user.isStranger;

    this.decisions.delete(userId);

    if (this.decisions.size >= MAX_CACHED_USERS) {
      const oldest = this.decisions.keys().next().value;

      if (oldest !== undefined) {
        this.decisions.delete(oldest);
      }
    }

    this.decisions.set(userId, {
      admitted,
      expiresAt: now + (this.options.ttlMs ?? DEFAULT_TTL_MS),
    });

    return admitted;
  }
}
