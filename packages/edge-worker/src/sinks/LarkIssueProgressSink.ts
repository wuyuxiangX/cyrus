import type { AgentActivityContent, ILogger } from "cyrus-core";
import { createLogger } from "cyrus-core";
import {
	buildCardSummary,
	LARK_PERMISSION_DENIED_CODE,
	LarkApiError,
	type LarkCredentials,
	type LarkMessageService,
	truncateCardMarkdown,
} from "cyrus-lark-event-transport";
import type {
	ActivityPostOptions,
	ActivityPostResult,
	IActivitySink,
} from "./IActivitySink.js";

/** Parsed Lark / Feishu thread origin embedded in a Linear issue description. */
export interface LarkOriginRef {
	/** Root/anchor Feishu message ID (`om_...`) to reply under */
	messageId: string;
	/** Optional Feishu chat ID (`oc_...`) */
	chatId?: string;
	/** `"group"` (replies in thread) or `"p2p"` (direct DM reply) */
	chatType: "group" | "p2p" | string;
}

export interface LarkIssueProgressMetadata {
	identifier: string;
	title?: string;
	url?: string;
	repositoryName?: string;
}

export interface LarkIssueProgressSinkOptions {
	credentials: LarkCredentials;
	origin: LarkOriginRef;
	issue: LarkIssueProgressMetadata;
	messageService: LarkMessageService;
	/** Minimum ms between intermediate progress card refreshes (default 1500ms). */
	updateIntervalMs?: number;
	logger?: ILogger;
}

type ProgressPhase = "working" | "elicitation" | "completed" | "error";

const DEFAULT_UPDATE_INTERVAL_MS = 1500;
const MAX_RECENT_STEPS = 6;
const MAX_STEP_TEXT_LENGTH = 140;

const HTML_COMMENT_ORIGIN_PATTERN =
	/<!--\s*cyrus:lark-origin\s+([^>]*?)\s*-->/i;
const BRACKET_ORIGIN_PATTERN =
	/\[lark_origin=([A-Za-z0-9_-]+)(?::(group|p2p))?\]/i;

/**
 * Extract a Lark / Feishu origin marker from a Linear issue description.
 *
 * Supports two formats:
 * 1. Hidden HTML comment (invisible in Linear's rendered Markdown UI):
 *    `<!-- cyrus:lark-origin message_id=om_xxx chat_id=oc_xxx chat_type=group -->`
 * 2. Explicit bracket tag (mirrors `[repo=...]` / `[agent=...]`):
 *    `[lark_origin=om_xxx:group]` or `[lark_origin=om_xxx:p2p]`
 */
export function parseLarkOriginTag(
	description?: string | null,
): LarkOriginRef | null {
	if (!description) {
		return null;
	}

	const htmlMatch = description.match(HTML_COMMENT_ORIGIN_PATTERN);
	if (htmlMatch?.[1]) {
		const attrs = htmlMatch[1];
		const messageId = attrs.match(/\bmessage_id=([A-Za-z0-9_-]+)/)?.[1];
		if (messageId) {
			const chatId = attrs.match(/\bchat_id=([A-Za-z0-9_-]+)/)?.[1];
			const chatType =
				attrs.match(/\bchat_type=([A-Za-z0-9_-]+)/)?.[1] ?? "group";
			return { messageId, chatId, chatType };
		}
	}

	const bracketMatch = description.match(BRACKET_ORIGIN_PATTERN);
	if (bracketMatch?.[1]) {
		return {
			messageId: bracketMatch[1],
			chatType: bracketMatch[2] ?? "group",
		};
	}

	return null;
}

/**
 * Mirrors Linear issue session activities into ONE live-updating CardKit 2.0
 * progress card posted in the originating Lark / Feishu thread or DM.
 *
 * Uses CardKit full-card replacement (`PUT /open-apis/cardkit/v1/cards/:card_id`)
 * rather than `streaming_mode` so long engineering runs (>10 min) never hit
 * Feishu's streaming timeout and can dynamically switch card header colors
 * (`blue` working → `orange` needs input → `green` completed / `red` failed).
 *
 * If `cardkit:card:write` is unavailable, gracefully falls back to posting
 * only high-signal milestones (`response`, `elicitation`, `error`) as static
 * Markdown cards so tool chatter never floods the chat.
 */
export class LarkIssueProgressSink implements IActivitySink {
	public readonly id: string;
	private readonly credentials: LarkCredentials;
	private readonly origin: LarkOriginRef;
	private readonly issue: LarkIssueProgressMetadata;
	private readonly messageService: LarkMessageService;
	private readonly updateIntervalMs: number;
	private readonly logger: ILogger;

