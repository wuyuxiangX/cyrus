import type { AgentActivityContent } from "cyrus-core";
import {
	LARK_PERMISSION_DENIED_CODE,
	LarkApiError,
	LarkMessageService,
} from "cyrus-lark-event-transport";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CompositeActivitySink } from "../src/sinks/CompositeActivitySink.js";
import type { IActivitySink } from "../src/sinks/IActivitySink.js";
import {
	LarkIssueProgressSink,
	parseLarkOriginTag,
} from "../src/sinks/LarkIssueProgressSink.js";

const credentials = {
	appId: "cli_test",
	appSecret: "sec_test",
	baseUrl: "https://open.feishu.cn",
};

describe("parseLarkOriginTag", () => {
	it("parses hidden HTML comment origin markers", () => {
		const desc =
			"Fix login bug\n\n<!-- cyrus:lark-origin message_id=om_root_1 chat_id=oc_group_9 chat_type=group -->";
		expect(parseLarkOriginTag(desc)).toEqual({
			messageId: "om_root_1",
			chatId: "oc_group_9",
			chatType: "group",
		});
	});

	it("parses bracket tag syntax with optional chat type", () => {
		expect(parseLarkOriginTag("Please fix [lark_origin=om_dm_1:p2p]")).toEqual({
			messageId: "om_dm_1",
			chatType: "p2p",
		});
		expect(parseLarkOriginTag("[lark_origin=om_grp_2]")).toEqual({
			messageId: "om_grp_2",
			chatType: "group",
		});
	});

	it("returns null when no origin marker is present", () => {
		expect(parseLarkOriginTag("Normal description [repo=acme-app]")).toBeNull();
		expect(parseLarkOriginTag(undefined)).toBeNull();
	});
});

describe("CompositeActivitySink", () => {
	it("returns primary result and isolates observer errors", async () => {
		const primary: IActivitySink = {
			id: "linear-ws-1",
			postActivity: vi.fn().mockResolvedValue({ activityId: "act-1" }),
			createAgentSession: vi.fn().mockResolvedValue("sess-1"),
		};
		const failingObserver: IActivitySink = {
			id: "lark-observer",
			postActivity: vi.fn().mockRejectedValue(new Error("lark down")),
			createAgentSession: vi.fn(),
		};

		const composite = new CompositeActivitySink(primary, [failingObserver]);
		const result = await composite.postActivity("sess-1", {
			type: "thought",
			body: "Working",
		} as AgentActivityContent);

		expect(result).toEqual({ activityId: "act-1" });
		expect(primary.postActivity).toHaveBeenCalledTimes(1);
		expect(failingObserver.postActivity).toHaveBeenCalledTimes(1);
	});
});

describe("LarkIssueProgressSink", () => {
	let service: LarkMessageService;

	beforeEach(() => {
		vi.clearAllMocks();
		service = new LarkMessageService();
	});

	it("creates one CardKit progress card, updates in-place with color transitions, and finishes green", async () => {
		const createSpy = vi
			.spyOn(service, "createCardEntity")
			.mockResolvedValue("card_progress_1");
		const replyEntitySpy = vi
			.spyOn(service, "replyWithCardEntity")
			.mockResolvedValue("om_card_msg");
		const updateSpy = vi.spyOn(service, "updateCardEntity").mockResolvedValue();

		const sink = new LarkIssueProgressSink({
			credentials,
			origin: { messageId: "om_root_1", chatType: "group" },
			issue: {
				identifier: "ENG-521",
				title: "Fix refresh token",
				url: "https://linear.app/acme/issue/ENG-521",
				repositoryName: "acme-app",
			},
			messageService: service,
			updateIntervalMs: 0,
		});

		await sink.postActivity("sess-1", {
			type: "action",
			action: "Read",
			parameter: "src/auth.ts",
		} as AgentActivityContent);
		await new Promise((resolve) => setTimeout(resolve, 0));

		await sink.postActivity("sess-1", {
			type: "elicitation",
			body: "Should we also migrate existing rows?",
		} as AgentActivityContent);

		await sink.postActivity("sess-1", {
			type: "response",
			body: "Opened PR #42 with unit tests.",
		} as AgentActivityContent);

		expect(createSpy).toHaveBeenCalledTimes(1);
		expect(replyEntitySpy).toHaveBeenCalledWith({
			credentials,
			messageId: "om_root_1",
			cardId: "card_progress_1",
			replyInThread: true,
		});

		// Initial card is blue (In Progress)
		const initialCard = JSON.parse(createSpy.mock.calls[0]?.[1] as string);
		expect(initialCard.header.template).toBe("blue");
		expect(initialCard.header.title.content).toBe("ENG-521 · In Progress");
		expect(initialCard.body.elements[0].content).toContain("Read");

		// Two full-card updates: orange (Needs Input) at seq 1, green (Completed) at seq 2
		expect(updateSpy).toHaveBeenCalledTimes(2);
		const elicitationCard = JSON.parse(
			updateSpy.mock.calls[0]?.[0].cardJson as string,
		);
		expect(updateSpy.mock.calls[0]?.[0].sequence).toBe(1);
		expect(elicitationCard.header.template).toBe("orange");
		expect(elicitationCard.body.elements[0].content).toContain(
			"migrate existing rows",
		);

		const finalCard = JSON.parse(
			updateSpy.mock.calls[1]?.[0].cardJson as string,
		);
		expect(updateSpy.mock.calls[1]?.[0].sequence).toBe(2);
		expect(finalCard.header.template).toBe("green");
		expect(finalCard.header.title.content).toBe("ENG-521 · Completed");
		expect(finalCard.body.elements[0].content).toContain("Opened PR #42");
		expect(finalCard.body.elements[0].content).toContain(
			"https://linear.app/acme/issue/ENG-521",
		);
	});

	it("falls back to milestone-only static replies when CardKit permission 99991672 is missing", async () => {
		vi.spyOn(service, "createCardEntity").mockRejectedValue(
			new LarkApiError("missing cardkit:card:write", {
				status: 403,
				code: LARK_PERMISSION_DENIED_CODE,
			}),
		);
		const staticReplySpy = vi
			.spyOn(service, "replyWithMarkdown")
			.mockResolvedValue("om_fallback");

		const sink = new LarkIssueProgressSink({
			credentials,
			origin: { messageId: "om_dm_1", chatType: "p2p" },
			issue: { identifier: "ENG-522", title: "Add export" },
			messageService: service,
			updateIntervalMs: 0,
		});

		// Intermediate actions must not spam static replies
		await sink.postActivity("sess-2", {
			type: "action",
			action: "Read",
			parameter: "src/index.ts",
		} as AgentActivityContent);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(staticReplySpy).not.toHaveBeenCalled();

		// Final error/response posts a single clean milestone card
		await sink.postActivity("sess-2", {
			type: "error",
			body: "Build failed on typecheck",
		} as AgentActivityContent);
		expect(staticReplySpy).toHaveBeenCalledTimes(1);
		expect(staticReplySpy).toHaveBeenCalledWith(
			expect.objectContaining({
				messageId: "om_dm_1",
				replyInThread: false,
				markdown: expect.stringContaining("Build failed on typecheck"),
			}),
		);
	});
});
