import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	LarkApiError,
	LarkMessageService,
	STREAMING_CARD_ELEMENT_ID,
} from "../src/LarkMessageService.js";
import {
	LARK_DOMAIN_URLS,
	type LarkCredentials,
	type LarkHistoryMessage,
	resolveLarkBaseUrl,
} from "../src/types.js";

const credentials: LarkCredentials = {
	appId: "cli_test_app",
	appSecret: "sec_test_secret",
	baseUrl: "https://open.feishu.cn/",
};

function jsonResponse(body: unknown, ok = true, status = 200) {
	return {
		ok,
		status,
		statusText: ok ? "OK" : "Bad Request",
		json: async () => body,
	};
}

function historyMessage(
	id: string,
	createTime: string,
	text: string,
): LarkHistoryMessage {
	return {
		message_id: id,
		msg_type: "text",
		create_time: createTime,
		sender: { id: "ou_user_1", id_type: "open_id", sender_type: "user" },
		body: { content: JSON.stringify({ text }) },
	};
}

describe("resolveLarkBaseUrl", () => {
	it("resolves feishu, lark, default, and custom URLs", () => {
		expect(resolveLarkBaseUrl()).toBe(LARK_DOMAIN_URLS.lark);
		expect(resolveLarkBaseUrl("lark")).toBe("https://open.larksuite.com");
		expect(resolveLarkBaseUrl("FEISHU")).toBe("https://open.feishu.cn");
		expect(resolveLarkBaseUrl("https://open.private-lark.local///")).toBe(
			"https://open.private-lark.local",
		);
	});

	it("rejects unrecognized domain values", () => {
		expect(() => resolveLarkBaseUrl("invalid-region")).toThrow(
			/Invalid LARK_DOMAIN/,
		);
	});
});

