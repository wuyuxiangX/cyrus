import { describe, expect, it } from "vitest";
import {
	buildPromptText,
	formatHistoryMessageContent,
} from "../src/LarkPromptText.js";
import type { LarkHistoryMessage, LarkMessage } from "../src/types.js";

function textMessage(overrides: Partial<LarkMessage> = {}): LarkMessage {
	return {
		message_id: "om_1",
		create_time: "1760000000000",
		chat_id: "oc_group_1",
		chat_type: "group",
		message_type: "text",
		content: JSON.stringify({ text: "@_user_1 check the build logs" }),
		mentions: [
			{
				key: "@_user_1",
				id: { open_id: "ou_bot" },
				name: "Cyrus",
			},
		],
		...overrides,
	};
}

describe("LarkPromptText", () => {
	it("strips the bot mention and preserves other user mentions by name", () => {
		const msg = textMessage({
			content: JSON.stringify({
				text: "@_user_1 please pair with @_user_2 on this PR",
			}),
			mentions: [
				{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Cyrus" },
				{ key: "@_user_2", id: { open_id: "ou_alice" }, name: "Alice" },
			],
		});

		expect(buildPromptText(msg, "ou_bot")).toBe(
			"please pair with @Alice on this PR",
		);
	});

	it("extracts rich text (post) payloads from direct event format", () => {
		const msg = textMessage({
			message_type: "post",
			content: JSON.stringify({
				title: "Deploy Summary",
				content: [
					[
						{ tag: "at", user_id: "ou_bot", user_name: "Cyrus" },
						{ tag: "text", text: " see " },
						{ tag: "a", text: "PR #42", href: "https://example.com/pr/42" },
						{ tag: "text", text: " with " },
						{ tag: "at", user_id: "ou_bob", user_name: "Bob" },
					],
					[
						{
							tag: "code_block",
							language: "ts",
							text: "const ok = true;",
						},
					],
				],
			}),
		});

		expect(buildPromptText(msg, "ou_bot")).toBe(
			[
				"Deploy Summary",
				"see [PR #42](https://example.com/pr/42) with @Bob",
				"```ts\nconst ok = true;\n```",
			].join("\n"),
		);
	});

	it("extracts locale-wrapped post payloads from history messages", () => {
		const historyMsg: LarkHistoryMessage = {
			message_id: "om_hist_1",
			msg_type: "post",
			create_time: "1760000000100",
			body: {
				content: JSON.stringify({
					zh_cn: {
						title: "排查结论",
						content: [[{ tag: "text", text: "根因在缓存失效。" }]],
					},
				}),
			},
		};

		expect(formatHistoryMessageContent(historyMsg, "ou_bot")).toBe(
			"排查结论\n根因在缓存失效。",
		);
	});

	it("extracts readable text from interactive Card JSON 2.0 replies in history", () => {
		const historyMsg: LarkHistoryMessage = {
			message_id: "om_card_1",
			msg_type: "interactive",
			create_time: "1760000000200",
			body: {
				content: JSON.stringify({
					schema: "2.0",
					body: {
						elements: [
							{
								tag: "markdown",
								content: "**Done** — updated the webhook parser.",
							},
						],
					},
				}),
			},
		};

		expect(formatHistoryMessageContent(historyMsg, "ou_bot")).toBe(
			"**Done** — updated the webhook parser.",
		);
	});

	it("strips Feishu CardKit 2.0 legacy client upgrade placeholders from history", () => {
		const historyMsg: LarkHistoryMessage = {
			message_id: "om_cardkit_legacy",
			msg_type: "interactive",
			create_time: "1760000000250",
			body: {
				content: JSON.stringify({
					title: null,
					elements: [
						[
							{ tag: "img", image_key: "img_v3_xxx" },
							{ tag: "text", text: "请升级至最新版本客户端，以查看内容" },
							{ tag: "text", text: "" },
						],
					],
				}),
			},
		};

		expect(formatHistoryMessageContent(historyMsg, "ou_bot")).toBe(
			"[interactive card]",
		);
	});

	it("handles unsupported message types and deleted history items gracefully", () => {
		expect(
			buildPromptText(
				textMessage({
					message_type: "image",
					content: JSON.stringify({ image_key: "img_123" }),
				}),
				"ou_bot",
			),
		).toBe("[image message]");

		expect(
			formatHistoryMessageContent(
				{
					message_id: "om_del",
					msg_type: "text",
					create_time: "1760000000300",
					deleted: true,
				},
				"ou_bot",
			),
		).toBe("[deleted message]");
	});
});
