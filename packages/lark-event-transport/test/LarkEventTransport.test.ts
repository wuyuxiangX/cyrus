import { createCipheriv, createHash, randomBytes } from "node:crypto";
import type { EventDispatcher } from "@larksuiteoapi/node-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LarkEventTransport } from "../src/LarkEventTransport.js";
import type { LarkMessageService } from "../src/LarkMessageService.js";
import type {
	LarkEventTransportConfig,
	LarkMessage,
	LarkWebhookEvent,
	LarkWebhookV2Envelope,
	LarkWsClientFactoryParams,
} from "../src/types.js";

const VERIFICATION_TOKEN = "verify-token-0123456789";
const ENCRYPT_KEY = "encrypt-key-secret-0123456789";
const BOT_OPEN_ID = "ou_bot_cyrus";

const credentials = {
	appId: "cli_app_1",
	appSecret: "sec_app_1",
	baseUrl: "https://open.feishu.cn",
};

function createMockFastify() {
	const routes: Record<
		string,
		(request: unknown, reply: unknown) => Promise<void>
	> = {};
	return {
		post: vi.fn((path: string, ...args: unknown[]) => {
			const handler = (args.length === 2 ? args[1] : args[2]) as (
				request: unknown,
				reply: unknown,
			) => Promise<void>;
			routes[path] = handler;
		}),
		routes,
	};
}

function createMockReply() {
	return {
		code: vi.fn().mockReturnThis(),
		send: vi.fn().mockReturnThis(),
	};
}

function encryptLarkBody(payload: unknown, encryptKey: string): string {
	const iv = randomBytes(16);
	const key = createHash("sha256").update(encryptKey).digest();
	const cipher = createCipheriv("aes-256-cbc", key, iv);
	const encrypted = Buffer.concat([
		iv,
		cipher.update(JSON.stringify(payload), "utf8"),
		cipher.final(),
	]);
	return encrypted.toString("base64");
}

function signLarkRequest(
	timestamp: string,
	nonce: string,
	encryptKey: string,
	rawBody: string,
): string {
	return createHash("sha256")
		.update(`${timestamp}${nonce}${encryptKey}${rawBody}`)
		.digest("hex");
}