describe("LarkMessageService", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	describe("tenant_access_token lifecycle", () => {
		it("caches the token across calls and trims trailing slash on baseUrl", async () => {
			const fetchMock = vi
				.fn()
				.mockResolvedValueOnce(
					jsonResponse({
						code: 0,
						tenant_access_token: "t-cached-token",
						expire: 7200,
					}),
				)
				.mockResolvedValueOnce(
					jsonResponse({
						code: 0,
						bot: { open_id: "ou_bot_1", app_name: "Cyrus" },
					}),
				)
				.mockResolvedValueOnce(
					jsonResponse({
						code: 0,
						data: { reaction_id: "rxn_1" },
					}),
				);
			vi.stubGlobal("fetch", fetchMock);

			const service = new LarkMessageService();
			const info = await service.getBotInfo(credentials);
			const rxnId = await service.addReaction(credentials, "om_1", "GLANCE");

			expect(info).toEqual({ openId: "ou_bot_1", appName: "Cyrus" });
			expect(rxnId).toBe("rxn_1");
			// 1 auth call + 2 API calls (second API call reused cached token)
			expect(fetchMock).toHaveBeenCalledTimes(3);
			expect(fetchMock.mock.calls[0]?.[0]).toBe(
				"https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
			);
			expect(fetchMock.mock.calls[1]?.[0]).toBe(
				"https://open.feishu.cn/open-apis/bot/v3/info",
			);
			expect(
				(fetchMock.mock.calls[2]?.[1] as { headers: Record<string, string> })
					.headers.Authorization,
			).toBe("Bearer t-cached-token");
		});

		it("refreshes the token and retries once on expired token code 99991663", async () => {
			const fetchMock = vi
				.fn()
				.mockResolvedValueOnce(
					jsonResponse({
						code: 0,
						tenant_access_token: "t-stale",
						expire: 7200,
					}),
				)
				.mockResolvedValueOnce(
					jsonResponse({ code: 99991663, msg: "token expired" }),
				)
				.mockResolvedValueOnce(
					jsonResponse({
						code: 0,
						tenant_access_token: "t-fresh",
						expire: 7200,
					}),
				)
				.mockResolvedValueOnce(
					jsonResponse({ code: 0, data: { message_id: "om_reply_1" } }),
				);
			vi.stubGlobal("fetch", fetchMock);

			const service = new LarkMessageService();
			const replyId = await service.replyWithText({
				credentials,
				messageId: "om_1",
				text: "hello",
			});

			expect(replyId).toBe("om_reply_1");
			expect(fetchMock).toHaveBeenCalledTimes(4);
			expect(
				(fetchMock.mock.calls[3]?.[1] as { headers: Record<string, string> })
					.headers.Authorization,
			).toBe("Bearer t-fresh");
		});
	});

	describe("reply & CardKit streaming", () => {
		it("replies in-thread with a Card JSON 2.0 Markdown card", async () => {
			const fetchMock = vi
				.fn()
				.mockResolvedValueOnce(
					jsonResponse({ code: 0, tenant_access_token: "t-1", expire: 7200 }),
				)
				.mockResolvedValueOnce(
					jsonResponse({ code: 0, data: { message_id: "om_reply_2" } }),
				);
			vi.stubGlobal("fetch", fetchMock);

			const service = new LarkMessageService();
			const id = await service.replyWithMarkdown({
				credentials,
				messageId: "om_root",
				markdown: "**All green**",
				replyInThread: true,
			});

			expect(id).toBe("om_reply_2");
			const [url, init] = fetchMock.mock.calls[1] as [
				string,
				{ method: string; body: string },
			];
			expect(url).toBe(
				"https://open.feishu.cn/open-apis/im/v1/messages/om_root/reply",
			);
			const body = JSON.parse(init.body);
			expect(body.msg_type).toBe("interactive");
			expect(body.reply_in_thread).toBe(true);
			const card = JSON.parse(body.content);
			expect(card.schema).toBe("2.0");
			expect(card.body.elements[0]).toEqual({
				tag: "markdown",
				content: "**All green**",
			});
		});

		it("creates, replies with, streams to, and closes a CardKit streaming card", async () => {
			const fetchMock = vi
				.fn()
				.mockResolvedValueOnce(
					jsonResponse({ code: 0, tenant_access_token: "t-1", expire: 7200 }),
				)
				.mockResolvedValueOnce(
					jsonResponse({ code: 0, data: { card_id: "7355372766134157313" } }),
				)
				.mockResolvedValueOnce(
					jsonResponse({ code: 0, data: { message_id: "om_card_reply" } }),
				)
				.mockResolvedValueOnce(jsonResponse({ code: 0 }))
				.mockResolvedValueOnce(jsonResponse({ code: 0 }));
			vi.stubGlobal("fetch", fetchMock);

			const service = new LarkMessageService();
			const cardId = await service.createStreamingCard(
				credentials,
				"Thinking...",
			);
			expect(cardId).toBe("7355372766134157313");

			const createBody = JSON.parse(
				(fetchMock.mock.calls[1]?.[1] as { body: string }).body,
			);
			expect(createBody.type).toBe("card_json");
			const cardJson = JSON.parse(createBody.data);
			expect(cardJson.config.streaming_mode).toBe(true);
			expect(cardJson.config.update_multi).toBe(true);
			expect(cardJson.body.elements[0].element_id).toBe(
				STREAMING_CARD_ELEMENT_ID,
			);

			await service.replyWithCardEntity({
				credentials,
				messageId: "om_root",
				cardId,
				replyInThread: true,
			});
			const sendBody = JSON.parse(
				(fetchMock.mock.calls[2]?.[1] as { body: string }).body,
			);
			expect(JSON.parse(sendBody.content)).toEqual({
				type: "card",
				data: { card_id: cardId },
			});
			expect(sendBody.reply_in_thread).toBe(true);

			await service.updateStreamingCardContent({
				credentials,
				cardId,
				content: "Final answer",
				sequence: 1,
			});
			expect(fetchMock.mock.calls[3]?.[0]).toBe(
				`https://open.feishu.cn/open-apis/cardkit/v1/cards/${cardId}/elements/content/content`,
			);
			expect(
				JSON.parse((fetchMock.mock.calls[3]?.[1] as { body: string }).body),
			).toEqual({
				content: "Final answer",
				sequence: 1,
			});

			await service.closeStreamingCard({
				credentials,
				cardId,
				sequence: 2,
				summary: "Final answer",
			});
			expect(fetchMock.mock.calls[4]?.[0]).toBe(
				`https://open.feishu.cn/open-apis/cardkit/v1/cards/${cardId}/settings`,
			);
			const closeBody = JSON.parse(
				(fetchMock.mock.calls[4]?.[1] as { body: string }).body,
			);
			expect(closeBody.sequence).toBe(2);
			expect(JSON.parse(closeBody.settings)).toEqual({
				config: {
					streaming_mode: false,
					summary: { content: "Final answer" },
				},
			});
		});

		it("throws LarkApiError preserving Feishu error code on permission failure", async () => {
			const fetchMock = vi
				.fn()
				.mockResolvedValueOnce(
					jsonResponse({ code: 0, tenant_access_token: "t-1", expire: 7200 }),
				)
				.mockResolvedValueOnce(
					jsonResponse(
						{
							code: 99991672,
							msg: "Access denied. Missing cardkit:card:write",
						},
						false,
						403,
					),
				);
			vi.stubGlobal("fetch", fetchMock);

			const service = new LarkMessageService();
			await expect(
				service.createStreamingCard(credentials, "Thinking..."),
			).rejects.toSatisfy(
				(err: unknown) =>
					err instanceof LarkApiError &&
					err.code === 99991672 &&
					err.status === 403,
			);
		});

		it("supports full CardKit card entity creation and PUT full updates", async () => {
			const fetchMock = vi
				.fn()
				.mockResolvedValueOnce(
					jsonResponse({ code: 0, tenant_access_token: "t-1", expire: 7200 }),
				)
				.mockResolvedValueOnce(
					jsonResponse({ code: 0, data: { card_id: "card_full_1" } }),
				)
				.mockResolvedValueOnce(jsonResponse({ code: 0 }));
			vi.stubGlobal("fetch", fetchMock);

			const service = new LarkMessageService();
			const cardJson = JSON.stringify({
				schema: "2.0",
				config: { update_multi: true },
				body: { elements: [{ tag: "markdown", content: "In progress" }] },
			});
			const cardId = await service.createCardEntity(credentials, cardJson);
			expect(cardId).toBe("card_full_1");

			await service.updateCardEntity({
				credentials,
				cardId,
				cardJson,
				sequence: 1,
			});

			expect(fetchMock.mock.calls[2]?.[0]).toBe(
				"https://open.feishu.cn/open-apis/cardkit/v1/cards/card_full_1",
			);
			const init = fetchMock.mock.calls[2]?.[1] as {
				method: string;
				body: string;
			};
			expect(init.method).toBe("PUT");
			expect(JSON.parse(init.body)).toEqual({
				card: { type: "card_json", data: cardJson },
				sequence: 1,
			});
		});

		it("re-enables streaming_mode and retries once on CardKit 10-minute timeout code 200850", async () => {
			const fetchMock = vi
				.fn()
				.mockResolvedValueOnce(
					jsonResponse({ code: 0, tenant_access_token: "t-1", expire: 7200 }),
				)
				.mockResolvedValueOnce(
					jsonResponse({ code: 200850, msg: "streaming timeout" }, false, 400),
				)
				.mockResolvedValueOnce(jsonResponse({ code: 0 }))
				.mockResolvedValueOnce(jsonResponse({ code: 0 }));
			vi.stubGlobal("fetch", fetchMock);

			const service = new LarkMessageService();
			const finalSeq = await service.updateStreamingCardContent({
				credentials,
				cardId: "card_long",
				content: "Still working...",
				sequence: 5,
			});

			expect(finalSeq).toBe(7);
			// Call 2: PATCH settings to re-arm streaming_mode=true at sequence 6
			expect(fetchMock.mock.calls[2]?.[0]).toBe(
				"https://open.feishu.cn/open-apis/cardkit/v1/cards/card_long/settings",
			);
			const rearmBody = JSON.parse(
				(fetchMock.mock.calls[2]?.[1] as { body: string }).body,
			);
			expect(rearmBody.sequence).toBe(6);
			expect(JSON.parse(rearmBody.settings)).toEqual({
				config: { streaming_mode: true },
			});
			// Call 3: retry PUT content at sequence 7
			const retryBody = JSON.parse(
				(fetchMock.mock.calls[3]?.[1] as { body: string }).body,
			);
			expect(retryBody).toEqual({
				content: "Still working...",
				sequence: 7,
			});
		});
	});

	describe("history & reactions", () => {
		it("fetches thread messages newest-first from Feishu and reverses to oldest-first", async () => {
			const fetchMock = vi
				.fn()
				.mockResolvedValueOnce(
					jsonResponse({ code: 0, tenant_access_token: "t-1", expire: 7200 }),
				)
				.mockResolvedValueOnce(
					jsonResponse({
						code: 0,
						data: {
							items: [
								historyMessage("om_3", "1760000003000", "third"),
								historyMessage("om_2", "1760000002000", "second"),
								historyMessage("om_1", "1760000001000", "first"),
							],
						},
					}),
				);
			vi.stubGlobal("fetch", fetchMock);

			const messages = await new LarkMessageService().fetchThreadMessages({
				credentials,
				threadId: "omt_123",
				limit: 50,
			});

			const url = new URL(fetchMock.mock.calls[1]?.[0] as string);
			expect(url.pathname).toBe("/open-apis/im/v1/messages");
			expect(url.searchParams.get("container_id_type")).toBe("thread");
			expect(url.searchParams.get("container_id")).toBe("omt_123");
			expect(url.searchParams.get("sort_type")).toBe("ByCreateTimeDesc");
			expect(url.searchParams.get("page_size")).toBe("50");
			expect(messages.map((m) => m.message_id)).toEqual([
				"om_1",
				"om_2",
				"om_3",
			]);
		});

		it("removes a reaction by reaction_id", async () => {
			const fetchMock = vi
				.fn()
				.mockResolvedValueOnce(
					jsonResponse({ code: 0, tenant_access_token: "t-1", expire: 7200 }),
				)
				.mockResolvedValueOnce(jsonResponse({ code: 0 }));
			vi.stubGlobal("fetch", fetchMock);

			await new LarkMessageService().removeReaction(
				credentials,
				"om_42",
				"rxn_99",
			);

			expect(fetchMock.mock.calls[1]?.[0]).toBe(
				"https://open.feishu.cn/open-apis/im/v1/messages/om_42/reactions/rxn_99",
			);
			expect((fetchMock.mock.calls[1]?.[1] as { method: string }).method).toBe(
				"DELETE",
			);
		});
	});
});
