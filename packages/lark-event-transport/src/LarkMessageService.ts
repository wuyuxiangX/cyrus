/**
 * REST and CardKit API client for Lark / Feishu.
 *
 * Uses native `fetch` (mirroring `ZulipMessageService` and `SlackMessageService`)
 * with automatic `tenant_access_token` caching, expiry refresh, and single retry
 * on expired-token responses. Supports both mainland China (`open.feishu.cn`)
 * and global (`open.larksuite.com`) endpoints as well as custom deployments.
 *
 * Also exposes Feishu CardKit v1 streaming card operations (`streaming_mode: true`)
 * so the chat adapter can render live, typewriter-streaming responses and
 * cleanly fall back to static Markdown cards if `cardkit:card:write` is not granted.
 */

import type {
	LarkBotInfo,
	LarkCredentials,
	LarkHistoryMessage,
} from "./types.js";

/** Refresh tenant_access_token 5 minutes before actual expiry. */
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

/** Feishu error codes indicating an expired or invalid tenant access token. */
const TOKEN_EXPIRED_CODES = new Set([99991663, 99991664]);

/** Feishu error code indicating a missing Open Platform API scope. */
export const LARK_PERMISSION_DENIED_CODE = 99991672;

/**
 * Feishu CardKit error codes returned when `streaming_mode` auto-expired
 * (typically after 10 minutes) or was closed before a content update landed.
 */
export const LARK_STREAMING_TIMEOUT_CODES = new Set([200850, 300309]);

/** Maximum safe UTF-8 character budget for a single Feishu Markdown card body. */
const MAX_CARD_MARKDOWN_CHARS = 28_000;

/** Default markdown element ID inside CardKit streaming cards. */
export const STREAMING_CARD_ELEMENT_ID = "content";

interface CachedToken {
	token: string;
	expiresAt: number;
}

interface LarkApiResponse<T = Record<string, unknown>> {
	code?: number;
	msg?: string;
	data?: T;
	bot?: {
		open_id?: string;
		app_name?: string;
	};
	tenant_access_token?: string;
	expire?: number;
}

/**
 * Structured error thrown when a Lark / Feishu Open Platform API call fails.
 */
export class LarkApiError extends Error {
	readonly status?: number;
	readonly code?: number;

	constructor(message: string, options?: { status?: number; code?: number }) {
		super(message);
		this.name = "LarkApiError";
		this.status = options?.status;
		this.code = options?.code;
	}
}

export interface LarkReplyMessageParams {
	credentials: LarkCredentials;
	/** Message ID to reply to (`om_...`) */
	messageId: string;
	/** Feishu message type, e.g. `"interactive"` or `"text"` */
	msgType: "interactive" | "text";
	/** JSON-serialized content string */
	content: string;
	/** When true, posts the reply inside a thread/topic under `messageId` */
	replyInThread?: boolean;
}

export interface LarkFetchThreadParams {
	credentials: LarkCredentials;
	/** Thread container ID (`omt_...`) */
	threadId: string;
	/** Maximum number of newest messages to fetch (1..50) */
	limit: number;
}

export interface LarkUpdateStreamingCardParams {
	credentials: LarkCredentials;
	cardId: string;
	/** Full accumulated Markdown content; CardKit computes the incremental diff. */
	content: string;
	/** Strictly increasing positive integer sequence number for this card. */
	sequence: number;
	elementId?: string;
}

export interface LarkCloseStreamingCardParams {
	credentials: LarkCredentials;
	cardId: string;
	/** Strictly increasing positive integer sequence number for this card. */
	sequence: number;
	/** Optional preview line shown in the chat list once streaming ends. */
	summary?: string;
}

export interface LarkUpdateCardEntityParams {
	credentials: LarkCredentials;
	cardId: string;
	/** Serialized Card JSON 2.0 document (must include `schema: "2.0"` and `update_multi: true`). */
	cardJson: string;
	/** Strictly increasing positive integer sequence number for this card. */
	sequence: number;
}

/**
 * Truncate Markdown content gracefully so it never exceeds Feishu's card size cap.
 */
