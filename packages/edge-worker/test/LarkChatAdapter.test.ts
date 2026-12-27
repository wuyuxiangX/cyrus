import type { SDKMessage } from "cyrus-claude-runner";
import type { IAgentRunner } from "cyrus-core";
import {
	LARK_PERMISSION_DENIED_CODE,
	LarkApiError,
	type LarkHistoryMessage,
	type LarkMessage,
	LarkMessageService,
	type LarkWebhookEvent,
} from "cyrus-lark-event-transport";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatRepositoryProvider } from "../src/ChatRepositoryProvider.js";
import {
	LarkChatAdapter,
	type LarkChatAdapterOptions,
	PROCESSED_REACTION,
	RECEIPT_REACTION,
} from "../src/LarkChatAdapter.js";
import { UserAccessControl } from "../src/UserAccessControl.js";

const credentials = {
	appId: "cli_test",
	appSecret: "sec_test",
	baseUrl: "https://open.feishu.cn",
};

const BOT_OPEN_ID = "ou_bot_cyrus";

const repositoryProvider = {
	getRepositoryPaths: () => ["/repos/cyrus"],
	getDefaultRepository: () => undefined,
	getDefaultLinearWorkspaceId: () => undefined,
} as unknown as ChatRepositoryProvider;

function groupMessage(overrides: Partial<LarkMessage> = {}): LarkMessage {
	return {
		message_id: "om_root_1",
		create_time: "1760000001000",
		chat_id: "oc_group_99",
		chat_type: "group",
		message_type: "text",
		content: JSON.stringify({ text: "@_user_1 what changed?" }),
		mentions: [
			{
				key: "@_user_1",
				id: { open_id: BOT_OPEN_ID },
				name: "Cyrus",
			},
		],
		...overrides,
	};
}

function dmMessage(overrides: Partial<LarkMessage> = {}): LarkMessage {
	return {
		message_id: "om_dm_1",
		create_time: "1760000002000",
		chat_id: "oc_dm_7",
		chat_type: "p2p",
		message_type: "text",
		content: JSON.stringify({ text: "ping" }),
		...overrides,
	};
}

function larkEvent(message: LarkMessage): LarkWebhookEvent {
	return {
		eventId: `evt_${message.message_id}`,
		trigger: message.chat_type === "group" ? "mention" : "direct_message",
		sender: {
			sender_id: { open_id: "ou_user_alice" },
			sender_type: "user",
		},
		message,
		botOpenId: BOT_OPEN_ID,
		botName: "Cyrus",
		credentials,
	};
}

function historyItem(
	id: string,
	createTime: string,
	text: string,
	senderType: "user" | "app" = "user",
	senderId = "ou_user_bob",
): LarkHistoryMessage {
	return {
		message_id: id,
		msg_type: "text",
		create_time: createTime,
		sender: { id: senderId, id_type: "open_id", sender_type: senderType },
		body: { content: JSON.stringify({ text }) },
	};
}

function runnerWithText(text: string): IAgentRunner {
	return {
		getMessages: () => [
			{
				type: "assistant",
				message: {
					content: [{ type: "text", text }],
				},
			},
		],
	} as unknown as IAgentRunner;
}

function assistantSdkMessage(
	content: Array<{ type: string; text?: string; name?: string }>,
): SDKMessage {
	return {
		type: "assistant",
		message: { content },
	} as unknown as SDKMessage;
}

function adapterWith(
	service: LarkMessageService,
	options: Partial<LarkChatAdapterOptions> = {},
) {
	return new LarkChatAdapter(repositoryProvider, undefined, {
		messageService: service,
		streamUpdateIntervalMs: 0,
		...options,
	});
}

