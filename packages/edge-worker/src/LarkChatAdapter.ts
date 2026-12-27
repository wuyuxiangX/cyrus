import type { SDKMessage } from "cyrus-claude-runner";
import type { IAgentRunner, ILogger } from "cyrus-core";
import { createLogger } from "cyrus-core";
import {
	buildCardSummary,
	buildPromptText,
	formatHistoryMessageContent,
	LARK_PERMISSION_DENIED_CODE,
	LarkApiError,
	type LarkHistoryMessage,
	LarkMessageService,
	type LarkWebhookEvent,
} from "cyrus-lark-event-transport";
import type { ChatRepositoryProvider } from "./ChatRepositoryProvider.js";
import type {
	ChatAccessDecision,
	ChatPlatformAdapter,
} from "./ChatSessionHandler.js";
import type { UserAccessControl } from "./UserAccessControl.js";

/** How many thread messages a single catch-up read carries (Feishu page_size max is 50). */
const THREAD_CONTEXT_MESSAGE_LIMIT = 50;

/**
 * Width the millisecond timestamp cursor is padded to.
 *
 * ChatSessionHandler compares cursors lexicographically as strings. Feishu
 * `create_time` is a millisecond epoch string (13 digits); padding ensures
 * strict chronological comparison regardless of digit length.
 */
const CURSOR_WIDTH = 20;

/**
 * Reaction added when a message is received and queued for processing (👀).
 *
 * Feishu's emoji_type enum is case-sensitive and uses `GLANCE` for the eyes
 * reaction rather than Slack/Zulip's `eyes`.
 */
export const RECEIPT_REACTION = "GLANCE";

/**
 * Reaction that replaces the receipt one once the agent finished its turn (✅).
 *
 * Feishu uses `DONE` for the completion checkmark rather than `white_check_mark`.
 */
export const PROCESSED_REACTION = "DONE";

/** Minimum interval between CardKit streaming content updates to respect QPS limits. */
const DEFAULT_STREAM_UPDATE_INTERVAL_MS = 250;

/** Maximum number of in-memory receipt reaction IDs to retain. */
const MAX_TRACKED_REACTIONS = 1000;

/** Maximum number of recent tool steps displayed inside a streaming card preview. */
const MAX_DISPLAYED_TOOL_STEPS = 5;

const INITIAL_THINKING_TEXT = "Thinking...";

const DM_RESET_COMMANDS = new Set(["/new", "/reset"]);

interface ThreadFollowState {
	/** open_id of the user who last @mentioned Cyrus in this group thread */
	ownerOpenId: string;
	/** True once another participant spoke in the thread without @mentioning Cyrus */
	paused: boolean;
}

interface StreamingTurnState {
	cardId: string | null;
	sequence: number;
	chain: Promise<void>;
	lastSentAt: number;
	lastSentContent: string;
	pendingContent: string | null;
	flushTimer: ReturnType<typeof setTimeout> | null;
	latestAssistantText: string;
	toolSteps: string[];
	activeTool: string | null;
	closed: boolean;
}

export interface LarkChatAdapterOptions {
	repositoryRoutingContext?: string;
	messageService?: LarkMessageService;
	/**
	 * Enable Feishu CardKit v1 live streaming cards (`streaming_mode: true`).
	 * Defaults to `true`. If the app lacks `cardkit:card:write`, the adapter
	 * automatically falls back to static Markdown cards.
	 */
	streamingCardEnabled?: boolean;
	/** Override minimum interval (ms) between streaming card updates (for testing). */
	streamUpdateIntervalMs?: number;
	/** Access control shared with Linear/Slack (`{ larkOpenId }` entries apply). */
	userAccessControl?: UserAccessControl;
	/** Live read of `larkBlockedChatIds`. */
	isChatBlocked?: (chatId: string) => boolean;
	/** Live read of `larkAllowedChatIds`; omitted allows all unblocked chats. */
	isChatAllowed?: (chatId: string) => boolean;
}

/**
 * Lark / Feishu implementation of ChatPlatformAdapter.
 *
 * Group chats and direct messages have intentionally distinct lifecycles:
 * - **Group threads**: keyed by `${chat_id}:${root_id || message_id}` with
 *   `reply_in_thread: true`. By default requires an explicit `@mention` (with
 *   automatic catch-up of up to 50 missed thread messages). When
 *   `larkThreadFollowing` is enabled, Cyrus deterministically follows the user
 *   who `@mentioned` it in that thread without requiring repeated `@mentions`,
 *   and immediately pauses with zero LLM calls the moment another participant
 *   speaks in the thread — resuming only when an authorized user `@mentions`
 *   Cyrus again (at which point missed thread context is caught up automatically).
 * - **Direct messages (`p2p`)**: always addressed to Cyrus, always get instant
 *   CardKit streaming cards, support `/new` / `/reset` to start a fresh
 *   conversation generation without burning tokens, and pull quoted parent
 *   messages (`parent_id`) as context when the user replies to an earlier message.
 */
