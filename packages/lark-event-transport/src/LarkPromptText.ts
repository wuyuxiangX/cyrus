/**
 * Parsing Lark / Feishu message payloads into clean prompt text for the agent.
 *
 * Feishu delivers message bodies as JSON strings whose shape varies by
 * `message_type` (`text`, `post`, `interactive`, etc.), and replaces every
 * `@mention` in text messages with a positional placeholder like `@_user_1`
 * resolved through the companion `mentions` array.
 */

import type { LarkHistoryMessage, LarkMention, LarkMessage } from "./types.js";

/** Normalized mention shape shared between event messages and history items. */
interface NormalizedMention {
	key: string;
	openId?: string;
	name: string;
}

interface PostElement {
	tag?: string;
	text?: string;
	href?: string;
	user_id?: string;
	user_name?: string;
	language?: string;
	emoji_type?: string;
}

interface PostBody {
	title?: string;
	content?: PostElement[][];
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeEventMentions(mentions?: LarkMention[]): NormalizedMention[] {
	if (!mentions) return [];
	return mentions.map((m) => ({
		key: m.key,
		openId: m.id?.open_id,
		name: m.name,
	}));
}

function normalizeHistoryMentions(
	mentions?: LarkHistoryMessage["mentions"],
): NormalizedMention[] {
	if (!mentions) return [];
	return mentions.map((m) => ({
		key: m.key,
		openId: m.id_type === "open_id" || !m.id_type ? m.id : undefined,
		name: m.name,
	}));
}

/**
 * Replace `@_user_N` placeholders using the message's `mentions` array:
 * - Mentions addressing the bot itself are stripped so they don't clutter the prompt.
 * - Mentions addressing other users become readable `@Name` references.
 */
export function resolveMentions(
	text: string,
	mentions: NormalizedMention[],
	botOpenId?: string,
): string {
	let result = text;
	for (const mention of mentions) {
		if (!mention.key) continue;
		const pattern = new RegExp(escapeRegExp(mention.key), "g");
		const isBot = Boolean(botOpenId && mention.openId === botOpenId);
		result = result.replace(pattern, isBot ? "" : `@${mention.name}`);
	}
	return result.replace(/[ \t]{2,}/g, " ").trim();
}

/**
 * Extract readable text/Markdown from a Feishu `post` (rich text) payload.
 *
 * `im.message.receive_v1` delivers `{ title, content }` directly, whereas the
 * history API wraps it by locale (`{ zh_cn: { title, content }, en_us: ... }`).
 * Both shapes are handled here.
 */
function extractPostText(parsed: unknown, botOpenId?: string): string {
	if (!parsed || typeof parsed !== "object") {
		return "";
	}
	const record = parsed as Record<string, unknown>;
	let postBody: PostBody | undefined;

	if (Array.isArray(record.content)) {
		postBody = record as PostBody;
	} else {
		// Locale-wrapped post body (e.g. zh_cn / en_us / ja_jp)
		for (const candidate of Object.values(record)) {
			if (
				candidate &&
				typeof candidate === "object" &&
				Array.isArray((candidate as PostBody).content)
			) {
				postBody = candidate as PostBody;
				break;
			}
		}
	}

	if (!postBody) {
		return "";
	}

	const lines: string[] = [];
	if (typeof postBody.title === "string" && postBody.title.trim()) {
		lines.push(postBody.title.trim());
	}

	for (const paragraph of postBody.content ?? []) {
		if (!Array.isArray(paragraph)) continue;
		const parts: string[] = [];
		for (const el of paragraph) {
			if (!el || typeof el !== "object") continue;
			switch (el.tag) {
				case "text":
				case "md":
					if (el.text) parts.push(el.text);
					break;
				case "a":
					if (el.text && el.href) {
						parts.push(`[${el.text}](${el.href})`);
					} else if (el.text || el.href) {
						parts.push(el.text ?? el.href ?? "");
					}
					break;
				case "at":
					if (botOpenId && el.user_id === botOpenId) {
						// Strip bot mention inside rich text posts
					} else if (el.user_name) {
						parts.push(`@${el.user_name}`);
					} else if (el.user_id) {
						parts.push(`@${el.user_id}`);
					}
					break;
				case "code_block":
					if (el.text) {
						const lang = el.language ?? "";
						parts.push(`\n\`\`\`${lang}\n${el.text}\n\`\`\`\n`);
					}
					break;
				case "img":
					parts.push("[image]");
					break;
				case "media":
					parts.push("[media]");
					break;
				case "emotion":
					if (el.emoji_type) parts.push(`:${el.emoji_type}:`);
					break;
				default:
					if (el.text) parts.push(el.text);
					break;
			}
		}
		const line = parts.join("").trim();
		if (line) {
			lines.push(line);
		}
	}

	return lines.join("\n").trim();
}

/**
 * Best-effort extraction of readable text from an `interactive` card payload
 * (e.g. Cyrus's own past replies when back-reading thread history).
 */
function extractInteractiveCardText(parsed: unknown): string {
	if (!parsed || typeof parsed !== "object") {
		return "[interactive card]";
	}
	const card = parsed as Record<string, unknown>;
	const chunks: string[] = [];

	const title =
		(card.title as string | undefined) ??
		((card.header as { title?: { content?: string } } | undefined)?.title
			?.content as string | undefined);
	if (typeof title === "string" && title.trim()) {
		chunks.push(title.trim());
	}

	// Schema 2.0 cards store elements under body.elements; v1 under elements
	const bodyElements = (card.body as { elements?: unknown[] } | undefined)
		?.elements;
	const elements = Array.isArray(bodyElements)
		? bodyElements
		: Array.isArray(card.elements)
			? card.elements
			: [];

	collectCardElementText(elements, chunks);

	const joined = chunks.join("\n").trim();
	return joined || "[interactive card]";
}

/**
 * Feishu returns a legacy client downgrade placeholder when `GET /open-apis/im/v1/messages`
 * reads back a CardKit 2.0 entity (`type: "card"`). Strip it so historical bot
 * cards do not pollute agent context with upgrade prompts.
 */
const CARDKIT_UPGRADE_PLACEHOLDERS = new Set([
	"请升级至最新版本客户端，以查看内容",
	"Please upgrade to the latest version to view this content",
]);

function collectCardElementText(elements: unknown[], out: string[]): void {
	for (const el of elements) {
		if (!el || typeof el !== "object") continue;
		if (Array.isArray(el)) {
			collectCardElementText(el, out);
			continue;
		}
		const node = el as Record<string, unknown>;
		let extracted: string | undefined;
		if (typeof node.content === "string" && node.content.trim()) {
			extracted = node.content.trim();
		} else if (typeof node.text === "string" && node.text.trim()) {
			extracted = node.text.trim();
		} else if (
			node.text &&
			typeof node.text === "object" &&
			typeof (node.text as { content?: unknown }).content === "string"
		) {
			const content = ((node.text as { content: string }).content ?? "").trim();
			if (content) extracted = content;
		}
		if (extracted && !CARDKIT_UPGRADE_PLACEHOLDERS.has(extracted)) {
			out.push(extracted);
		}
		if (Array.isArray(node.elements)) {
			collectCardElementText(node.elements, out);
		}
	}
}

/**
 * Extract human-readable text from any Feishu message type and resolve mentions.
 */
export function extractMessageText(
	messageType: string,
	rawContent: string,
	mentions: NormalizedMention[] = [],
	botOpenId?: string,
): string {
	if (!rawContent) {
		return "";
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawContent);
	} catch {
		return resolveMentions(rawContent, mentions, botOpenId);
	}

