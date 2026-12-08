import { describe, expect, it, vi } from "vitest";
import { resolveRoutingConfiguration } from "./routing-configuration.js";
import { resolveMessageRoute, type InboundRoutingMessage, type RoutingTarget, type ThreadRoutingTarget } from "./routing-resolver.js";
import type { SessionTarget } from "./routing-configuration.js";
import type { MessageOrigin } from "./routing-storage.js";

const configuration = resolveRoutingConfiguration({ enabled: true, accountId: "a", directMessages: { defaultTarget: { agentId: "default", sessionKey: "global" }, rules: [
  { accountId: "a", workspaceId: "w", userId: "u", target: { agentId: "user", sessionKey: "global" } },
  { accountId: "a", workspaceId: "w", userId: "u", channelId: "D1", target: { agentId: "channel", sessionKey: "global" } },
] } })!;
const message = (overrides: Partial<InboundRoutingMessage> = {}): InboundRoutingMessage => ({ accountId: "a", workspaceId: "w", channelId: "D1", userId: "u", messageId: "m", text: "hello", isDirect: true, ...overrides });
const origin = (overrides: Partial<MessageOrigin> = {}): MessageOrigin => ({ accountId: "a", workspaceId: "w", channelId: "D1", agentId: "agent", sessionKey: "global", sessionId: "s1", messageTs: "1", createdAt: 900, expiresAt: 10_000, excerpt: "outbound", ...overrides });
function harness(options: { records?: MessageOrigin[]; resolve?: (target: SessionTarget, expected?: string) => Promise<RoutingTarget | undefined>; classify?: (candidates: MessageOrigin[], text: string) => Promise<MessageOrigin | undefined>; thread?: (target: SessionTarget) => Promise<ThreadRoutingTarget | undefined>; now?: number } = {}) {
  const classify = vi.fn(options.classify ?? (async (candidates: MessageOrigin[]) => candidates[0]));
  const resolveThreadTarget = vi.fn(options.thread ?? (async (target: SessionTarget): Promise<ThreadRoutingTarget | undefined> => target));
  const resolve = vi.fn(options.resolve ?? (async (target: SessionTarget, expected?: string) => ({ ...target, sessionId: expected ?? `${target.agentId}-session` })));
  return {
    storage: { findMessage: async (_address: unknown, ts: string) => options.records?.find((record) => record.messageTs === ts), recentMessages: async () => options.records ?? [] },
    services: { resolveTarget: resolve, resolveThreadTarget, resolveDefaultWorkspaceId: async () => "w", classify, now: () => options.now ?? 1000 },
    resolve,
    resolveThreadTarget,
    classify,
  };
}