export class LarkChatAdapter implements ChatPlatformAdapter<LarkWebhookEvent> {
	readonly platformName = "lark" as const;
	private repositoryProvider: ChatRepositoryProvider;
	private repositoryRoutingContext: string;
	private messageService: LarkMessageService;
	private logger: ILogger;
	private streamingCardEnabled: boolean;
	private streamUpdateIntervalMs: number;
	private readonly userAccessControl?: UserAccessControl;
	private readonly isChatBlocked?: (chatId: string) => boolean;
	private readonly isChatAllowed?: (chatId: string) => boolean;
	private cardKitUnavailable = false;
	private receiptReactionIds = new Map<string, string>();
	private streamingTurns = new Map<string, StreamingTurnState>();
	/** Per-DM generation counter incremented by `/new` or `/reset`. */
	private dmGenerations = new Map<string, number>();
	/** Per-group-thread single-owner follow state (used when larkThreadFollowing is on). */
	private threadFollowState = new Map<string, ThreadFollowState>();

	constructor(
		repositoryProvider: ChatRepositoryProvider,
		logger?: ILogger,
		options?: LarkChatAdapterOptions,
	) {
		this.repositoryProvider = repositoryProvider;
		this.repositoryRoutingContext =
			options?.repositoryRoutingContext?.trim() || "";
		this.messageService = options?.messageService ?? new LarkMessageService();
		this.streamingCardEnabled = options?.streamingCardEnabled ?? true;
		this.streamUpdateIntervalMs =
			options?.streamUpdateIntervalMs ?? DEFAULT_STREAM_UPDATE_INTERVAL_MS;
		this.userAccessControl = options?.userAccessControl;
		this.isChatBlocked = options?.isChatBlocked;
		this.isChatAllowed = options?.isChatAllowed;
		this.logger = logger ?? createLogger({ component: "LarkChatAdapter" });
	}

	extractTaskInstructions(event: LarkWebhookEvent): string {
		return (
			buildPromptText(event.message, event.botOpenId) ||
			"Ask the user for more context"
		);
	}

	/**
	 * Only explicit `@mention`s and direct messages may open a brand-new session.
	 * Passive `thread_reply` events (emitted when `larkThreadFollowing` is on)
	 * may only continue a thread Cyrus is already bound to.
	 */
	isSessionInitiatingEvent(event: LarkWebhookEvent): boolean {
		return event.trigger !== "thread_reply";
	}

	/**
	 * Deterministic single-owner gate for bound group threads when
	 * `larkThreadFollowing` is enabled:
	 * - Explicit `@mention`s and DMs always pass through.
	 * - A non-`@mention` reply from the current active thread owner continues
	 *   directly (so a 1:1 back-and-forth inside a group thread needs no `@`).
	 * - As soon as a different participant speaks in the thread, auto-following
	 *   switches to `paused: true` with zero LLM calls and zero reactions until
	 *   an authorized user explicitly `@mention`s Cyrus again.
	 */
	shouldFollowThreadEvent(event: LarkWebhookEvent): boolean {
		if (event.trigger !== "thread_reply") {
			return true;
		}
		const state = this.threadFollowState.get(this.getThreadKey(event));
		if (!state || state.paused) {
			return false;
		}
		const senderOpenId = event.sender.sender_id?.open_id;
		if (!senderOpenId || senderOpenId !== state.ownerOpenId) {
			state.paused = true;
			return false;
		}
		return true;
	}

	/**
	 * Record or refresh the active thread owner after access checks succeed on
	 * an explicit group `@mention`, resuming auto-following if it was paused.
	 */
	onEventAccepted(event: LarkWebhookEvent): void {
		if (event.trigger === "mention" && event.message.chat_type === "group") {
			const ownerOpenId = event.sender.sender_id?.open_id;
			if (ownerOpenId) {
				this.threadFollowState.set(this.getThreadKey(event), {
					ownerOpenId,
					paused: false,
				});
			}
		}
	}