	if (messageType === "text") {
		const text =
			parsed &&
			typeof parsed === "object" &&
			typeof (parsed as { text?: unknown }).text === "string"
				? (parsed as { text: string }).text
				: "";
		return resolveMentions(text, mentions, botOpenId);
	}

	if (messageType === "post") {
		const postText = extractPostText(parsed, botOpenId);
		return resolveMentions(postText, mentions, botOpenId);
	}

	if (messageType === "interactive") {
		return extractInteractiveCardText(parsed);
	}

	return `[${messageType} message]`;
}

/**
 * Turn an inbound `im.message.receive_v1` message into the prompt text handed
 * to the agent, with the bot's own `@mention` stripped.
 */
export function buildPromptText(
	message: LarkMessage,
	botOpenId?: string,
): string {
	return extractMessageText(
		message.message_type,
		message.content,
		normalizeEventMentions(message.mentions),
		botOpenId,
	);
}

/**
 * Turn a historical message from `GET /open-apis/im/v1/messages` into readable
 * text for thread catch-up context.
 */
export function formatHistoryMessageContent(
	message: LarkHistoryMessage,
	botOpenId?: string,
): string {
	if (message.deleted) {
		return "[deleted message]";
	}
	return extractMessageText(
		message.msg_type,
		message.body?.content ?? "",
		normalizeHistoryMentions(message.mentions),
		botOpenId,
	);
}