describe("resolveMessageRoute", () => {
  it("uses exact replies and threads before any model call", async () => {
    const h = harness({ records: [origin()] });
    expect(await resolveMessageRoute(message({ replyToTs: "1" }), configuration, h.storage, h.services)).toMatchObject({ reason: "reply", target: { sessionId: "s1" } });
    expect(await resolveMessageRoute(message({ replyToTs: undefined, threadTs: "1" }), configuration, h.storage, h.services)).toMatchObject({ reason: "thread" });
    expect(h.classify).not.toHaveBeenCalled();
  });

  it("falls back from a stale explicit origin without semantic inference", async () => {
    const h = harness({ records: [origin({ sessionId: "stale" })], resolve: async (target, expected) => expected === "stale" ? undefined : { ...target, sessionId: "default-session" } });
    const result = await resolveMessageRoute(message({ channelId: "D9", userId: "other", replyToTs: "1" }), configuration, h.storage, h.services);
    expect(result).toMatchObject({ reason: "direct-message-default", target: { agentId: "default" } });
    expect(h.classify).not.toHaveBeenCalled();
  });

  it("prefers channel rules over user rules and does not route non-DMs", async () => {
    const h = harness();
    expect(await resolveMessageRoute(message(), configuration, h.storage, h.services)).toMatchObject({ reason: "direct-message-rule", target: { agentId: "channel" } });
    expect(await resolveMessageRoute(message({ isDirect: false }), configuration, h.storage, h.services)).toEqual({ reason: "normal" });
  });

  it.each([
    { accountId: "other", workspaceId: "w" },
    { accountId: "a", workspaceId: "other" },
  ])("does not resolve the default target outside its identity scope: %j", async (identity) => {
    const h = harness();
    expect(await resolveMessageRoute(message({ ...identity, userId: "other" }), configuration, h.storage, h.services)).toEqual({ reason: "normal" });
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it("preserves explicit rules for independently named accounts and workspaces", async () => {
    const h = harness();
    const external = { ...message(), accountId: "external", workspaceId: "external-workspace" };
    const scoped = { ...configuration, directMessages: { ...configuration.directMessages, rules: [{ accountId: external.accountId, workspaceId: external.workspaceId, userId: external.userId, target: { agentId: "external", sessionKey: "global" } }] } };
    expect(await resolveMessageRoute(external, scoped, h.storage, h.services)).toMatchObject({ reason: "direct-message-rule", target: { agentId: "external" } });
  });

  it("filters future, expired, unauthorized, duplicate-generation, and cross-address candidates", async () => {
    const h = harness({ records: [
      origin({ sessionId: "future", messageTs: "future", createdAt: 2000 }),
      origin({ sessionId: "expired", messageTs: "expired", expiresAt: 999 }),
      origin({ sessionId: "unauthorized", messageTs: "unauthorized" }),
      origin({ sessionId: "s1", messageTs: "duplicate" }),
      origin({ sessionId: "other-address", messageTs: "other", channelId: "D2" }),
    ], resolve: async (target, expected) => expected === "unauthorized" ? undefined : { ...target, sessionId: expected! } });
    const result = await resolveMessageRoute(message({ isDirect: false }), { ...configuration, directMessages: { sessionScope: "thread", rules: [] } }, h.storage, h.services);
    expect(result.reason).toBe("semantic");
    expect(h.classify).toHaveBeenCalledWith([expect.objectContaining({ messageTs: "duplicate" })], "hello");
  });

  it("revalidates the selected generation after classification", async () => {
    let calls = 0;
    const h = harness({ records: [origin()], resolve: async (target, expected) => { calls++; return calls > 1 ? undefined : { ...target, sessionId: expected! }; } });
    expect(await resolveMessageRoute(message({ isDirect: false }), { ...configuration, directMessages: { sessionScope: "thread", rules: [] } }, h.storage, h.services)).toEqual({ reason: "normal" });
  });

  describe("thread-scoped direct messages", () => {
    const main = { agentId: "main", sessionKey: "agent:main:main" };
    const threaded = resolveRoutingConfiguration({ enabled: true, accountId: "a", directMessages: { rules: [{ accountId: "a", workspaceId: "w", userId: "u", channelId: "D1", target: main }] } })!;
    const dm = (overrides: Partial<InboundRoutingMessage> = {}) => message({ messageId: "1796663869.000100", ...overrides });

    it("starts a new session for every top-level direct message", async () => {
      const h = harness();
      const first = await resolveMessageRoute(dm({ messageId: "1796663294.000100" }), threaded, h.storage, h.services);
      const second = await resolveMessageRoute(dm(), threaded, h.storage, h.services);
      expect(first).toEqual({ reason: "direct-message-thread", target: { agentId: "main", sessionKey: "agent:main:main:thread:1796663294.000100" } });
      expect(second.target?.sessionKey).toBe("agent:main:main:thread:1796663869.000100");
      // The shared session is neither consulted nor pinned.
      expect(h.resolve).not.toHaveBeenCalled();
    });

    it("keeps replies in a thread on that thread's session, with or without host reply threading", async () => {
      const live = async (target: SessionTarget) => ({ ...target, sessionId: "thread-session" });
      const h = harness({ thread: live });
      const expected = { reason: "direct-message-thread", target: { agentId: "main", sessionKey: "agent:main:main:thread:1796663294.000100", sessionId: "thread-session" } };
      // replyToMode "all": the host reports the top-level message as its own thread.
      expect(await resolveMessageRoute(dm({ messageId: "1796663294.000100", threadTs: "1796663294.000100" }), threaded, h.storage, h.services)).toEqual(expected);
      expect(await resolveMessageRoute(dm({ threadTs: "1796663294.000100" }), threaded, h.storage, h.services)).toEqual(expected);
    });

    it("does not send an unrelated top-level message to a thread's busy session", async () => {
      // 2026-12-07: a thread under the agent's reply was mid-run in the shared session.
      const reply = origin({ agentId: "main", sessionKey: "agent:main:main", sessionId: "shared", messageTs: "1796663339.646019", createdAt: 990 });
      const h = harness({ records: [reply] });
      expect(await resolveMessageRoute(dm({ threadTs: "1796663339.646019" }), threaded, h.storage, h.services)).toMatchObject({ reason: "thread", target: { sessionId: "shared" } });
      const unrelated = await resolveMessageRoute(dm(), threaded, h.storage, h.services);
      expect(unrelated).toEqual({ reason: "direct-message-thread", target: { agentId: "main", sessionKey: "agent:main:main:thread:1796663869.000100" } });
      expect(h.classify).not.toHaveBeenCalled();
    });

    it("falls back to the configured session when the thread's session is archived", async () => {
      const h = harness({ thread: async () => undefined });
      expect(await resolveMessageRoute(dm(), threaded, h.storage, h.services)).toEqual({ reason: "direct-message-rule", target: { ...main, sessionId: "main-session" } });
    });

    it("keeps the shared session for the shared scope, bare keys, and unusable message identifiers", async () => {
      const h = harness();
      const shared = { ...threaded, directMessages: { ...threaded.directMessages, sessionScope: "shared" as const } };
      expect(await resolveMessageRoute(dm(), shared, h.storage, h.services)).toMatchObject({ reason: "direct-message-rule", target: main });
      expect(await resolveMessageRoute(dm(), configuration, h.storage, h.services)).toMatchObject({ reason: "direct-message-rule", target: { sessionKey: "global" } });
      expect(await resolveMessageRoute(dm({ messageId: "unknown" }), threaded, h.storage, h.services)).toMatchObject({ reason: "direct-message-rule", target: main });
      expect(h.resolveThreadTarget).not.toHaveBeenCalled();
    });

    it("leaves channel messages to the host", async () => {
      const h = harness();
      expect(await resolveMessageRoute(dm({ isDirect: false, channelId: "C1", threadTs: "1796663869.000100" }), threaded, h.storage, h.services)).toEqual({ reason: "inactive-origin" });
      expect(h.resolveThreadTarget).not.toHaveBeenCalled();
    });
  });
});
