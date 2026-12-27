import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	EventDispatcher,
	LoggerLevel,
	WSClient,
} from "@larksuiteoapi/node-sdk";
import { createLogger, type ILogger } from "cyrus-core";
import type { FastifyReply, FastifyRequest } from "fastify";
import { LarkMessageService } from "./LarkMessageService.js";
import type {
	LarkBotInfo,
	LarkEncryptedPayload,
	LarkEventTransportConfig,
	LarkEventTransportEvents,
	LarkMessage,
	LarkSender,
	LarkTrigger,
	LarkUrlVerificationPayload,
	LarkWebhookEvent,
	LarkWebhookV2Envelope,
	LarkWsClientLike,
} from "./types.js";

/** Maximum allowed skew on `X-Lark-Request-Timestamp` (5 minutes). */
const MAX_SIGNATURE_AGE_SECONDS = 5 * 60;

/** TTL for event / message deduplication (10 minutes). */
const DEDUP_TTL_MS = 10 * 60 * 1000;

/** WebSocket handshake timeout so stuck proxies/DNS fail over to reconnect. */
const WS_HANDSHAKE_TIMEOUT_MS = 15_000;

export declare interface LarkEventTransport {
	on<K extends keyof LarkEventTransportEvents>(
		event: K,
		listener: LarkEventTransportEvents[K],
	): this;
	emit<K extends keyof LarkEventTransportEvents>(
		event: K,
		...args: Parameters<LarkEventTransportEvents[K]>
	): boolean;
}

/**
 * LarkEventTransport — Receives Lark / Feishu `im.message.receive_v1` events
 * via either:
 *
 * 1. **WebSocket long connection (`mode: "websocket"`)**: Uses the official
 *    `@larksuiteoapi/node-sdk` `WSClient` over an outbound persistent socket —
 *    no public domain, reverse proxy, or inbound firewall rules required.
 * 2. **HTTP Webhook (`mode: "webhook"`)**: Mounts `POST /lark-webhook` on the
 *    shared Fastify server, handling URL verification (`url_verification`),
 *    AES-256-CBC payload decryption, `X-Lark-Signature` verification, and
 *    constant-time verification token checks.
 *
 * In both modes, inbound messages are deduplicated, filtered against the bot's
 * own messages, and (for group chats) gated on an explicit @mention of the bot
 * so apps with `im:message.group_msg` enabled do not reply to unrelated chatter.
 */
export class LarkEventTransport extends EventEmitter {
	private config: LarkEventTransportConfig;
	private messageService: LarkMessageService;
	private logger: ILogger;
	private wsClient: LarkWsClientLike | null = null;
	private botInfo: LarkBotInfo | null = null;
	private botInfoPromise: Promise<LarkBotInfo | null> | null = null;
	private recentEventKeys = new Map<string, number>();

	constructor(config: LarkEventTransportConfig, logger?: ILogger) {
		super();
		this.config = config;
		this.messageService = config.messageService ?? new LarkMessageService();
		this.logger = logger ?? createLogger({ component: "LarkEventTransport" });
		if (config.botOpenId) {
			this.botInfo = { openId: config.botOpenId };
		}
	}

	/**
	 * Start receiving Lark / Feishu events according to the configured mode.
	 *
	 * - In `"webhook"` mode, mounts `POST /lark-webhook` on the Fastify server.
	 * - In `"websocket"` mode, starts the official `WSClient` long connection.
	 */
	async start(): Promise<void> {
		// Pre-warm bot identity in the background so the first group @mention
		// can verify the bot's open_id without delaying startup.
		void this.resolveBotInfo();

		if (this.config.mode === "webhook") {
			this.registerWebhookRoute();
			return;
		}

		await this.startWebSocketClient();
	}