	private phase: ProgressPhase = "working";
	private recentSteps: string[] = [];
	private finalBody: string | null = null;
	private cardId: string | null = null;
	private cardKitDisabled = false;
	private sequence = 0;
	private chain: Promise<void> = Promise.resolve();
	private lastFlushedAt = 0;
	private flushTimer: ReturnType<typeof setTimeout> | null = null;
	private dirty = false;

	constructor(options: LarkIssueProgressSinkOptions) {
		this.credentials = options.credentials;
		this.origin = options.origin;
		this.issue = options.issue;
		this.messageService = options.messageService;
		this.updateIntervalMs =
			options.updateIntervalMs ?? DEFAULT_UPDATE_INTERVAL_MS;
		this.logger =
			options.logger ?? createLogger({ component: "LarkIssueProgressSink" });
		this.id = `lark-progress:${options.issue.identifier}:${options.origin.messageId}`;
	}

	async postActivity(
		_sessionId: string,
		activity: AgentActivityContent,
		_options?: ActivityPostOptions,
	): Promise<ActivityPostResult> {
		const raw = activity as {
			type?: string;
			body?: string;
			action?: string;
			parameter?: string;
		};

		let immediate = false;

		switch (raw.type) {
			case "thought": {
				const summary = this.cleanSingleLine(raw.body);
				if (!summary) return {};
				if (this.phase !== "working") {
					this.phase = "working";
					this.finalBody = null;
				}
				this.pushStep(`💭 ${summary}`);
				break;
			}
			case "action": {
				const label = this.formatActionStep(raw.action, raw.parameter);
				if (!label) return {};
				if (this.phase !== "working") {
					this.phase = "working";
					this.finalBody = null;
				}
				this.pushStep(`🔧 ${label}`);
				break;
			}
			case "elicitation": {
				this.phase = "elicitation";
				this.finalBody =
					raw.body?.trim() || "Waiting for your input in Linear.";
				immediate = true;
				break;
			}
			case "response": {
				this.phase = "completed";
				this.finalBody = raw.body?.trim() || "Task completed.";
				immediate = true;
				break;
			}
			case "error": {
				this.phase = "error";
				this.finalBody = raw.body?.trim() || "Session encountered an error.";
				immediate = true;
				break;
			}
			default:
				return {};
		}

		this.dirty = true;

		if (this.cardKitDisabled) {
			if (immediate && this.finalBody) {
				await this.postStaticMilestone();
			}
			return {};
		}

		if (immediate) {
			this.clearFlushTimer();
			await this.enqueueCardSync(true);
		} else {
			this.scheduleCardSync();
		}

		return {};
	}

	async createAgentSession(_issueId: string): Promise<string> {
		throw new Error(
			"LarkIssueProgressSink is an observer sink and does not create Linear sessions",
		);
	}

	private scheduleCardSync(): void {
		const elapsed = Date.now() - this.lastFlushedAt;
		if (
			!this.cardId ||
			(elapsed >= this.updateIntervalMs && !this.flushTimer)
		) {
			void this.enqueueCardSync(false);
			return;
		}
		if (!this.flushTimer) {
			const delay = Math.max(0, this.updateIntervalMs - elapsed);
			this.flushTimer = setTimeout(() => {
				this.flushTimer = null;
				if (this.dirty) {
					void this.enqueueCardSync(false);
				}
			}, delay);
		}
	}

	private enqueueCardSync(isMilestone: boolean): Promise<void> {
		this.chain = this.chain.then(async () => {
			if (!this.dirty && !isMilestone) {
				return;
			}
			if (this.cardKitDisabled) {
				if (isMilestone && this.finalBody) {
					await this.postStaticMilestone();
				}
				return;
			}

			this.dirty = false;
			const cardJson = this.buildProgressCardJson();

			try {
				if (!this.cardId) {
					const cardId = await this.messageService.createCardEntity(
						this.credentials,
						cardJson,
					);
					await this.messageService.replyWithCardEntity({
						credentials: this.credentials,
						messageId: this.origin.messageId,
						cardId,
						replyInThread: this.origin.chatType === "group",
					});
					this.cardId = cardId;
				} else {
					this.sequence += 1;
					await this.messageService.updateCardEntity({
						credentials: this.credentials,
						cardId: this.cardId,
						cardJson,
						sequence: this.sequence,
					});
				}
				this.lastFlushedAt = Date.now();
			} catch (error) {
				if (
					error instanceof LarkApiError &&
					error.code === LARK_PERMISSION_DENIED_CODE
				) {
					this.cardKitDisabled = true;
					this.clearFlushTimer();
					this.logger.warn(
						`Lark CardKit unavailable for Linear progress mirroring (${this.issue.identifier}); falling back to milestone Markdown replies`,
					);
					if (isMilestone && this.finalBody) {
						await this.postStaticMilestone();
					}
					return;
				}
				this.logger.warn(
					`Failed to update Lark progress card for ${this.issue.identifier}: ${error instanceof Error ? error.message : String(error)}`,
				);
				if (isMilestone && !this.cardId && this.finalBody) {
					await this.postStaticMilestone();
				}
			}
		});
		return this.chain;
	}

