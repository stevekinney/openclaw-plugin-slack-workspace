import { Type } from "typebox";
import { callSlack, resolveToken, type PluginConfig } from "../client.js";
import { defineTool, resolveChannelId, type ToolContext } from "../tool.js";
import type { InteractionPreparation } from "../interactions.js";
import { activeChannelIdParam, threadTsParam } from "../schemas.js";

const escapeMrkdwn = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const preparation = Type.Object(
  {
    kind: Type.Union([Type.Literal("modal"), Type.Literal("options")]),
    channelId: activeChannelIdParam(),
    userId: Type.Optional(Type.String({ maxLength: 256 })),
    channelType: Type.Optional(Type.Union([Type.Literal("im"), Type.Literal("mpim"), Type.Literal("channel"), Type.Literal("group")])),
    view: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    options: Type.Optional(Type.Array(Type.Object({ text: Type.Object({ type: Type.Literal("plain_text"), text: Type.String({ maxLength: 75 }) }, { additionalProperties: false }), value: Type.String({ minLength: 1, maxLength: 150 }) }, { additionalProperties: false }), { maxItems: 100 })),
  },
  { additionalProperties: false },
);

export const interactionTools = (tool: typeof defineTool) => [
  tool({
    name: "slack_interaction_prepare",
    label: "Prepare Slack interaction",
    description: "Prepare a bounded Slack modal or external-select options interaction. The returned opaque action ID must be attached to the corresponding Block Kit control; callbacks are handled synchronously by the host.",
    parameters: preparation,
    outputSchema: Type.Object({ actionId: Type.String(), reference: Type.String(), expiresAt: Type.Number() }, { additionalProperties: false }),
    async execute(params, _config: PluginConfig, context) {
      const prepareInteraction = context.prepareInteraction;
      if (!prepareInteraction) throw new Error("Slack interactions are unavailable: routing is disabled or the host has no interactive handler support.");
      return prepareInteraction(params as InteractionPreparation);
    },
  }),
  tool({
    name: "slack_ask",
    label: "Ask a Slack question",
    description:
      "Ask a question in Slack as a card with two to five answer buttons. The click is delivered to this session as a Slack interaction event whose `value` is the chosen label, and Slack replaces the buttons with the selection. Use for a decision you need before continuing (approve or reject, pick one). Inside a Slack conversation it asks there, in the current thread, and only the person you are talking to can answer. From a scheduled job or another channel pass `channelId`; anyone allowed to talk to this agent there can answer. End your turn after asking: the answer starts a new turn.",
    parameters: Type.Object(
      {
        channelId: activeChannelIdParam(),
        question: Type.String({ minLength: 1, maxLength: 1200, description: "The question, shown in bold above the buttons." }),
        options: Type.Array(Type.String({ minLength: 1, maxLength: 75 }), { minItems: 2, maxItems: 5, description: "Distinct button labels, in display order. The first is styled as the primary choice." }),
        context: Type.Optional(Type.String({ maxLength: 2000, description: "Short background shown above the question." })),
        threadTs: threadTsParam,
      },
      { additionalProperties: false },
    ),
    outputSchema: Type.Object({ channelId: Type.String(), ts: Type.String(), reference: Type.String(), expiresAt: Type.Number() }, { additionalProperties: false }),
    async execute({ channelId: explicitChannelId, question, options, context: background, threadTs }, config: PluginConfig, context) {
      context.signal?.throwIfAborted();
      const prepareInteraction = context.prepareInteraction;
      if (!prepareInteraction) throw new Error("Slack questions are unavailable: routing is disabled or the host has no interactive handler support.");
      const channelId = resolveChannelId(explicitChannelId, context);
      const prepared = await prepareInteraction({ kind: "choice", channelId, choices: options });
      const actionIds = prepared.actionIds ?? [];
      const labels = options.map((label) => label.trim());
      const thread = threadTs ?? prepared.threadTs;
      const data = await callSlack("chat.postMessage", resolveToken(config, "bot"), {
        channel: channelId,
        text: `${question}\nOptions: ${labels.join(" · ")}`,
        blocks: [
          ...(background ? [{ type: "section", text: { type: "mrkdwn", text: escapeMrkdwn(background) } }] : []),
          { type: "section", text: { type: "mrkdwn", text: `*${escapeMrkdwn(question)}*` } },
          {
            type: "actions",
            elements: labels.map((label, index) => ({
              type: "button",
              text: { type: "plain_text", text: label },
              action_id: actionIds[index],
              value: label,
              ...(index === 0 ? { style: "primary" } : {}),
            })),
          },
        ],
        unfurl_links: false,
        unfurl_media: false,
        ...(thread ? { thread_ts: thread } : {}),
      }, context);
      return { channelId: String(data.channel ?? channelId), ts: String(data.ts ?? ""), reference: prepared.reference, expiresAt: prepared.expiresAt };
    },
  }),
];