	/**
	 * Enforce chat blocklist/allowlist and global `userAccessControl` (`{ larkOpenId }`).
	 * Chat denials and passive `thread_reply` denials are always silent.
	 */
	checkAccess(event: LarkWebhookEvent): ChatAccessDecision {
		const chatId = event.message.chat_id;
		if (this.isChatBlocked?.(chatId)) {
			return { allowed: false, reason: "Lark chat is blocked" };
		}
		if (this.isChatAllowed?.(chatId) === false) {
			return { allowed: false, reason: "Lark chat is not in allowlist" };
		}
		if (!this.userAccessControl) {
			return { allowed: true };
		}

		const openId = event.sender.sender_id?.open_id;
		const result = this.userAccessControl.checkLarkAccess(openId);
		if (result.allowed) {
			return { allowed: true };
		}

		const reason = `${result.reason} (Lark user ${openId ?? "unknown"})`;
		if (
			event.trigger === "thread_reply" ||
			!openId ||
			this.userAccessControl.getBlockBehavior() === "silent"
		) {
			return { allowed: false, reason };
		}

		const reply = this.userAccessControl
			.getBlockMessage()
			.replace(/\{\{userName\}\}/g, openId)
			.replace(/\{\{userId\}\}/g, openId);
		return { allowed: false, reason, reply };
	}

	async notifyBlocked(event: LarkWebhookEvent, reply: string): Promise<void> {
		await this.messageService.replyWithText({
			credentials: event.credentials,
			messageId: event.message.message_id,
			text: reply,
			replyInThread: event.message.chat_type === "group",
		});
	}