function buildMessage(overrides: Partial<LarkMessage> = {}): LarkMessage {
	return {
		message_id: "om_msg_1",
		create_time: "1760000000000",
		chat_id: "oc_group_1",
		chat_type: "group",
		message_type: "text",
		content: JSON.stringify({ text: "@_user_1 summarize this thread" }),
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

function buildEnvelope(
	messageOverrides: Partial<LarkMessage> = {},
	overrides: Partial<LarkWebhookV2Envelope> = {},
): LarkWebhookV2Envelope {
	return {
		schema: "2.0",
		header: {
			event_id: "evt_1",
			event_type: "im.message.receive_v1",
			token: VERIFICATION_TOKEN,
			tenant_key: "tenant_1",
			app_id: credentials.appId,
		},
		event: {
			sender: {
				sender_id: { open_id: "ou_user_alice" },
				sender_type: "user",
				tenant_key: "tenant_1",
			},
			message: buildMessage(messageOverrides),
		},
		...overrides,
	};
}

async function flushMicrotasks(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("LarkEventTransport", () => {
	let fastify: ReturnType<typeof createMockFastify>;
	let mockMessageService: LarkMessageService;

	beforeEach(() => {
		vi.clearAllMocks();
		fastify = createMockFastify();
		mockMessageService = {
			getBotInfo: vi
				.fn()
				.mockResolvedValue({ openId: BOT_OPEN_ID, appName: "Cyrus" }),
		} as unknown as LarkMessageService;
	});

	describe("webhook mode", () => {
		function webhookTransport(
			overrides: Partial<LarkEventTransportConfig> = {},
		): LarkEventTransport {
			return new LarkEventTransport({
				mode: "webhook",
				credentials,
				fastifyServer:
					fastify as unknown as LarkEventTransportConfig["fastifyServer"],
				verificationToken: VERIFICATION_TOKEN,
				messageService: mockMessageService,
				...overrides,
			});
		}

		it("mounts POST /lark-webhook with rawBody enabled", () => {
			webhookTransport().register();
			expect(fastify.post).toHaveBeenCalledWith(
				"/lark-webhook",
				{ config: { rawBody: true } },
				expect.any(Function),
			);
		});

		it("rejects webhooks when no verification token or encrypt key is configured", async () => {
			const transport = webhookTransport({
				verificationToken: undefined,
				encryptKey: undefined,
			});
			transport.register();

			const reply = createMockReply();
			await fastify.routes["/lark-webhook"]({ headers: {}, body: {} }, reply);
			expect(reply.code).toHaveBeenCalledWith(401);
		});

		it("answers plaintext url_verification when verificationToken matches", async () => {
			const transport = webhookTransport();
			transport.register();

			const reply = createMockReply();
			await fastify.routes["/lark-webhook"](
				{
					headers: {},
					body: {
						type: "url_verification",
						challenge: "challenge-xyz",
						token: VERIFICATION_TOKEN,
					},
				},
				reply,
			);

			expect(reply.code).toHaveBeenCalledWith(200);
			expect(reply.send).toHaveBeenCalledWith({ challenge: "challenge-xyz" });
		});

		it("decrypts AES-256-CBC url_verification when encryptKey is enabled", async () => {
			const transport = webhookTransport({ encryptKey: ENCRYPT_KEY });
			transport.register();

			const encrypted = encryptLarkBody(
				{
					type: "url_verification",
					challenge: "encrypted-challenge",
					token: VERIFICATION_TOKEN,
				},
				ENCRYPT_KEY,
			);
			const reply = createMockReply();
			await fastify.routes["/lark-webhook"](
				{
					headers: {},
					body: { encrypt: encrypted },
					rawBody: JSON.stringify({ encrypt: encrypted }),
				},
				reply,
			);

			expect(reply.code).toHaveBeenCalledWith(200);
			expect(reply.send).toHaveBeenCalledWith({
				challenge: "encrypted-challenge",
			});
		});

		it("verifies X-Lark-Signature, decrypts payload, and emits group @mention event", async () => {
			const transport = webhookTransport({ encryptKey: ENCRYPT_KEY });
			const events: LarkWebhookEvent[] = [];
			transport.on("event", (event) => events.push(event));
			transport.register();

			const encrypted = encryptLarkBody(buildEnvelope(), ENCRYPT_KEY);
			const rawBody = JSON.stringify({ encrypt: encrypted });
			const timestamp = String(Math.floor(Date.now() / 1000));
			const nonce = "nonce-123";
			const signature = signLarkRequest(timestamp, nonce, ENCRYPT_KEY, rawBody);

			const reply = createMockReply();
			await fastify.routes["/lark-webhook"](
				{
					headers: {
						"x-lark-request-timestamp": timestamp,
						"x-lark-request-nonce": nonce,
						"x-lark-signature": signature,
					},
					body: { encrypt: encrypted },
					rawBody,
				},
				reply,
			);
			await flushMicrotasks();

			expect(reply.code).toHaveBeenCalledWith(200);
			expect(reply.send).toHaveBeenCalledWith({ code: 0 });
			expect(events).toHaveLength(1);
			expect(events[0]?.trigger).toBe("mention");
			expect(events[0]?.eventId).toBe("evt_1");
			expect(events[0]?.botOpenId).toBe(BOT_OPEN_ID);
		});

		it("rejects invalid X-Lark-Signature and stale timestamps", async () => {
			const transport = webhookTransport({ encryptKey: ENCRYPT_KEY });
			const events: LarkWebhookEvent[] = [];
			transport.on("event", (event) => events.push(event));
			transport.register();

			const encrypted = encryptLarkBody(buildEnvelope(), ENCRYPT_KEY);
			const rawBody = JSON.stringify({ encrypt: encrypted });
			const now = Math.floor(Date.now() / 1000);

			// Bad signature
			const badSigReply = createMockReply();
			await fastify.routes["/lark-webhook"](
				{
					headers: {
						"x-lark-request-timestamp": String(now),
						"x-lark-request-nonce": "n1",
						"x-lark-signature": "0".repeat(64),
					},
					body: { encrypt: encrypted },
					rawBody,
				},
				badSigReply,
			);
			expect(badSigReply.code).toHaveBeenCalledWith(401);

			// Stale timestamp (10 minutes old)
			const oldTs = String(now - 600);
			const staleReply = createMockReply();
			await fastify.routes["/lark-webhook"](
				{
					headers: {
						"x-lark-request-timestamp": oldTs,
						"x-lark-request-nonce": "n2",
						"x-lark-signature": signLarkRequest(
							oldTs,
							"n2",
							ENCRYPT_KEY,
							rawBody,
						),
					},
					body: { encrypt: encrypted },
					rawBody,
				},
				staleReply,
			);
			expect(staleReply.code).toHaveBeenCalledWith(401);
			expect(events).toHaveLength(0);
		});

		it("accepts direct messages (p2p) without requiring an @mention", async () => {
			const transport = webhookTransport();
			const events: LarkWebhookEvent[] = [];
			transport.on("event", (event) => events.push(event));
			transport.register();

			const envelope = buildEnvelope({
				message_id: "om_dm_1",
				chat_id: "oc_dm_1",
				chat_type: "p2p",
				mentions: undefined,
				content: JSON.stringify({ text: "hello in DM" }),
			});
			const reply = createMockReply();
			await fastify.routes["/lark-webhook"](
				{ headers: {}, body: envelope },
				reply,
			);
			await flushMicrotasks();

			expect(events).toHaveLength(1);
			expect(events[0]?.trigger).toBe("direct_message");
		});

		it("ignores group messages that do not mention this bot (including @_all)", async () => {
			const transport = webhookTransport();
			const events: LarkWebhookEvent[] = [];
			transport.on("event", (event) => events.push(event));
			transport.register();

			// Plain group message with no mentions
			await fastify.routes["/lark-webhook"](
				{
					headers: {},
					body: buildEnvelope(
						{ message_id: "om_plain", mentions: undefined },
						{
							header: {
								event_id: "evt_plain",
								event_type: "im.message.receive_v1",
								token: VERIFICATION_TOKEN,
							},
						},
					),
				},
				createMockReply(),
			);

			// Group message mentioning someone else + @_all
			await fastify.routes["/lark-webhook"](
				{
					headers: {},
					body: buildEnvelope(
						{
							message_id: "om_other",
							mentions: [
								{ key: "@_all", name: "all" },
								{
									key: "@_user_1",
									id: { open_id: "ou_someone_else" },
									name: "Bob",
								},
							],
						},
						{
							header: {
								event_id: "evt_other",
								event_type: "im.message.receive_v1",
								token: VERIFICATION_TOKEN,
							},
						},
					),
				},
				createMockReply(),
			);
			await flushMicrotasks();

			expect(events).toHaveLength(0);
		});

		it("emits thread_reply for non-mention threaded group replies only when thread following is enabled", async () => {
			let following = true;
			const transport = webhookTransport({
				isThreadFollowingEnabled: () => following,
			});
			const events: LarkWebhookEvent[] = [];
			transport.on("event", (event) => events.push(event));
			transport.register();

			// Threaded group reply without @mention -> emitted as thread_reply
			await fastify.routes["/lark-webhook"](
				{
					headers: {},
					body: buildEnvelope(
						{
							message_id: "om_thread_1",
							root_id: "om_root_1",
							thread_id: "omt_1",
							mentions: undefined,
							content: JSON.stringify({ text: "sounds good, go ahead" }),
						},
						{
							header: {
								event_id: "evt_thread_1",
								event_type: "im.message.receive_v1",
								token: VERIFICATION_TOKEN,
							},
						},
					),
				},
				createMockReply(),
			);

			// Top-level group message without @mention -> still ignored even when following is on
			await fastify.routes["/lark-webhook"](
				{
					headers: {},
					body: buildEnvelope(
						{
							message_id: "om_top_1",
							root_id: undefined,
							thread_id: undefined,
							mentions: undefined,
						},
						{
							header: {
								event_id: "evt_top_1",
								event_type: "im.message.receive_v1",
								token: VERIFICATION_TOKEN,
							},
						},
					),
				},
				createMockReply(),
			);

			// Let the first two events finish async bot-info resolution before toggling off
			await flushMicrotasks();

			// Turning following off drops subsequent non-mention thread replies
			following = false;
			await fastify.routes["/lark-webhook"](
				{
					headers: {},
					body: buildEnvelope(
						{
							message_id: "om_thread_2",
							root_id: "om_root_1",
							thread_id: "omt_1",
							mentions: undefined,
						},
						{
							header: {
								event_id: "evt_thread_2",
								event_type: "im.message.receive_v1",
								token: VERIFICATION_TOKEN,
							},
						},
					),
				},
				createMockReply(),
			);
			await flushMicrotasks();

			expect(events).toHaveLength(1);
			expect(events[0]?.trigger).toBe("thread_reply");
			expect(events[0]?.message.message_id).toBe("om_thread_1");
		});

		it("ignores bot-authored messages and deduplicates repeated deliveries", async () => {
			const transport = webhookTransport();
			const events: LarkWebhookEvent[] = [];
			transport.on("event", (event) => events.push(event));
			transport.register();

			// Bot-authored message
			const botEnvelope = buildEnvelope({ message_id: "om_from_bot" });
			botEnvelope.event.sender = {
				sender_id: { open_id: BOT_OPEN_ID },
				sender_type: "app",
			};
			await fastify.routes["/lark-webhook"](
				{ headers: {}, body: botEnvelope },
				createMockReply(),
			);

			// Duplicate delivery of the same user message
			const userEnvelope = buildEnvelope({ message_id: "om_dup" });
			await fastify.routes["/lark-webhook"](
				{ headers: {}, body: userEnvelope },
				createMockReply(),
			);
			await fastify.routes["/lark-webhook"](
				{ headers: {}, body: userEnvelope },
				createMockReply(),
			);
			await flushMicrotasks();

			expect(events).toHaveLength(1);
			expect(events[0]?.message.message_id).toBe("om_dup");
		});
	});

	describe("websocket mode", () => {
		it("starts WSClient, dispatches im.message.receive_v1 events, forwards errors, and closes on stop()", async () => {
			let capturedParams: LarkWsClientFactoryParams | undefined;
			let capturedDispatcher: EventDispatcher | undefined;
			const closeMock = vi.fn();

			const transport = new LarkEventTransport({
				mode: "websocket",
				credentials: {
					...credentials,
					baseUrl: "https://open.larksuite.com",
				},
				messageService: mockMessageService,
				wsClientFactory: (params) => {
					capturedParams = params;
					return {
						start: vi.fn(async ({ eventDispatcher }) => {
							capturedDispatcher = eventDispatcher;
							params.onReady();
						}),
						close: closeMock,
					};
				},
			});

			const events: LarkWebhookEvent[] = [];
			const errors: Error[] = [];
			transport.on("event", (event) => events.push(event));
			transport.on("error", (err) => errors.push(err));

			await transport.start();

			expect(capturedParams?.domain).toBe("https://open.larksuite.com");
			expect(capturedDispatcher).toBeDefined();

			// Invoke the registered EventDispatcher handler directly
			await capturedDispatcher!.invoke({
				schema: "2.0",
				header: {
					event_id: "evt_ws_1",
					event_type: "im.message.receive_v1",
					tenant_key: "tenant_ws",
				},
				event: {
					sender: {
						sender_id: { open_id: "ou_user_ws" },
						sender_type: "user",
					},
					message: buildMessage({ message_id: "om_ws_1" }),
				},
			});
			await flushMicrotasks();

			expect(events).toHaveLength(1);
			expect(events[0]?.eventId).toBe("evt_ws_1");
			expect(events[0]?.credentials.baseUrl).toBe("https://open.larksuite.com");

			// Forward WSClient errors
			const boom = new Error("ws disconnected");
			capturedParams?.onError(boom);
			expect(errors).toEqual([boom]);

			await transport.stop();
			expect(closeMock).toHaveBeenCalledWith({ force: true });
		});
	});
});