export function truncateCardMarkdown(content: string): string {
	if (content.length <= MAX_CARD_MARKDOWN_CHARS) {
		return content;
	}
	const suffix = "\n\n...(truncated)";
	return `${content.slice(0, MAX_CARD_MARKDOWN_CHARS - suffix.length)}${suffix}`;
}

/**
 * Build a concise single-line preview for Feishu's conversation list summary.
 */
export function buildCardSummary(content: string, maxLength = 100): string {
	const singleLine = content.replace(/\s+/g, " ").trim();
	if (!singleLine) {
		return "Task completed.";
	}
	if (singleLine.length <= maxLength) {
		return singleLine;
	}
	return `${singleLine.slice(0, maxLength - 1)}…`;
}

/**
 * Build a static Card JSON 2.0 payload rendering Markdown natively in Feishu/Lark.
 */
export function buildMarkdownCardPayload(
	markdown: string,
	summary?: string,
): string {
	const safeMarkdown = truncateCardMarkdown(markdown);
	return JSON.stringify({
		schema: "2.0",
		config: {
			wide_screen_mode: true,
			width_mode: "fill",
			summary: {
				content: summary ?? buildCardSummary(safeMarkdown),
			},
		},
		body: {
			elements: [
				{
					tag: "markdown",
					content: safeMarkdown,
				},
			],
		},
	});
}

/**
 * Build a Card JSON 2.0 payload configured for CardKit live streaming updates.
 */
export function buildStreamingCardJson(
	initialContent: string,
	summary?: string,
): string {
	const safeContent = truncateCardMarkdown(initialContent);
	return JSON.stringify({
		schema: "2.0",
		config: {
			streaming_mode: true,
			update_multi: true,
			width_mode: "fill",
			summary: {
				content: summary ?? buildCardSummary(safeContent),
			},
			streaming_config: {
				print_frequency_ms: { default: 50 },
				print_step: { default: 2 },
				print_strategy: "fast",
			},
		},
		body: {
			elements: [
				{
					tag: "markdown",
					element_id: STREAMING_CARD_ELEMENT_ID,
					content: safeContent,
				},
			],
		},
	});
}

export class LarkMessageService {
	private tokenCache = new Map<string, CachedToken>();
	private inFlightTokens = new Map<string, Promise<string>>();

	/**
	 * Resolve and cache the bot's own `open_id` and `app_name`.
	 *
	 * @see https://open.feishu.cn/document/client-docs/bot-v3/obtain-bot-info
	 */
	async getBotInfo(credentials: LarkCredentials): Promise<LarkBotInfo> {
		const body = await this.request(
			credentials,
			"GET",
			"/open-apis/bot/v3/info",
		);
		const bot =
			body.bot ??
			(
				body.data as
					| { bot?: { open_id?: string; app_name?: string } }
					| undefined
			)?.bot;
		if (!bot?.open_id) {
			throw new LarkApiError(
				"[LarkMessageService] GET /open-apis/bot/v3/info returned no bot.open_id",
			);
		}
		return {
			openId: bot.open_id,
			appName: bot.app_name,
		};
	}