describe("LarkChatAdapter", () => {
	let service: LarkMessageService;

	beforeEach(() => {
		vi.clearAllMocks();
		service = new LarkMessageService();
	});

	describe("thread identity & prompt extraction", () => {
		it("keys a top-level group mention and its in-thread replies identically", () => {
			const adapter = adapterWith(service);
			const root = adapter.getThreadKey(
				larkEvent(groupMessage({ message_id: "om_root_1" })),
			);
			const reply = adapter.getThreadKey(
				larkEvent(
					groupMessage({
						message_id: "om_reply_2",
						root_id: "om_root_1",
						thread_id: "omt_1",
					}),
				),
			);

			expect(root).toBe("oc_group_99:om_root_1");
			expect(reply).toBe(root);
		});

		it("keys DMs by chat_id", () => {
			const adapter = adapterWith(service);
			expect(adapter.getThreadKey(larkEvent(dmMessage()))).toBe("dm:oc_dm_7");
		});

		it("strips the bot mention when extracting task instructions", () => {
			const adapter = adapterWith(service);
			expect(adapter.extractTaskInstructions(larkEvent(groupMessage()))).toBe(
				"what changed?",
			);
		});
	});

	describe("cursor & thread catch-up", () => {
		it("zero-pads group timestamps so lexicographical order stays chronological", () => {
			const adapter = adapterWith(service);
			const earlier = adapter.getThreadContextTs(
				larkEvent(groupMessage({ create_time: "999999999999" })),
			);
			const later = adapter.getThreadContextTs(
				larkEvent(groupMessage({ create_time: "1000000000000" })),
			);

			expect(earlier).toBeDefined();
			expect(later).toBeDefined();
			expect(earlier! < later!).toBe(true);
			expect(
				adapter.getThreadContextTs(larkEvent(dmMessage())),
			).toBeUndefined();
		});

		it("loads full thread history on first mention and keeps other bots' messages while filtering Cyrus's own on catch-up", async () => {
			const fetchSpy = vi
				.spyOn(service, "fetchThreadMessages")
				.mockResolvedValue([
					historyItem("om_1", "1760000001000", "initial question"),
					historyItem(
						"om_2",
						"1760000002000",
						"bot reply",
						"app",
						credentials.appId,
					),
					historyItem(
						"om_2b",
						"1760000002500",
						"Triage bot created ENG-528",
						"app",
						"cli_other_triage_bot",
					),
					historyItem("om_3", "1760000003000", "human follow-up"),
					historyItem("om_4", "1760000004000", "@_user_1 thoughts?"),
				]);

			const adapter = adapterWith(service);
			const triggerEvent = larkEvent(
				groupMessage({
					message_id: "om_4",
					root_id: "om_1",
					thread_id: "omt_42",
					create_time: "1760000004000",
				}),
			);

			// Fresh session: labels Cyrus as assistant (you) and other bots as bot (<app_id>)
			const initial = await adapter.fetchThreadContext(triggerEvent);
			expect(fetchSpy).toHaveBeenCalledWith({
				credentials,
				threadId: "omt_42",
				limit: 50,
			});
			expect(initial).toContain("<lark_thread_context>");
			expect(initial).toContain("initial question");
			expect(initial).toContain("<author>assistant (you)</author>");
			expect(initial).toContain("<author>bot (cli_other_triage_bot)</author>");
			expect(initial).toContain("Triage bot created ENG-528");
			expect(initial).toContain("human follow-up");
			expect(initial).not.toContain("om_4");

			// Resumed session with cursor at om_1: excludes Cyrus's own reply om_2,
			// but KEEPS the other triage bot's reply om_2b and human follow-up om_3.
			const cursor = "1760000001000".padStart(20, "0");
			const catchup = await adapter.fetchThreadContext(triggerEvent, cursor);
			expect(catchup).toContain(
				"posted in this thread since you last had context",
			);
			expect(catchup).toContain("Triage bot created ENG-528");
			expect(catchup).toContain("human follow-up");
			expect(catchup).not.toContain("initial question");
			expect(catchup).not.toContain("bot reply");
		});

		it("falls back to fetching a quoted parent message when no thread_id exists yet", async () => {
			const fetchMsgSpy = vi
				.spyOn(service, "fetchMessage")
				.mockResolvedValue(
					historyItem("om_parent", "1760000000500", "quoted context"),
				);

			const adapter = adapterWith(service);
			const ctx = await adapter.fetchThreadContext(
				larkEvent(
					groupMessage({
						message_id: "om_child",
						parent_id: "om_parent",
						thread_id: undefined,
					}),
				),
			);

			expect(fetchMsgSpy).toHaveBeenCalledWith(credentials, "om_parent");
			expect(ctx).toContain("quoted context");
		});

		it("returns null on history fetch error so the cursor does not advance", async () => {
			vi.spyOn(service, "fetchThreadMessages").mockRejectedValue(
				new Error("network timeout"),
			);
			const adapter = adapterWith(service);
			const res = await adapter.fetchThreadContext(
				larkEvent(groupMessage({ thread_id: "omt_err" })),
			);
			expect(res).toBeNull();
		});
	});

	describe("CardKit streaming cards & fallback", () => {
		it("opens a streaming card, streams tool + text updates in sequence, and closes cleanly on postReply", async () => {
			const createSpy = vi
				.spyOn(service, "createStreamingCard")
				.mockResolvedValue("card_123");
			const sendEntitySpy = vi
				.spyOn(service, "replyWithCardEntity")
				.mockResolvedValue("om_card_reply");
			const updateSpy = vi
				.spyOn(service, "updateStreamingCardContent")
				.mockResolvedValue();
			const closeSpy = vi
				.spyOn(service, "closeStreamingCard")
				.mockResolvedValue();
			const staticReplySpy = vi
				.spyOn(service, "replyWithMarkdown")
				.mockResolvedValue("om_static");

			const adapter = adapterWith(service);
			const ev = larkEvent(groupMessage());

			await adapter.onTurnStart(ev);
			expect(createSpy).toHaveBeenCalledWith(
				credentials,
				"Thinking...",
				"Thinking...",
			);
			expect(sendEntitySpy).toHaveBeenCalledWith({
				credentials,
				messageId: "om_root_1",
				cardId: "card_123",
				replyInThread: true,
			});

			await adapter.onAgentMessage(
				ev,
				assistantSdkMessage([
					{ type: "tool_use", name: "mcp__linear__save_issue" },
				]),
			);
			// Let the first serialized write flush before the next intermediate turn arrives
			await new Promise((resolve) => setTimeout(resolve, 0));

			await adapter.onAgentMessage(
				ev,
				assistantSdkMessage([{ type: "text", text: "Checking the diff..." }]),
			);
			await new Promise((resolve) => setTimeout(resolve, 0));

			await adapter.postReply(ev, runnerWithText("All tests pass."));

			expect(staticReplySpy).not.toHaveBeenCalled();
			// Verify strictly increasing sequence across updates + close
			const updateCalls = updateSpy.mock.calls.map(([p]) => ({
				content: p.content,
				sequence: p.sequence,
			}));
			expect(updateCalls).toEqual([
				{ content: "Working...\n\n- Running `linear/save_issue`", sequence: 1 },
				{ content: "Checking the diff...", sequence: 2 },
				{ content: "All tests pass.", sequence: 3 },
			]);
			expect(closeSpy).toHaveBeenCalledWith({
				credentials,
				cardId: "card_123",
				sequence: 4,
				summary: "All tests pass.",
			});
		});

		it("automatically disables CardKit after permission error 99991672 and falls back to static Markdown cards", async () => {
			const createSpy = vi
				.spyOn(service, "createStreamingCard")
				.mockRejectedValue(
					new LarkApiError("missing scope", {
						status: 403,
						code: LARK_PERMISSION_DENIED_CODE,
					}),
				);
			const staticReplySpy = vi
				.spyOn(service, "replyWithMarkdown")
				.mockResolvedValue("om_static_1");

			const adapter = adapterWith(service);
			const firstEvent = larkEvent(groupMessage({ message_id: "om_first" }));
			await adapter.onTurnStart(firstEvent);
			await adapter.postReply(firstEvent, runnerWithText("Fallback answer"));

			expect(createSpy).toHaveBeenCalledTimes(1);
			expect(staticReplySpy).toHaveBeenCalledWith({
				credentials,
				messageId: "om_first",
				markdown: "Fallback answer",
				replyInThread: true,
			});

			// Second turn skips CardKit completely
			const secondEvent = larkEvent(groupMessage({ message_id: "om_second" }));
			await adapter.onTurnStart(secondEvent);
			await adapter.postReply(secondEvent, runnerWithText("Second answer"));
			expect(createSpy).toHaveBeenCalledTimes(1);
			expect(staticReplySpy).toHaveBeenCalledTimes(2);
		});

		it("closes an active streaming card cleanly when onTurnError is triggered", async () => {
			vi.spyOn(service, "createStreamingCard").mockResolvedValue("card_err");
			vi.spyOn(service, "replyWithCardEntity").mockResolvedValue("om_c");
			const updateSpy = vi
				.spyOn(service, "updateStreamingCardContent")
				.mockResolvedValue();
			const closeSpy = vi
				.spyOn(service, "closeStreamingCard")
				.mockResolvedValue();

			const adapter = adapterWith(service);
			const ev = larkEvent(dmMessage());

			await adapter.onTurnStart(ev);
			await adapter.onTurnError(ev, new Error("runner crashed"));

			expect(updateSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					cardId: "card_err",
					sequence: 1,
				}),
			);
			expect(closeSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					cardId: "card_err",
					sequence: 2,
				}),
			);
		});

		it("falls back to plain text when static Markdown card posting fails", async () => {
			vi.spyOn(service, "replyWithMarkdown").mockRejectedValue(
				new Error("card rejected"),
			);
			const textSpy = vi
				.spyOn(service, "replyWithText")
				.mockResolvedValue("om_txt");

			const adapter = adapterWith(service, { streamingCardEnabled: false });
			await adapter.postReply(larkEvent(dmMessage()), runnerWithText("Hello"));

			expect(textSpy).toHaveBeenCalledWith({
				credentials,
				messageId: "om_dm_1",
				text: "Hello",
				replyInThread: false,
			});
		});
	});

	describe("reactions & busy notice", () => {
		it("adds GLANCE on receipt, then removes it by reaction_id before adding DONE", async () => {
			const order: string[] = [];
			vi.spyOn(service, "addReaction").mockImplementation(
				async (_creds, _msgId, emoji) => {
					order.push(`add:${emoji}`);
					return emoji === RECEIPT_REACTION ? "rxn_glance_1" : "rxn_done_1";
				},
			);
			const removeSpy = vi
				.spyOn(service, "removeReaction")
				.mockImplementation(async () => {
					order.push("remove");
				});

			const adapter = adapterWith(service);
			const ev = larkEvent(groupMessage());

			await adapter.acknowledgeReceipt(ev);
			await adapter.acknowledgeProcessed(ev);

			expect(removeSpy).toHaveBeenCalledWith(
				credentials,
				"om_root_1",
				"rxn_glance_1",
			);
			expect(order).toEqual([
				`add:${RECEIPT_REACTION}`,
				"remove",
				`add:${PROCESSED_REACTION}`,
			]);
		});

		it("replies in-thread when notifying busy in a group", async () => {
			const textSpy = vi
				.spyOn(service, "replyWithText")
				.mockResolvedValue("om_busy");
			const adapter = adapterWith(service);

			await adapter.notifyBusy(larkEvent(groupMessage()));

			expect(textSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					messageId: "om_root_1",
					replyInThread: true,
				}),
			);
		});
	});

	describe("DM commands, quoted context, thread following & access control", () => {
		it("rotates DM thread key on /new and /reset without running an agent turn", async () => {
			const replySpy = vi
				.spyOn(service, "replyWithText")
				.mockResolvedValue("om_reset_ack");
			const adapter = adapterWith(service);

			const firstDm = larkEvent(dmMessage({ message_id: "om_dm_a" }));
			expect(adapter.getThreadKey(firstDm)).toBe("dm:oc_dm_7");

			const handledNew = await adapter.handleCommand(
				larkEvent(
					dmMessage({
						message_id: "om_dm_cmd1",
						content: JSON.stringify({ text: "/new" }),
					}),
				),
			);
			expect(handledNew).toBe(true);
			expect(replySpy).toHaveBeenCalledTimes(1);
			expect(adapter.getThreadKey(firstDm)).toBe("dm:oc_dm_7:g1");

			const handledReset = await adapter.handleCommand(
				larkEvent(
					dmMessage({
						message_id: "om_dm_cmd2",
						content: JSON.stringify({ text: " /RESET " }),
					}),
				),
			);
			expect(handledReset).toBe(true);
			expect(adapter.getThreadKey(firstDm)).toBe("dm:oc_dm_7:g2");

			// Group /new is not intercepted
			const groupNew = await adapter.handleCommand(
				larkEvent(
					groupMessage({
						content: JSON.stringify({ text: "@_user_1 /new" }),
					}),
				),
			);
			expect(groupNew).toBe(false);
		});

		it("fetches quoted parent message context in DMs when parent_id is present", async () => {
			const fetchMsgSpy = vi
				.spyOn(service, "fetchMessage")
				.mockResolvedValue(
					historyItem("om_dm_prev", "1760000001000", "earlier DM detail"),
				);
			const adapter = adapterWith(service);

			const ctx = await adapter.fetchThreadContext(
				larkEvent(dmMessage({ parent_id: "om_dm_prev" })),
			);
			expect(fetchMsgSpy).toHaveBeenCalledWith(credentials, "om_dm_prev");
			expect(ctx).toContain("earlier DM detail");
		});

		it("follows the active thread owner, pauses deterministically when another user speaks, and resumes on @mention", async () => {
			const createCardSpy = vi
				.spyOn(service, "createStreamingCard")
				.mockResolvedValue("card_follow_1");
			vi.spyOn(service, "replyWithCardEntity").mockResolvedValue("om_card_1");
			const adapter = adapterWith(service);

			const ownerMention = larkEvent(
				groupMessage({
					message_id: "om_root_1",
					thread_id: "omt_1",
				}),
			);
			ownerMention.sender = {
				sender_id: { open_id: "ou_owner" },
				sender_type: "user",
			};

			// 1. Explicit @mention initiates & claims active follow ownership
			expect(adapter.isSessionInitiatingEvent(ownerMention)).toBe(true);
			adapter.onEventAccepted(ownerMention);

			// 2. Same owner follows up without @mention -> accepted and gets instant streaming card
			const ownerFollowup: LarkWebhookEvent = {
				...larkEvent(
					groupMessage({
						message_id: "om_follow_1",
						root_id: "om_root_1",
						thread_id: "omt_1",
						mentions: undefined,
						content: JSON.stringify({ text: "what about error handling?" }),
					}),
				),
				trigger: "thread_reply",
				sender: {
					sender_id: { open_id: "ou_owner" },
					sender_type: "user",
				},
			};
			expect(adapter.isSessionInitiatingEvent(ownerFollowup)).toBe(false);
			expect(adapter.shouldFollowThreadEvent(ownerFollowup)).toBe(true);
			await adapter.onTurnStart(ownerFollowup);
			expect(createCardSpy).toHaveBeenCalledTimes(1);

			// 3. Another participant speaks without @mention -> paused immediately
			const colleagueReply: LarkWebhookEvent = {
				...ownerFollowup,
				message: { ...ownerFollowup.message, message_id: "om_colleague_1" },
				sender: {
					sender_id: { open_id: "ou_colleague" },
					sender_type: "user",
				},
			};
			expect(adapter.shouldFollowThreadEvent(colleagueReply)).toBe(false);

			// 4. Even the original owner's next non-@ reply stays paused during multi-person chat
			const ownerToColleague: LarkWebhookEvent = {
				...ownerFollowup,
				message: { ...ownerFollowup.message, message_id: "om_owner_2" },
			};
			expect(adapter.shouldFollowThreadEvent(ownerToColleague)).toBe(false);

			// 5. Explicit @mention wakes the thread up again
			const wakeMention = larkEvent(
				groupMessage({
					message_id: "om_wake_1",
					root_id: "om_root_1",
					thread_id: "omt_1",
				}),
			);
			wakeMention.sender = {
				sender_id: { open_id: "ou_owner" },
				sender_type: "user",
			};
			expect(adapter.shouldFollowThreadEvent(wakeMention)).toBe(true);
			adapter.onEventAccepted(wakeMention);
			expect(adapter.shouldFollowThreadEvent(ownerToColleague)).toBe(true);

			// System prompt embeds the hidden origin marker anchored on the root message
			// and instructs Adopt-or-Create when an issue already exists in the thread.
			const prompt = adapter.buildSystemPrompt(ownerFollowup);
			expect(prompt).toContain(
				"<!-- cyrus:lark-origin message_id=om_root_1 chat_id=oc_group_99 chat_type=group -->",
			);
			expect(prompt).toContain("do NOT create a duplicate");
		});

		it("enforces chat blocklist/allowlist and { larkOpenId } user access control", () => {
			const uac = new UserAccessControl(
				{
					allowedUsers: [{ id: "*" }, { larkOpenId: "ou_allowed" }],
					blockedUsers: [{ larkOpenId: "ou_blocked" }],
					blockBehavior: "comment",
				},
				new Map(),
			);

			const adapter = adapterWith(service, {
				userAccessControl: uac,
				isChatBlocked: (chatId) => chatId === "oc_bad",
				isChatAllowed: (chatId) => chatId !== "oc_unlisted",
			});

			// Blocked chat -> silent denial
			expect(
				adapter.checkAccess(larkEvent(groupMessage({ chat_id: "oc_bad" }))),
			).toEqual({ allowed: false, reason: "Lark chat is blocked" });

			// Unlisted chat -> silent denial
			expect(
				adapter.checkAccess(
					larkEvent(groupMessage({ chat_id: "oc_unlisted" })),
				),
			).toEqual({
				allowed: false,
				reason: "Lark chat is not in allowlist",
			});

			// Allowed user in allowed chat
			const allowedEv = larkEvent(groupMessage());
			allowedEv.sender = {
				sender_id: { open_id: "ou_allowed" },
				sender_type: "user",
			};
			expect(adapter.checkAccess(allowedEv)).toEqual({ allowed: true });

			// Blocked user in comment mode gets a reply on direct mention
			const blockedEv = larkEvent(groupMessage());
			blockedEv.sender = {
				sender_id: { open_id: "ou_blocked" },
				sender_type: "user",
			};
			const blockedDecision = adapter.checkAccess(blockedEv);
			expect(blockedDecision.allowed).toBe(false);
			if (!blockedDecision.allowed) {
				expect(blockedDecision.reply).toContain("ou_blocked");
			}

			// Denied passive thread_reply stays silent even in comment mode
			const deniedPassive: LarkWebhookEvent = {
				...blockedEv,
				trigger: "thread_reply",
			};
			const passiveDecision = adapter.checkAccess(deniedPassive);
			expect(passiveDecision.allowed).toBe(false);
			if (!passiveDecision.allowed) {
				expect(passiveDecision.reply).toBeUndefined();
			}
		});
	});
});
