/**
 * Types for Lark / Feishu event transport
 */

import type { EventDispatcher } from "@larksuiteoapi/node-sdk";
import type { FastifyInstance } from "fastify";
import type { LarkMessageService } from "./LarkMessageService.js";

/** Official Open Platform base URLs for mainland China (Feishu) and global (Lark). */
export const LARK_DOMAIN_URLS = {
	feishu: "https://open.feishu.cn",
	lark: "https://open.larksuite.com",
} as const;

export type LarkRegion = keyof typeof LARK_DOMAIN_URLS;

/**
 * How Cyrus receives events from Lark / Feishu.
 *
 * - `websocket`: Outbound persistent connection via the official SDK's WSClient.
 *   Requires no public URL or inbound firewall port — works behind NAT and firewalls.
 * - `webhook`: HTTP callback endpoint mounted at `POST /lark-webhook` on Fastify,
 *   with URL verification, optional AES-256-CBC decryption, and signature/token checks.
 */
export type LarkConnectionMode = "websocket" | "webhook";

/**
 * Resolve `LARK_DOMAIN` into a normalized base URL without trailing slashes.
 *
 * Accepts:
 * - `"feishu"` → `https://open.feishu.cn`
 * - `"lark"` (or empty/omitted) → `https://open.larksuite.com`
 * - An explicit `http://` or `https://` URL for dedicated/private deployments
 */
export function resolveLarkBaseUrl(domain?: string): string {
	const raw = domain?.trim();
	if (!raw) {
		return LARK_DOMAIN_URLS.lark;
	}
	const lower = raw.toLowerCase();
	if (lower === "feishu") {
		return LARK_DOMAIN_URLS.feishu;
	}
	if (lower === "lark") {
		return LARK_DOMAIN_URLS.lark;
	}
	if (lower.startsWith("https://") || lower.startsWith("http://")) {
		return raw.replace(/\/+$/, "");
	}
	throw new Error(
		`Invalid LARK_DOMAIN "${raw}". Expected "feishu", "lark", or an http(s):// base URL.`,
	);
}

/**
 * Credentials for authenticating with the Lark / Feishu Open Platform API.
 */
export interface LarkCredentials {
	/** App ID from the Lark / Feishu Developer Console (e.g. `cli_...`) */
	appId: string;
	/** App Secret used to mint `tenant_access_token`s */
	appSecret: string;
	/** Resolved API base URL, e.g. `https://open.feishu.cn` or `https://open.larksuite.com` */
	baseUrl: string;
}

/** Minimal WebSocket client contract used by LarkEventTransport (injectable for tests). */
export interface LarkWsClientLike {
	start(params: { eventDispatcher: EventDispatcher }): Promise<void>;
	close(params?: { force?: boolean }): void;
}

export interface LarkWsClientFactoryParams {
	appId: string;
	appSecret: string;
	domain: string;
	onReady: () => void;
	onReconnecting: () => void;
	onReconnected: () => void;
	onError: (err: Error) => void;
}

export type LarkWsClientFactory = (
	params: LarkWsClientFactoryParams,
) => LarkWsClientLike;

/**
 * Configuration for LarkEventTransport.
 */
export interface LarkEventTransportConfig {
	/** Event delivery mode: official WebSocket long connection or HTTP webhook */
	mode: LarkConnectionMode;
	/** App credentials for Open Platform APIs and WebSocket authentication */
	credentials: LarkCredentials;
	/** Fastify server instance to mount `POST /lark-webhook` on (required when mode === "webhook") */
	fastifyServer?: FastifyInstance;
	/** Verification token from Developer Console (used in webhook mode) */
	verificationToken?: string;
	/** Encrypt key from Developer Console for AES-256-CBC decryption & X-Lark-Signature (webhook mode) */
	encryptKey?: string;
	/** Optional pre-configured bot open_id (skips initial `/open-apis/bot/v3/info` lookup) */
	botOpenId?: string;
	/** Optional message service instance (for testing or shared token caching) */
	messageService?: LarkMessageService;
	/** Optional WebSocket client factory (for testing) */
	wsClientFactory?: LarkWsClientFactory;
	/**
	 * Live read of whether Cyrus should listen to non-@mention replies inside
	 * already-bound group threads (mirrors `slackThreadFollowing`). Defaults to
	 * false (explicit @mention required in group chats).
	 */
	isThreadFollowingEnabled?: () => boolean;
}

/**
 * Events emitted by LarkEventTransport.
 */
export interface LarkEventTransportEvents {
	/** Emitted when a verified, bot-addressed Lark/Feishu message event is received */
	event: (event: LarkWebhookEvent) => void;
	/** Emitted when an error occurs */
	error: (error: Error) => void;
}