	/**
	 * Reply to an existing message (in-thread for group chats, direct reply for DMs).
	 *
	 * @see https://open.feishu.cn/document/server-docs/im-v1/message/reply
	 */
	async replyMessage(params: LarkReplyMessageParams): Promise<string> {
		const { credentials, messageId, msgType, content, replyInThread } = params;
		const payload: Record<string, unknown> = {
			msg_type: msgType,
			content,
		};
		if (replyInThread) {
			payload.reply_in_thread = true;
		}

		const body = await this.request<{ message_id?: string }>(
			credentials,
			"POST",
			`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
			payload,
		);
		return body.data?.message_id ?? "";
	}

	/**
	 * Convenience helper: reply with a static Card JSON 2.0 Markdown card.
	 */
	async replyWithMarkdown(params: {
		credentials: LarkCredentials;
		messageId: string;
		markdown: string;
		replyInThread?: boolean;
	}): Promise<string> {
		return this.replyMessage({
			credentials: params.credentials,
			messageId: params.messageId,
			msgType: "interactive",
			content: buildMarkdownCardPayload(params.markdown),
			replyInThread: params.replyInThread,
		});
	}

	/**
	 * Convenience helper: reply with a plain text message.
	 */
	async replyWithText(params: {
		credentials: LarkCredentials;
		messageId: string;
		text: string;
		replyInThread?: boolean;
	}): Promise<string> {
		return this.replyMessage({
			credentials: params.credentials,
			messageId: params.messageId,
			msgType: "text",
			content: JSON.stringify({ text: params.text }),
			replyInThread: params.replyInThread,
		});
	}

	/**
	 * Create a generic CardKit v1 card entity from an arbitrary Card JSON 2.0
	 * payload (used for rich status cards updated via `updateCardEntity`).
	 *
	 * @see https://open.feishu.cn/document/cardkit-v1/card/create
	 */
	async createCardEntity(
		credentials: LarkCredentials,
		cardJson: string,
	): Promise<string> {
		const body = await this.request<{ card_id?: string }>(
			credentials,
			"POST",
			"/open-apis/cardkit/v1/cards",
			{
				type: "card_json",
				data: cardJson,
			},
		);
		const cardId = body.data?.card_id;
		if (!cardId) {
			throw new LarkApiError(
				"[LarkMessageService] POST /open-apis/cardkit/v1/cards returned no card_id",
			);
		}
		return cardId;
	}

	/**
	 * Full-replace an existing CardKit v1 card entity (`PUT /open-apis/cardkit/v1/cards/:card_id`).
	 *
	 * Unlike `streaming_mode: true` element updates (which time out after 10 minutes),
	 * full card updates stay valid for 14 days and can dynamically switch header
	 * colors, status badges, progress lists, and action buttons — ideal for
	 * long-running Linear engineering sessions.
	 *
	 * @see https://open.feishu.cn/document/cardkit-v1/card/update
	 */
	async updateCardEntity(params: LarkUpdateCardEntityParams): Promise<void> {
		await this.request(
			params.credentials,
			"PUT",
			`/open-apis/cardkit/v1/cards/${encodeURIComponent(params.cardId)}`,
			{
				card: {
					type: "card_json",
					data: params.cardJson,
				},
				sequence: params.sequence,
			},
		);
	}

	/**
	 * Create a CardKit v1 streaming card entity (`streaming_mode: true`).
	 * Requires the `cardkit:card:write` scope on the Lark / Feishu app.
	 *
	 * @see https://open.feishu.cn/document/cardkit-v1/card/create
	 */
	async createStreamingCard(
		credentials: LarkCredentials,
		initialContent: string,
		summary?: string,
	): Promise<string> {
		return this.createCardEntity(
			credentials,
			buildStreamingCardJson(initialContent, summary),
		);
	}

	/**
	 * Reply to a message with a CardKit card entity created via `createStreamingCard`.
	 */
	async replyWithCardEntity(params: {
		credentials: LarkCredentials;
		messageId: string;
		cardId: string;
		replyInThread?: boolean;
	}): Promise<string> {
		return this.replyMessage({
			credentials: params.credentials,
			messageId: params.messageId,
			msgType: "interactive",
			content: JSON.stringify({
				type: "card",
				data: { card_id: params.cardId },
			}),
			replyInThread: params.replyInThread,
		});
	}

	/**
	 * Stream updated full Markdown text to an active CardKit streaming card.
	 * Feishu computes the diff against the previous text and animates it.
	 *
	 * If Feishu auto-closed `streaming_mode` after 10 minutes (`200850`/`300309`),
	 * re-enables streaming mode and retries once (consuming an extra sequence slot
	 * — callers should use the returned next sequence number if tracking tightly,
	 * or note that retrying advances the server sequence by +1).
	 *
	 * @see https://open.feishu.cn/document/cardkit-v1/card-element/content
	 */
	async updateStreamingCardContent(
		params: LarkUpdateStreamingCardParams,
	): Promise<number> {
		const elementId = params.elementId ?? STREAMING_CARD_ELEMENT_ID;
		const path = `/open-apis/cardkit/v1/cards/${encodeURIComponent(params.cardId)}/elements/${encodeURIComponent(elementId)}/content`;
		const safeContent = truncateCardMarkdown(params.content);

		try {
			await this.request(params.credentials, "PUT", path, {
				content: safeContent,
				sequence: params.sequence,
			});
			return params.sequence;
		} catch (error) {
			if (
				error instanceof LarkApiError &&
				error.code !== undefined &&
				LARK_STREAMING_TIMEOUT_CODES.has(error.code)
			) {
				const rearmSeq = params.sequence + 1;
				await this.request(
					params.credentials,
					"PATCH",
					`/open-apis/cardkit/v1/cards/${encodeURIComponent(params.cardId)}/settings`,
					{
						settings: JSON.stringify({
							config: { streaming_mode: true },
						}),
						sequence: rearmSeq,
					},
				);
				const retrySeq = rearmSeq + 1;
				await this.request(params.credentials, "PUT", path, {
					content: safeContent,
					sequence: retrySeq,
				});
				return retrySeq;
			}
			throw error;
		}
	}

	/**
	 * Exit streaming mode on a CardKit card once the turn finishes (or fails).
	 *
	 * @see https://open.feishu.cn/document/cardkit-v1/card/settings
	 */
	async closeStreamingCard(
		params: LarkCloseStreamingCardParams,
	): Promise<void> {
		const config: Record<string, unknown> = {
			streaming_mode: false,
		};
		if (params.summary) {
			config.summary = { content: params.summary };
		}
		await this.request(
			params.credentials,
			"PATCH",
			`/open-apis/cardkit/v1/cards/${encodeURIComponent(params.cardId)}/settings`,
			{
				settings: JSON.stringify({ config }),
				sequence: params.sequence,
			},
		);
	}

	/**
	 * Fetch the newest `limit` messages inside a thread/topic (`container_id_type=thread`),
	 * returned oldest-first.
	 *
	 * Uses `sort_type=ByCreateTimeDesc` so a single request always captures the
	 * newest window regardless of total thread length, then reverses the array.
	 *
	 * @see https://open.feishu.cn/document/server-docs/im-v1/message/list
	 */
	async fetchThreadMessages(
		params: LarkFetchThreadParams,
	): Promise<LarkHistoryMessage[]> {
		const pageSize = Math.max(1, Math.min(50, params.limit));
		const query = new URLSearchParams({
			container_id_type: "thread",
			container_id: params.threadId,
			sort_type: "ByCreateTimeDesc",
			page_size: String(pageSize),
		});

		const body = await this.request<{ items?: LarkHistoryMessage[] }>(
			params.credentials,
			"GET",
			`/open-apis/im/v1/messages?${query.toString()}`,
		);

		const items = body.data?.items ?? [];
		return [...items].reverse();
	}

	/**
	 * Fetch a single message by ID (used when a user replies to a message
	 * outside a formal thread container).
	 *
	 * @see https://open.feishu.cn/document/server-docs/im-v1/message/get
	 */
	async fetchMessage(
		credentials: LarkCredentials,
		messageId: string,
	): Promise<LarkHistoryMessage | null> {
		const body = await this.request<{ items?: LarkHistoryMessage[] }>(
			credentials,
			"GET",
			`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
		);
		return body.data?.items?.[0] ?? null;
	}