	private async postStaticMilestone(): Promise<void> {
		const header = `${this.phaseBadge()} **${this.formatIssueHeading()}**`;
		const markdown = `${header}\n\n${this.finalBody ?? ""}`.trim();
		try {
			await this.messageService.replyWithMarkdown({
				credentials: this.credentials,
				messageId: this.origin.messageId,
				markdown,
				replyInThread: this.origin.chatType === "group",
			});
		} catch (error) {
			this.logger.warn(
				`Failed to post Lark milestone reply for ${this.issue.identifier}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private buildProgressCardJson(): string {
		const { template, statusLabel } = this.headerStyle();
		const heading = this.formatIssueHeading();
		const sections: string[] = [];

		if (this.issue.repositoryName) {
			sections.push(`**Issue**: ${heading} · \`${this.issue.repositoryName}\``);
		} else {
			sections.push(`**Issue**: ${heading}`);
		}

		if (this.finalBody) {
			sections.push(this.finalBody);
		}

		if (this.recentSteps.length > 0 && this.phase === "working") {
			sections.push(
				`**Progress**\n${this.recentSteps.map((s) => `- ${s}`).join("\n")}`,
			);
		} else if (this.recentSteps.length > 0 && !this.finalBody) {
			sections.push(this.recentSteps.map((s) => `- ${s}`).join("\n"));
		}

		const bodyMarkdown = truncateCardMarkdown(sections.join("\n\n"));
		const summaryText = buildCardSummary(
			`${this.issue.identifier} (${statusLabel}): ${this.finalBody ?? this.recentSteps[this.recentSteps.length - 1] ?? statusLabel}`,
		);

		return JSON.stringify({
			schema: "2.0",
			config: {
				update_multi: true,
				width_mode: "fill",
				summary: {
					content: summaryText,
				},
			},
			header: {
				template,
				title: {
					tag: "plain_text",
					content: `${this.issue.identifier} · ${statusLabel}`,
				},
			},
			body: {
				elements: [
					{
						tag: "markdown",
						content: bodyMarkdown,
					},
				],
			},
		});
	}

	private headerStyle(): { template: string; statusLabel: string } {
		switch (this.phase) {
			case "completed":
				return { template: "green", statusLabel: "Completed" };
			case "elicitation":
				return { template: "orange", statusLabel: "Needs Input" };
			case "error":
				return { template: "red", statusLabel: "Error" };
			default:
				return { template: "blue", statusLabel: "In Progress" };
		}
	}

	private phaseBadge(): string {
		switch (this.phase) {
			case "completed":
				return "✅";
			case "elicitation":
				return "💬";
			case "error":
				return "❌";
			default:
				return "🔄";
		}
	}

	private formatIssueHeading(): string {
		const label = this.issue.title
			? `${this.issue.identifier} ${this.issue.title}`
			: this.issue.identifier;
		return this.issue.url ? `[${label}](${this.issue.url})` : label;
	}

	private pushStep(step: string): void {
		if (this.recentSteps[this.recentSteps.length - 1] === step) {
			return;
		}
		this.recentSteps.push(step);
		if (this.recentSteps.length > MAX_RECENT_STEPS) {
			this.recentSteps.shift();
		}
	}

	private formatActionStep(action?: string, parameter?: string): string | null {
		const name = action?.trim();
		if (!name) return null;
		const param = this.cleanSingleLine(parameter, 80);
		return param ? `\`${name}\` ${param}` : `\`${name}\``;
	}

	private cleanSingleLine(
		value?: string,
		maxLen = MAX_STEP_TEXT_LENGTH,
	): string {
		if (!value) return "";
		const collapsed = value.replace(/\s+/g, " ").trim();
		if (!collapsed) return "";
		if (collapsed.length <= maxLen) return collapsed;
		return `${collapsed.slice(0, maxLen - 1)}…`;
	}

	private clearFlushTimer(): void {
		if (this.flushTimer) {
			clearTimeout(this.flushTimer);
			this.flushTimer = null;
		}
	}
}