	/**
	 * Synchronous alias for mounting the HTTP webhook route (mirrors other
	 * Fastify-based Cyrus transports).
	 */
	register(): void {
		if (this.config.mode !== "webhook") {
			throw new Error(
				'LarkEventTransport.register() is only valid in "webhook" mode; call start() for "websocket" mode.',
			);
		}
		void this.resolveBotInfo();
		this.registerWebhookRoute();
	}

	/**
	 * Stop any active WebSocket connection cleanly during EdgeWorker shutdown.
	 */
	async stop(): Promise<void> {
		if (this.wsClient) {
			try {
				this.wsClient.close({ force: true });
			} catch (error) {
				this.logger.warn(
					`Error closing Lark WebSocket client: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			this.wsClient = null;
			this.logger.info("Lark WebSocket client stopped");
		}
	}

	private registerWebhookRoute(): void {
		if (!this.config.fastifyServer) {
			throw new Error(
				'LarkEventTransport requires fastifyServer in "webhook" mode',
			);
		}

		this.config.fastifyServer.post(
			"/lark-webhook",
			{
				config: {
					rawBody: true,
				},
			},
			async (request: FastifyRequest, reply: FastifyReply) => {
				try {
					this.handleWebhook(request, reply);
				} catch (error) {
					const err = new Error("Lark webhook error");
					if (error instanceof Error) {
						err.cause = error;
					}
					this.logger.error("Lark webhook error", err);
					this.emit("error", err);
					reply.code(500).send({ error: "Internal server error" });
				}
			},
		);

		this.logger.info("Registered POST /lark-webhook endpoint");
	}

	private async startWebSocketClient(): Promise<void> {
		// Suppress noisy `[warn]: [ 'no im.message.reaction.created_v1 handle' ]`
		// logs emitted by the SDK whenever the Feishu app also subscribes to
		// unrelated events such as read receipts or reactions.
		const dispatcherLogger = {
			error: (...msg: unknown[]) => {
				this.logger.error(`[LarkEventDispatcher] ${msg.map(String).join(" ")}`);
			},
			warn: (...msg: unknown[]) => {
				const text = msg.map(String).join(" ");
				if (/no\s+\S+\s+handle/i.test(text)) {
					return;
				}
				this.logger.warn(`[LarkEventDispatcher] ${text}`);
			},
			info: () => {},
			debug: () => {},
			trace: () => {},
		};

		const dispatcher = new EventDispatcher({
			logger: dispatcherLogger,
			loggerLevel: LoggerLevel.warn,
		}).register({
			"im.message.receive_v1": async (data) => {
				const eventId = data.event_id ?? data.message?.message_id ?? "";
				// Fire-and-forget so WSClient sends its ACK frame within Feishu's
				// 3-second deadline even if bot-info lookup hits the network.
				void this.handleIncomingMessage({
					eventId,
					tenantKey: data.tenant_key,
					sender: data.sender as LarkSender | undefined,
					message: data.message as LarkMessage | undefined,
				});
			},
		});

		const createClient =
			this.config.wsClientFactory ??
			((params) =>
				new WSClient({
					appId: params.appId,
					appSecret: params.appSecret,
					domain: params.domain,
					loggerLevel: LoggerLevel.warn,
					handshakeTimeoutMs: WS_HANDSHAKE_TIMEOUT_MS,
					onReady: params.onReady,
					onReconnecting: params.onReconnecting,
					onReconnected: params.onReconnected,
					onError: params.onError,
				}));

		this.wsClient = createClient({
			appId: this.config.credentials.appId,
			appSecret: this.config.credentials.appSecret,
			domain: this.config.credentials.baseUrl,
			onReady: () => {
				this.logger.info(
					`Lark WebSocket long connection ready (${this.config.credentials.baseUrl})`,
				);
			},
			onReconnecting: () => {
				this.logger.warn("Lark WebSocket connection lost; reconnecting...");
			},
			onReconnected: () => {
				this.logger.info("Lark WebSocket connection re-established");
			},
			onError: (err: Error) => {
				this.logger.error("Lark WebSocket connection error", err);
				this.emit("error", err);
			},
		});

		await this.wsClient.start({ eventDispatcher: dispatcher });
		this.logger.info(
			`Started Lark WebSocket event transport (${this.config.credentials.baseUrl})`,
		);
	}

	private handleWebhook(request: FastifyRequest, reply: FastifyReply): void {
		const hasEncryptKey = Boolean(this.config.encryptKey);
		const hasVerificationToken = Boolean(this.config.verificationToken);

		if (!hasEncryptKey && !hasVerificationToken) {
			reply.code(401).send({
				error:
					"Lark webhook authentication is not configured (set LARK_ENCRYPT_KEY or LARK_VERIFICATION_TOKEN)",
			});
			return;
		}

		const rawBody =
			(request as FastifyRequest & { rawBody?: string }).rawBody ??
			(typeof request.body === "string"
				? request.body
				: JSON.stringify(request.body ?? {}));

		const outerBody = (request.body ?? {}) as
			| LarkEncryptedPayload
			| LarkUrlVerificationPayload
			| LarkWebhookV2Envelope;

		let payload: LarkUrlVerificationPayload | LarkWebhookV2Envelope;

		if (
			typeof (outerBody as LarkEncryptedPayload).encrypt === "string" &&
			(outerBody as LarkEncryptedPayload).encrypt.length > 0
		) {
			if (!hasEncryptKey) {
				reply.code(401).send({
					error:
						"Encrypted Lark payload received but LARK_ENCRYPT_KEY is not configured",
				});
				return;
			}
			try {
				payload = this.decryptPayload(
					(outerBody as LarkEncryptedPayload).encrypt,
					this.config.encryptKey!,
				);
			} catch {
				reply
					.code(401)
					.send({ error: "Failed to decrypt Lark webhook payload" });
				return;
			}
		} else {
			payload = outerBody as LarkUrlVerificationPayload | LarkWebhookV2Envelope;
		}

		// 1. Handle URL verification challenge first (Feishu sends this when
		// configuring the webhook URL; it may not carry X-Lark-Signature).
		if (
			(payload as LarkUrlVerificationPayload).type === "url_verification" &&
			typeof (payload as LarkUrlVerificationPayload).challenge === "string"
		) {
			const challengePayload = payload as LarkUrlVerificationPayload;
			if (
				hasVerificationToken &&
				!this.verifyConstantTime(
					challengePayload.token,
					this.config.verificationToken!,
				)
			) {
				reply.code(401).send({ error: "Invalid verification token" });
				return;
			}
			reply.code(200).send({ challenge: challengePayload.challenge });
			return;
		}

		// 2. Authenticate event callbacks.
		if (hasEncryptKey) {
			const timestamp = this.readHeader(
				request.headers["x-lark-request-timestamp"],
			);
			const nonce = this.readHeader(request.headers["x-lark-request-nonce"]);
			const signature = this.readHeader(request.headers["x-lark-signature"]);

			if (!timestamp || !nonce || !signature) {
				reply.code(401).send({ error: "Missing Lark signature headers" });
				return;
			}

			if (!this.isTimestampFresh(timestamp)) {
				reply.code(401).send({ error: "Lark request timestamp too old" });
				return;
			}

			if (
				!this.verifySignature(
					timestamp,
					nonce,
					this.config.encryptKey!,
					rawBody,
					signature,
				)
			) {
				reply.code(401).send({ error: "Invalid Lark webhook signature" });
				return;
			}
		}

		const envelope = payload as LarkWebhookV2Envelope;
		const eventToken = envelope.header?.token;
		if (
			hasVerificationToken &&
			!this.verifyConstantTime(eventToken, this.config.verificationToken!)
		) {
			reply.code(401).send({ error: "Invalid verification token" });
			return;
		}

		// Acknowledge immediately so Feishu does not trigger its 3-second retry loop.
		reply.code(200).send({ code: 0 });

		if (envelope.header?.event_type !== "im.message.receive_v1") {
			this.logger.debug(
				`Ignoring unsupported Lark event type: ${envelope.header?.event_type ?? "unknown"}`,
			);
			return;
		}

		void this.handleIncomingMessage({
			eventId: envelope.header.event_id,
			tenantKey: envelope.header.tenant_key,
			sender: envelope.event?.sender,
			message: envelope.event?.message,
		});
	}

	private async handleIncomingMessage(input: {
		eventId: string;
		tenantKey?: string;
		sender?: LarkSender;
		message?: LarkMessage;
	}): Promise<void> {
		try {
			const { sender, message } = input;
			if (!sender || !message?.message_id || !message.chat_id) {
				this.logger.debug("Ignoring Lark payload with incomplete message data");
				return;
			}

			// Ignore bot/app-authored messages to prevent self-reply loops.
			if (sender.sender_type === "app") {
				this.logger.debug(
					`Ignoring bot-authored Lark message ${message.message_id}`,
				);
				return;
			}

			// Deduplicate at-least-once deliveries from webhook retries or WS reconnects.
			const dedupKeys = [
				input.eventId ? `event:${input.eventId}` : "",
				`msg:${message.message_id}`,
			].filter(Boolean);
			if (this.isDuplicate(dedupKeys)) {
				this.logger.debug(
					`Ignoring duplicate Lark message ${message.message_id}`,
				);
				return;
			}

			const botInfo = await this.resolveBotInfo();
			const botOpenId = botInfo?.openId;

			if (botOpenId && sender.sender_id?.open_id === botOpenId) {
				this.logger.debug(
					`Ignoring self-authored Lark message ${message.message_id}`,
				);
				return;
			}

			const trigger = this.classifyTrigger(message, botOpenId);
			if (!trigger) {
				this.logger.debug(
					`Ignoring Lark message ${message.message_id} in ${message.chat_type} chat ${message.chat_id} (bot not addressed)`,
				);
				return;
			}

			const event: LarkWebhookEvent = {
				eventId: input.eventId || message.message_id,
				trigger,
				tenantKey: input.tenantKey ?? sender.tenant_key,
				sender,
				message,
				botOpenId,
				botName: botInfo?.appName,
				credentials: this.config.credentials,
			};

			this.logger.info(
				`Received Lark ${trigger} event (message: ${message.message_id}, chat: ${message.chat_id})`,
			);

			this.emit("event", event);
		} catch (error) {
			const err = error instanceof Error ? error : new Error(String(error));
			this.logger.error("Failed to process inbound Lark event", err);
			this.emit("error", err);
		}
	}

	/**
	 * Determine whether this message should be forwarded to Cyrus:
	 * - Direct messages (`p2p`) always address the bot.
	 * - Group messages (`group`) with an explicit @mention of the bot itself
	 *   emit `"mention"` (ignoring `@_all` and mentions of other members).
	 * - When `isThreadFollowingEnabled()` returns true, non-@mention replies
	 *   inside an existing group thread (`root_id` or `thread_id` present) emit
	 *   `"thread_reply"` so `ChatSessionHandler` can continue already-bound
	 *   threads while still ignoring unbound threads and top-level chatter.
	 */
	private classifyTrigger(
		message: LarkMessage,
		botOpenId?: string,
	): LarkTrigger | null {
		if (message.chat_type === "p2p") {
			return "direct_message";
		}
		if (message.chat_type !== "group") {
			return null;
		}
		const mentions = message.mentions ?? [];
		if (mentions.length > 0) {
			if (botOpenId) {
				if (mentions.some((mention) => mention.id?.open_id === botOpenId)) {
					return "mention";
				}
			} else if (
				mentions.some(
					(mention) => mention.key !== "@_all" && Boolean(mention.id?.open_id),
				)
			) {
				// Fallback when `/open-apis/bot/v3/info` could not be resolved
				return "mention";
			}
		}

		// Optional thread-following: only threaded replies (never top-level group
		// messages) may continue an already-bound thread without an explicit @mention.
		if (
			this.config.isThreadFollowingEnabled?.() === true &&
			(message.root_id || message.thread_id)
		) {
			return "thread_reply";
		}

		return null;
	}

	private async resolveBotInfo(): Promise<LarkBotInfo | null> {
		if (this.botInfo) {
			return this.botInfo;
		}
		if (this.botInfoPromise) {
			return this.botInfoPromise;
		}
		this.botInfoPromise = this.messageService
			.getBotInfo(this.config.credentials)
			.then((info) => {
				this.botInfo = info;
				return info;
			})
			.catch((error) => {
				this.logger.warn(
					`Failed to resolve Lark bot identity via /open-apis/bot/v3/info: ${error instanceof Error ? error.message : String(error)}`,
				);
				return null;
			})
			.finally(() => {
				this.botInfoPromise = null;
			});

		return this.botInfoPromise;
	}

	/**
	 * Decrypt a Feishu AES-256-CBC `encrypt` payload.
	 * Key = SHA256(encryptKey), IV = first 16 bytes of base64-decoded buffer.
	 */
	private decryptPayload(
		encryptedBase64: string,
		encryptKey: string,
	): LarkUrlVerificationPayload | LarkWebhookV2Envelope {
		const raw = Buffer.from(encryptedBase64, "base64");
		if (raw.length <= 16) {
			throw new Error("Encrypted payload too short");
		}
		const iv = raw.subarray(0, 16);
		const ciphertext = raw.subarray(16);
		const key = createHash("sha256").update(encryptKey).digest();

		const decipher = createDecipheriv("aes-256-cbc", key, iv);
		const plaintext = Buffer.concat([
			decipher.update(ciphertext),
			decipher.final(),
		]).toString("utf8");

		return JSON.parse(plaintext) as
			| LarkUrlVerificationPayload
			| LarkWebhookV2Envelope;
	}

	/**
	 * Verify `X-Lark-Signature`:
	 * `SHA256(timestamp + nonce + encryptKey + rawBody)` compared in constant time.
	 */
	private verifySignature(
		timestamp: string,
		nonce: string,
		encryptKey: string,
		rawBody: string,
		signature: string,
	): boolean {
		const expected = createHash("sha256")
			.update(`${timestamp}${nonce}${encryptKey}${rawBody}`)
			.digest("hex");
		return this.verifyConstantTime(signature, expected);
	}

	private verifyConstantTime(
		actual: string | undefined,
		expected: string,
	): boolean {
		if (!actual || !expected) {
			return false;
		}
		const actualBuf = Buffer.from(actual);
		const expectedBuf = Buffer.from(expected);
		if (actualBuf.length === 0 || actualBuf.length !== expectedBuf.length) {
			return false;
		}
		return timingSafeEqual(actualBuf, expectedBuf);
	}

	private isTimestampFresh(timestamp: string): boolean {
		const parsed = Number.parseInt(timestamp, 10);
		if (!Number.isFinite(parsed)) {
			return false;
		}
		const nowSeconds = Math.floor(Date.now() / 1000);
		return Math.abs(nowSeconds - parsed) <= MAX_SIGNATURE_AGE_SECONDS;
	}

	private readHeader(value: string | string[] | undefined): string | undefined {
		if (Array.isArray(value)) {
			return value[0];
		}
		return value;
	}

	private isDuplicate(keys: string[]): boolean {
		const now = Date.now();
		// Prune expired entries lazily so memory stays bounded.
		for (const [key, seenAt] of this.recentEventKeys) {
			if (now - seenAt > DEDUP_TTL_MS) {
				this.recentEventKeys.delete(key);
			}
		}

		for (const key of keys) {
			if (this.recentEventKeys.has(key)) {
				return true;
			}
		}

		for (const key of keys) {
			this.recentEventKeys.set(key, now);
		}
		return false;
	}
}