	/**
	 * Add an emoji reaction to a message and return its `reaction_id` (needed
	 * later to remove the reaction).
	 *
	 * @see https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create
	 */
	async addReaction(
		credentials: LarkCredentials,
		messageId: string,
		emojiType: string,
	): Promise<string | undefined> {
		const body = await this.request<{ reaction_id?: string }>(
			credentials,
			"POST",
			`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
			{
				reaction_type: {
					emoji_type: emojiType,
				},
			},
		);
		return body.data?.reaction_id;
	}

	/**
	 * Remove a previously added emoji reaction by its `reaction_id`.
	 *
	 * @see https://open.feishu.cn/document/server-docs/im-v1/message-reaction/delete
	 */
	async removeReaction(
		credentials: LarkCredentials,
		messageId: string,
		reactionId: string,
	): Promise<void> {
		await this.request(
			credentials,
			"DELETE",
			`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`,
		);
	}

	/**
	 * Obtain a cached `tenant_access_token` for the given app credentials.
	 */
	async getTenantAccessToken(
		credentials: LarkCredentials,
		forceRefresh = false,
	): Promise<string> {
		const baseUrl = credentials.baseUrl.replace(/\/+$/, "");
		const cacheKey = `${baseUrl}:${credentials.appId}`;
		const now = Date.now();

		if (!forceRefresh) {
			const cached = this.tokenCache.get(cacheKey);
			if (cached && cached.expiresAt > now) {
				return cached.token;
			}
		} else {
			this.tokenCache.delete(cacheKey);
		}

		const existingPromise = this.inFlightTokens.get(cacheKey);
		if (existingPromise) {
			return existingPromise;
		}

		const refreshPromise = this.mintTenantAccessToken(
			credentials,
			baseUrl,
			cacheKey,
		).finally(() => {
			this.inFlightTokens.delete(cacheKey);
		});
		this.inFlightTokens.set(cacheKey, refreshPromise);
		return refreshPromise;
	}

	private async mintTenantAccessToken(
		credentials: LarkCredentials,
		baseUrl: string,
		cacheKey: string,
	): Promise<string> {
		const response = await fetch(
			`${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json; charset=utf-8",
				},
				body: JSON.stringify({
					app_id: credentials.appId,
					app_secret: credentials.appSecret,
				}),
			},
		);