	/**
	 * Intercept lightweight DM session commands (`/new`, `/reset`) so users can
	 * cleanly rotate context in a long-lived 1:1 DM without spawning a runner.
	 */
	async handleCommand(event: LarkWebhookEvent): Promise<boolean> {
		if (event.message.chat_type !== "p2p") {
			return false;
		}
		const normalized = buildPromptText(event.message, event.botOpenId)
			.trim()
			.toLowerCase();
		if (!DM_RESET_COMMANDS.has(normalized)) {
			return false;
		}

		const chatId = event.message.chat_id;
		const nextGen = (this.dmGenerations.get(chatId) ?? 0) + 1;
		this.dmGenerations.set(chatId, nextGen);

		try {
			await this.messageService.replyWithText({
				credentials: event.credentials,
				messageId: event.message.message_id,
				text: "Started a new session. Previous conversation context has been cleared.",
			});
		} catch (error) {
			this.logger.warn(
				`Failed to acknowledge Lark /new command: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		return true;
	}

	getThreadKey(event: LarkWebhookEvent): string {
		const { message } = event;
		if (message.chat_type === "group") {
			const rootId = message.root_id || message.message_id;
			return `${message.chat_id}:${rootId}`;
		}
		const gen = this.dmGenerations.get(message.chat_id) ?? 0;
		return gen === 0
			? `dm:${message.chat_id}`
			: `dm:${message.chat_id}:g${gen}`;
	}

	getEventId(event: LarkWebhookEvent): string {
		return event.eventId || event.message.message_id;
	}

	/**
	 * Only group threads maintain a catch-up cursor. Every DM sent to the bot
	 * reaches Cyrus directly, so re-reading DM history would duplicate context.
	 */
	getThreadContextTs(event: LarkWebhookEvent): string | undefined {
		if (event.message.chat_type !== "group") {
			return undefined;
		}
		return event.message.create_time.padStart(CURSOR_WIDTH, "0");
	}

	/**
	 * Fetch thread catch-up messages for group threads, or the quoted parent
	 * message when a user replies to an earlier message (in either a group or DM).
	 * Returns `""` when nothing needs adding and `null` on read error so the
	 * caller retries on the next mention instead of advancing its cursor.
	 */
	async fetchThreadContext(
		event: LarkWebhookEvent,
		sinceTs?: string,
	): Promise<string | null> {
		const { message } = event;

		// In DMs, only fetch context when the user explicitly quoted/replied to an earlier message.
		if (message.chat_type !== "group") {
			if (message.parent_id) {
				return this.fetchQuotedParentContext(event, message.parent_id);
			}
			return "";
		}

		// Formal thread/topic container exists (most common once replies happen in-thread)
		if (message.thread_id) {
			return this.fetchFormalThreadContext(event, message.thread_id, sinceTs);
		}

		// Fallback for a first-turn quoted reply before a formal thread exists
		const referencedId = message.parent_id || message.root_id;
		if (sinceTs === undefined && referencedId) {
			return this.fetchQuotedParentContext(event, referencedId);
		}

		return "";
	}

	private async fetchFormalThreadContext(
		event: LarkWebhookEvent,
		threadId: string,
		sinceTs?: string,
	): Promise<string | null> {
		const sinceMs = sinceTs ? Number(sinceTs) : undefined;

		try {
			const messages = await this.messageService.fetchThreadMessages({
				credentials: event.credentials,
				threadId,
				limit: THREAD_CONTEXT_MESSAGE_LIMIT,
			});

			const oldestMs =
				messages[0]?.create_time !== undefined
					? Number(messages[0].create_time)
					: undefined;
			const omittedEarlier =
				messages.length >= THREAD_CONTEXT_MESSAGE_LIMIT &&
				oldestMs !== undefined &&
				Number.isFinite(oldestMs) &&
				(sinceMs === undefined || oldestMs > sinceMs);

			const relevant = messages.filter((msg) => {
				// Already carried by the current task instructions
				if (msg.message_id === event.message.message_id) {
					return false;
				}
				if (sinceMs === undefined) {
					return true;
				}
				const msgMs = Number(msg.create_time);
				if (!Number.isFinite(msgMs) || msgMs <= sinceMs) {
					return false;
				}
				// Already in a resumed session's memory (only filter Cyrus itself —
				// keep messages from other bots such as triage or alert bots).
				return !this.isSelfHistoryMessage(
					msg,
					event.botOpenId,
					event.credentials.appId,
				);
			});

			if (relevant.length === 0) {
				return "";
			}

			const preamble =
				sinceMs === undefined
					? ""
					: "The following messages were posted in this thread since you last had context. Read them for background before responding.\n\n";
			const truncationNote = omittedEarlier
				? "Older messages in this thread are not shown.\n\n"
				: "";

			return `${preamble}${truncationNote}${this.formatThreadContext(
				relevant,
				event.botOpenId,
				event.credentials.appId,
			)}`;
		} catch (error) {
			this.logger.warn(
				`Failed to fetch Lark thread context: ${error instanceof Error ? error.message : String(error)}`,
			);
			return null;
		}
	}

	private async fetchQuotedParentContext(
		event: LarkWebhookEvent,
		parentMessageId: string,
	): Promise<string | null> {
		try {
			const parent = await this.messageService.fetchMessage(
				event.credentials,
				parentMessageId,
			);
			if (!parent || parent.message_id === event.message.message_id) {
				return "";
			}
			return this.formatThreadContext(
				[parent],
				event.botOpenId,
				event.credentials.appId,
			);
		} catch (error) {
			this.logger.warn(
				`Failed to fetch Lark quoted parent message ${parentMessageId}: ${error instanceof Error ? error.message : String(error)}`,
			);
			return null;
		}
	}

	buildSystemPrompt(event: LarkWebhookEvent): string {
		const repositoryPaths = Array.from(
			new Set(this.repositoryProvider.getRepositoryPaths().filter(Boolean)),
		).sort();
		const repositoryAccessSection =
			repositoryPaths.length > 0
				? `
## Repository Access
- You have read-only access to the following configured repositories:
${repositoryPaths.map((path) => `- ${path}`).join("\n")}

- If you need to inspect source code in one of these repositories, use:
  - Bash(git -C * pull)

- You are explicitly allowed to run git pull with:
  - Bash(git -C * pull)
			`
				: `
## Repository Access
- No repository paths are configured for this chat session.`;

		const { message, sender } = event;
		const senderId =
			sender.sender_id?.open_id ??
			sender.sender_id?.user_id ??
			sender.sender_id?.union_id ??
			"unknown";
		const isGroup = message.chat_type === "group";
		const location = isGroup
			? `- **Group Chat**: ${message.chat_id}${message.thread_id ? `\n- **Thread**: ${message.thread_id}` : ""}`
			: "- **Direct message**";

		const whenToRespondSection = `## When to Respond
- Every message you receive is directed at you — an @mention in a group chat, an active 1:1 follow-up in a bound thread, or a direct message. Always respond directly and concisely.
- You may be given a catch-up block of messages posted since you last replied (for example, while you were paused during a multi-person discussion). Read them as background for your answer, not as a list of requests to answer one by one.
- Be genuinely helpful and concise.`;

		// Anchor message for live Linear progress mirroring back into this thread/DM.
		const originMessageId = isGroup
			? message.root_id || message.message_id
			: message.message_id;
		const originMarker = `<!-- cyrus:lark-origin message_id=${originMessageId} chat_id=${message.chat_id} chat_type=${message.chat_type} -->`;

		return `You are participating in a Lark / Feishu conversation.

## Context
- **Requested by**: ${senderId}
${location}

${whenToRespondSection}

## Instructions
- You are running in a transient workspace, not associated with any code repository
- Be concise in your responses as they will be posted back to Lark / Feishu
- If the user's request involves code changes, help them plan the work and suggest creating an issue in their project tracker (Linear, Jira, or GitHub Issues)
- You can answer questions, provide analysis, help with planning, and assist with research
- If files need to be created or examined, they will be in your working directory
${repositoryAccessSection}
${this.repositoryRoutingContext ? `\n\n${this.repositoryRoutingContext}` : ""}

## Self-Knowledge
- If the user asks about your capabilities, features, how you work, what you can do, setup instructions, or anything related to Cyrus documentation, use the \`mcp__cyrus-docs__search_documentation\` tool to look up the answer from the official Cyrus docs.
- Always prefer searching the docs over guessing or relying on your training data for Cyrus-specific questions.

## Orchestration Notes
- If the user asks you to make repo code changes immediately, use these steps:
  - First run \`mcp__linear__get_user\` with \`query: "me"\` to get your Linear identity.
  - **Check if a Linear Issue already exists in the thread** (for example, created earlier by a teammate or another triage/alert bot):
    - **If an existing Issue already covers the work, do NOT create a duplicate.** Fetch it with \`mcp__linear__get_issue\`, then update it via \`mcp__linear__save_issue\` — preserving its existing description while adding any missing routing selectors (\`[repo=...]\` / \`[agent=...]\`) and appending the hidden origin marker \`${originMarker}\` at the very end.
    - **If no existing Issue exists**, create a new one via \`mcp__linear__save_issue\` with enough context and acceptance criteria to execute it, default the status/state to "Backlog" (**IMPORTANT: Never set the status to "Triage"**), and include \`${originMarker}\` at the very end of the description.
  - The hidden origin marker \`${originMarker}\` lets Cyrus automatically mirror live execution progress, status updates, and the final summary back into this Lark / Feishu conversation.
  - To route the issue to a specific repository, add \`[repo=repo-name]\` to the issue description. To target a specific branch, use \`[repo=repo-name#branch-name]\`. For multiple repos: \`repos=repo1,repo2\`.
  - To choose a specific execution harness, add \`[agent=claude]\`, \`[agent=gemini]\`, \`[agent=codex]\`, \`[agent=cursor]\`, or \`[agent=opencode]\` to the issue description.
  - To choose both execution harness and model from Linear labels, apply a \`<provider>/<model>\` label such as \`openai/gpt-5.5\`. For OpenCode, use \`opencode/<provider>/<model>\`, such as \`opencode/openai/gpt-5.5\`.
  - Assign that Issue to that same user (your own Linear user).
  - That assignment is what immediately kicks off work in your own agent session.
  - Track execution progress by searching \`mcp__cyrus-tools__linear_get_agent_sessions\` for the active session, then opening it with \`mcp__cyrus-tools__linear_get_agent_session\`.
  - To send mid-flight feedback or corrections to a running child session, use \`mcp__cyrus-tools__linear_agent_give_feedback\` with the session ID returned by \`linear_get_agent_sessions\`. This is the ONLY way to directly prompt a running child agent. \`mcp__linear__save_comment\` does NOT trigger or notify the agent in any way — it just writes a comment on the issue, which the running session will not see. Always prefer \`linear_agent_give_feedback\` when the child agent is actively working.

## Lark / Feishu Message Formatting
Your response is rendered inside a Lark / Feishu Card JSON 2.0 Markdown block. Standard Markdown works well:
- \`**bold**\`, \`*italic*\`, \`~~strikethrough~~\`, \`[text](url)\` links, bullet/numbered lists, inline \`code\`, and fenced code blocks with a language tag (e.g. \`\`\`ts)
- Keep sections scannable with concise headings or \`**bold**\` lines and avoid overly wide tables.`;
	}

	/**
	 * Open a CardKit v1 streaming card as soon as an accepted turn begins so the
	 * user immediately sees live status and incremental output inside the thread.
	 */
	async onTurnStart(event: LarkWebhookEvent): Promise<void> {
		if (!this.streamingCardEnabled || this.cardKitUnavailable) {
			return;
		}

		const messageId = event.message.message_id;
		if (this.streamingTurns.has(messageId)) {
			return;
		}

		const state: StreamingTurnState = {
			cardId: null,
			sequence: 0,
			chain: Promise.resolve(),
			lastSentAt: 0,
			lastSentContent: INITIAL_THINKING_TEXT,
			pendingContent: null,
			flushTimer: null,
			latestAssistantText: "",
			toolSteps: [],
			activeTool: null,
			closed: false,
		};
		this.streamingTurns.set(messageId, state);

		const replyInThread = event.message.chat_type === "group";
		state.chain = (async () => {
			try {
				const cardId = await this.messageService.createStreamingCard(
					event.credentials,
					INITIAL_THINKING_TEXT,
					INITIAL_THINKING_TEXT,
				);
				await this.messageService.replyWithCardEntity({
					credentials: event.credentials,
					messageId,
					cardId,
					replyInThread,
				});
				state.cardId = cardId;
				state.lastSentAt = Date.now();
			} catch (error) {
				if (
					error instanceof LarkApiError &&
					error.code === LARK_PERMISSION_DENIED_CODE
				) {
					this.cardKitUnavailable = true;
					this.logger.warn(
						"Lark CardKit streaming disabled for this session because the app lacks `cardkit:card:write` permission; falling back to static Markdown cards. Grant `cardkit:card:write` (or set LARK_STREAMING_CARD=false) to silence this notice.",
					);
				} else {
					this.logger.warn(
						`Failed to open Lark streaming card; will fall back to static reply: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				this.cleanupStreamingTurn(messageId, state);
			}
		})();

		await state.chain;
	}

	/**
	 * Stream intermediate tool progress and assistant prose into the live
	 * CardKit card as the runner emits SDK messages.
	 */
	async onAgentMessage(
		event: LarkWebhookEvent,
		message: SDKMessage,
	): Promise<void> {
		const messageId = event.message.message_id;
		const state = this.streamingTurns.get(messageId);
		if (!state || state.closed) {
			return;
		}

		if (message.type !== "assistant" || !("message" in message)) {
			return;
		}

		const contentBlocks = (
			message as {
				message?: {
					content?: Array<{ type: string; text?: string; name?: string }>;
				};
			}
		).message?.content;

		if (!Array.isArray(contentBlocks) || contentBlocks.length === 0) {
			return;
		}

		let changed = false;
		let sawToolUse = false;
		const textParts: string[] = [];

		for (const block of contentBlocks) {
			if (block.type === "text" && block.text?.trim()) {
				textParts.push(block.text.trim());
			} else if (block.type === "tool_use" && block.name) {
				sawToolUse = true;
				const step = `Running \`${this.formatToolLabel(block.name)}\``;
				if (state.activeTool !== step) {
					state.activeTool = step;
					changed = true;
				}
				if (state.toolSteps[state.toolSteps.length - 1] !== step) {
					state.toolSteps.push(step);
					if (state.toolSteps.length > MAX_DISPLAYED_TOOL_STEPS) {
						state.toolSteps.shift();
					}
					changed = true;
				}
			}
		}

		if (textParts.length > 0) {
			const combined = textParts.join("\n\n");
			if (combined !== state.latestAssistantText) {
				state.latestAssistantText = combined;
				changed = true;
			}
			if (!sawToolUse && state.activeTool !== null) {
				state.activeTool = null;
				changed = true;
			}
		}

		if (!changed) {
			return;
		}

		const nextMarkdown = this.renderLiveStreamingPreview(state);
		if (nextMarkdown === state.lastSentContent) {
			return;
		}

		this.scheduleStreamingUpdate(event, state, nextMarkdown);
	}

	/**
	 * Close any open streaming card cleanly when the runner aborts before
	 * emitting a final `result`.
	 */
	async onTurnError(event: LarkWebhookEvent, _error: Error): Promise<void> {
		const messageId = event.message.message_id;
		const state = this.streamingTurns.get(messageId);
		if (!state) {
			return;
		}

		state.closed = true;
		this.clearFlushTimer(state);
		await state.chain;
		this.streamingTurns.delete(messageId);

		if (!state.cardId) {
			return;
		}

		const failureText =
			"Something went wrong while processing this request. Please try again.";
		try {
			state.sequence += 1;
			const finalSeq = await this.messageService.updateStreamingCardContent({
				credentials: event.credentials,
				cardId: state.cardId,
				content: failureText,
				sequence: state.sequence,
			});
			if (typeof finalSeq === "number") {
				state.sequence = finalSeq;
			}
			state.sequence += 1;
			await this.messageService.closeStreamingCard({
				credentials: event.credentials,
				cardId: state.cardId,
				sequence: state.sequence,
				summary: failureText,
			});
		} catch (closeErr) {
			this.logger.warn(
				`Failed to close Lark streaming card after error: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`,
			);
		}
	}

	async postReply(
		event: LarkWebhookEvent,
		runner: IAgentRunner,
	): Promise<void> {
		const summary = this.extractFinalAssistantText(runner);
		const messageId = event.message.message_id;
		const replyInThread = event.message.chat_type === "group";

		const state = this.streamingTurns.get(messageId);
		if (state) {
			state.closed = true;
			this.clearFlushTimer(state);
			await state.chain;
			this.streamingTurns.delete(messageId);

			if (state.cardId) {
				try {
					if (state.lastSentContent !== summary) {
						state.sequence += 1;
						const finalSeq =
							await this.messageService.updateStreamingCardContent({
								credentials: event.credentials,
								cardId: state.cardId,
								content: summary,
								sequence: state.sequence,
							});
						if (typeof finalSeq === "number") {
							state.sequence = finalSeq;
						}
						state.lastSentContent = summary;
					}
					state.sequence += 1;
					await this.messageService.closeStreamingCard({
						credentials: event.credentials,
						cardId: state.cardId,
						sequence: state.sequence,
						summary: buildCardSummary(summary),
					});
					this.logger.info(
						`Finalized Lark streaming card reply (thread ${this.getThreadKey(event)})`,
					);
					return;
				} catch (error) {
					this.logger.warn(
						`Failed to finalize Lark streaming card; falling back to static reply: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
		}

		try {
			await this.messageService.replyWithMarkdown({
				credentials: event.credentials,
				messageId,
				markdown: summary,
				replyInThread,
			});
			this.logger.info(
				`Posted Lark reply (thread ${this.getThreadKey(event)})`,
			);
		} catch (cardError) {
			this.logger.warn(
				`Failed to post Lark Markdown card, falling back to plain text: ${cardError instanceof Error ? cardError.message : String(cardError)}`,
			);
			try {
				await this.messageService.replyWithText({
					credentials: event.credentials,
					messageId,
					text: summary,
					replyInThread,
				});
			} catch (textError) {
				this.logger.error(
					"Failed to post Lark reply",
					textError instanceof Error ? textError : new Error(String(textError)),
				);
			}
		}
	}

	async acknowledgeReceipt(event: LarkWebhookEvent): Promise<void> {
		const messageId = event.message.message_id;
		const reactionId = await this.messageService.addReaction(
			event.credentials,
			messageId,
			RECEIPT_REACTION,
		);
		if (reactionId) {
			if (this.receiptReactionIds.size >= MAX_TRACKED_REACTIONS) {
				const oldestKey = this.receiptReactionIds.keys().next().value;
				if (oldestKey !== undefined) {
					this.receiptReactionIds.delete(oldestKey);
				}
			}
			this.receiptReactionIds.set(messageId, reactionId);
		}
	}

	/**
	 * Swap the receipt reaction (👀 `GLANCE`) for a processed one (✅ `DONE`)
	 * once the agent has finished its turn for this message.
	 */
	async acknowledgeProcessed(event: LarkWebhookEvent): Promise<void> {
		const messageId = event.message.message_id;
		const reactionId = this.receiptReactionIds.get(messageId);
		this.receiptReactionIds.delete(messageId);

		// Remove before adding so the two reactions are not visible together.
		if (reactionId) {
			await this.messageService.removeReaction(
				event.credentials,
				messageId,
				reactionId,
			);
		}
		await this.messageService.addReaction(
			event.credentials,
			messageId,
			PROCESSED_REACTION,
		);
	}

	async notifyBusy(event: LarkWebhookEvent): Promise<void> {
		await this.messageService.replyWithText({
			credentials: event.credentials,
			messageId: event.message.message_id,
			text: "I'm still working on the previous request in this thread. I'll pick up your new message once I'm done.",
			replyInThread: event.message.chat_type === "group",
		});
	}

	private scheduleStreamingUpdate(
		event: LarkWebhookEvent,
		state: StreamingTurnState,
		markdown: string,
	): void {
		const elapsed = Date.now() - state.lastSentAt;
		if (elapsed >= this.streamUpdateIntervalMs && !state.flushTimer) {
			this.enqueueStreamingContentWrite(event, state, markdown);
			return;
		}

		state.pendingContent = markdown;
		if (!state.flushTimer) {
			const delay = Math.max(0, this.streamUpdateIntervalMs - elapsed);
			state.flushTimer = setTimeout(() => {
				state.flushTimer = null;
				if (state.closed || !state.pendingContent) {
					return;
				}
				const content = state.pendingContent;
				state.pendingContent = null;
				this.enqueueStreamingContentWrite(event, state, content);
			}, delay);
		}
	}

	private enqueueStreamingContentWrite(
		event: LarkWebhookEvent,
		state: StreamingTurnState,
		markdown: string,
	): void {
		state.chain = state.chain.then(async () => {
			if (state.closed || !state.cardId || markdown === state.lastSentContent) {
				return;
			}
			try {
				state.sequence += 1;
				const finalSeq = await this.messageService.updateStreamingCardContent({
					credentials: event.credentials,
					cardId: state.cardId,
					content: markdown,
					sequence: state.sequence,
				});
				if (typeof finalSeq === "number") {
					state.sequence = finalSeq;
				}
				state.lastSentContent = markdown;
				state.lastSentAt = Date.now();
			} catch (error) {
				this.logger.warn(
					`Failed to update Lark streaming card: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		});
	}

	private renderLiveStreamingPreview(state: StreamingTurnState): string {
		if (state.latestAssistantText) {
			if (!state.activeTool) {
				return state.latestAssistantText;
			}
			return `${state.latestAssistantText}\n\n*${state.activeTool}...*`;
		}

		if (state.toolSteps.length > 0) {
			const bullets = state.toolSteps.map((step) => `- ${step}`).join("\n");
			return `Working...\n\n${bullets}`;
		}

		return INITIAL_THINKING_TEXT;
	}

	private formatToolLabel(name: string): string {
		// Shorten verbose MCP names like mcp__linear__save_issue -> linear/save_issue
		if (name.startsWith("mcp__")) {
			const parts = name.slice(5).split("__");
			if (parts.length >= 2) {
				return `${parts[0]}/${parts.slice(1).join("__")}`;
			}
		}
		return name;
	}

	private extractFinalAssistantText(runner: IAgentRunner): string {
		const messages = runner.getMessages();
		const lastAssistantMessage = [...messages]
			.reverse()
			.find((m) => m.type === "assistant");

		if (
			lastAssistantMessage &&
			lastAssistantMessage.type === "assistant" &&
			"message" in lastAssistantMessage
		) {
			const msg = lastAssistantMessage as {
				message: {
					content: Array<{ type: string; text?: string }>;
				};
			};
			const textBlocks =
				msg.message.content
					?.filter((block) => block.type === "text" && block.text)
					.map((block) => block.text!) ?? [];
			if (textBlocks.length > 0) {
				return textBlocks.join("\n\n");
			}
		}

		return "Task completed.";
	}

	private clearFlushTimer(state: StreamingTurnState): void {
		if (state.flushTimer) {
			clearTimeout(state.flushTimer);
			state.flushTimer = null;
		}
	}

	private cleanupStreamingTurn(
		messageId: string,
		state: StreamingTurnState,
	): void {
		state.closed = true;
		this.clearFlushTimer(state);
		this.streamingTurns.delete(messageId);
	}

	/**
	 * Determine whether a history message from `GET /open-apis/im/v1/messages`
	 * was authored by THIS Cyrus bot (not by another app/triage bot in the chat).
	 *
	 * Feishu's history endpoint populates `sender.id` with `app_id` (`cli_...`)
	 * for bot messages (`id_type: "app_id"`), so comparing against `appId` (and
	 * `botOpenId` as a fallback) keeps other bots' triage/alert cards visible.
	 */
	private isSelfHistoryMessage(
		msg: LarkHistoryMessage,
		botOpenId?: string,
		appId?: string,
	): boolean {
		const senderId = msg.sender?.id;
		if (!senderId) {
			return false;
		}
		if (appId && senderId === appId) {
			return true;
		}
		return Boolean(botOpenId && senderId === botOpenId);
	}

	private formatThreadContext(
		messages: LarkHistoryMessage[],
		botOpenId?: string,
		appId?: string,
	): string {
		const formattedMessages = messages
			.map((msg) => {
				const author = this.isSelfHistoryMessage(msg, botOpenId, appId)
					? "assistant (you)"
					: msg.sender?.sender_type === "app"
						? `bot (${msg.sender.id ?? "unknown"})`
						: (msg.sender?.id ?? "unknown");
				const content = formatHistoryMessageContent(msg, botOpenId);
				return `  <message>
    <author>${author}</author>
    <id>${msg.message_id}</id>
    <timestamp>${msg.create_time}</timestamp>
    <content>
${content}
    </content>
  </message>`;
			})
			.join("\n");

		return `<lark_thread_context>\n${formattedMessages}\n</lark_thread_context>`;
	}
}