/**
 * What triggered the bot on Lark / Feishu.
 *
 * - `mention`: Explicit @mention of the bot in a group chat.
 * - `direct_message`: Any user message in a 1:1 (`p2p`) chat.
 * - `thread_reply`: A non-@mention message inside a group thread, emitted only
 *   when `larkThreadFollowing` is enabled (downstream `ChatSessionHandler`
 *   ignores it unless the thread already has an active session).
 */
export type LarkTrigger = "mention" | "direct_message" | "thread_reply";

/** User identifier object inside `im.message.receive_v1`. */
export interface LarkUserId {
	open_id?: string;
	union_id?: string;
	user_id?: string;
}

/** Sender metadata inside `im.message.receive_v1`. */
export interface LarkSender {
	sender_id?: LarkUserId;
	sender_type: string;
	tenant_key?: string;
}

/** Mention entry inside `im.message.receive_v1`. */
export interface LarkMention {
	/** Placeholder in `message.content`, e.g. `@_user_1` */
	key: string;
	id?: LarkUserId;
	/** Display name of the mentioned user/bot */
	name: string;
	tenant_key?: string;
}

/**
 * Message object delivered by `im.message.receive_v1` (both Webhook v2 and WebSocket).
 *
 * @see https://open.feishu.cn/document/server-docs/im-v1/message/events/receive
 */
export interface LarkMessage {
	message_id: string;
	/** Root message ID of the thread/reply chain (absent on a top-level message) */
	root_id?: string;
	/** Immediate parent message ID when replying to a message */
	parent_id?: string;
	/** Thread container ID (`omt_...`), present once a message belongs to a thread/topic */
	thread_id?: string;
	/** Creation time in milliseconds since UNIX epoch, encoded as a string */
	create_time: string;
	update_time?: string;
	/** Chat ID (`oc_...`) */
	chat_id: string;
	/** `"p2p"` for direct messages, `"group"` for group chats / topic groups */
	chat_type: "p2p" | "group" | string;
	/** Message type such as `"text"`, `"post"`, `"interactive"`, `"image"`, `"file"` */
	message_type: string;
	/** JSON-encoded message body */
	content: string;
	/** Users/bots mentioned in this message */
	mentions?: LarkMention[];
}

/**
 * Message item returned by `GET /open-apis/im/v1/messages` (chat/thread history API).
 *
 * Note that the REST history endpoint uses slightly different field names from
 * `im.message.receive_v1`: `msg_type` instead of `message_type`, `body.content`
 * instead of top-level `content`, and flat `sender.id` / `mentions[].id` strings.
 */
export interface LarkHistoryMessage {
	message_id: string;
	root_id?: string;
	parent_id?: string;
	thread_id?: string;
	msg_type: string;
	create_time: string;
	update_time?: string;
	deleted?: boolean;
	chat_id?: string;
	sender?: {
		id?: string;
		id_type?: string;
		sender_type?: string;
		tenant_key?: string;
	};
	body?: {
		content?: string;
	};
	mentions?: Array<{
		key: string;
		id: string;
		id_type?: string;
		name: string;
		tenant_key?: string;
	}>;
}

/**
 * Normalized Lark / Feishu event emitted by LarkEventTransport to listeners.
 */
export interface LarkWebhookEvent {
	/** Unique event ID (or message_id fallback) */
	eventId: string;
	/** Whether the message arrived as a group @mention or a DM */
	trigger: LarkTrigger;
	/** Tenant key, when provided */
	tenantKey?: string;
	/** Message sender */
	sender: LarkSender;
	/** The inbound message */
	message: LarkMessage;
	/** Resolved bot open_id, used to strip bot mentions and identify self messages */
	botOpenId?: string;
	/** Resolved bot display name, when available */
	botName?: string;
	/** Credentials for calling back into the Lark / Feishu REST & CardKit APIs */
	credentials: LarkCredentials;
}

/** Raw HTTP payload when Encrypt Key is enabled. */
export interface LarkEncryptedPayload {
	encrypt: string;
}

/** Raw URL verification challenge payload (`type === "url_verification"`). */
export interface LarkUrlVerificationPayload {
	type: "url_verification";
	challenge: string;
	token?: string;
}

/** Schema 2.0 event callback envelope. */
export interface LarkWebhookV2Envelope {
	schema: "2.0";
	header: {
		event_id: string;
		event_type: string;
		create_time?: string;
		token?: string;
		app_id?: string;
		tenant_key?: string;
	};
	event: {
		sender?: LarkSender;
		message?: LarkMessage;
	};
}

/** Bot info returned by `GET /open-apis/bot/v3/info`. */
export interface LarkBotInfo {
	openId: string;
	appName?: string;
}