		const body = (await response.json().catch(() => ({}))) as LarkApiResponse;
		if (!response.ok || (body.code !== undefined && body.code !== 0)) {
			throw new LarkApiError(
				`[LarkMessageService] Failed to obtain tenant_access_token: ${response.status} ${response.statusText} (code=${body.code ?? "unknown"}: ${body.msg ?? "unknown error"})`,
				{ status: response.status, code: body.code },
			);
		}

		if (!body.tenant_access_token) {
			throw new LarkApiError(
				"[LarkMessageService] tenant_access_token response missing token",
			);
		}

		const expireSeconds = typeof body.expire === "number" ? body.expire : 7200;
		const ttlMs = Math.max(
			30_000,
			expireSeconds * 1000 - TOKEN_REFRESH_BUFFER_MS,
		);
		this.tokenCache.set(cacheKey, {
			token: body.tenant_access_token,
			expiresAt: Date.now() + ttlMs,
		});

		return body.tenant_access_token;
	}

	/**
	 * Issue an authenticated request against the Lark / Feishu Open Platform API.
	 * Retries once with a freshly minted token if the cached token was rejected.
	 */
	protected async request<T = Record<string, unknown>>(
		credentials: LarkCredentials,
		method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
		path: string,
		body?: unknown,
		retried = false,
	): Promise<LarkApiResponse<T>> {
		const baseUrl = credentials.baseUrl.replace(/\/+$/, "");
		const token = await this.getTenantAccessToken(credentials, retried);

		const response = await fetch(`${baseUrl}${path}`, {
			method,
			headers: {
				Authorization: `Bearer ${token}`,
				...(body !== undefined
					? { "Content-Type": "application/json; charset=utf-8" }
					: {}),
			},
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		});

		const parsed = (await response
			.json()
			.catch(() => ({}))) as LarkApiResponse<T>;

		const isTokenExpired =
			response.status === 401 ||
			(parsed.code !== undefined && TOKEN_EXPIRED_CODES.has(parsed.code));

		if (isTokenExpired && !retried) {
			return this.request<T>(credentials, method, path, body, true);
		}

		if (!response.ok || (parsed.code !== undefined && parsed.code !== 0)) {
			throw new LarkApiError(
				`[LarkMessageService] ${method} ${path} failed: ${response.status} ${response.statusText} (code=${parsed.code ?? "unknown"}: ${parsed.msg ?? "unknown error"})`,
				{ status: response.status, code: parsed.code },
			);
		}

		return parsed;
	}
}
