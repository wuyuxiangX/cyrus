import type { AgentActivityContent, ILogger } from "cyrus-core";
import { createLogger } from "cyrus-core";
import type {
	ActivityPostOptions,
	ActivityPostResult,
	IActivitySink,
} from "./IActivitySink.js";

/**
 * Activity sink that fans out `postActivity` calls to a primary sink
 * (e.g. `LinearActivitySink`) plus one or more secondary observer sinks
 * (e.g. `LarkIssueProgressSink`).
 *
 * The primary sink is always authoritative: its result is returned directly,
 * and errors thrown by observer sinks are logged and swallowed so mirroring
 * can never disrupt Linear activity delivery.
 */
export class CompositeActivitySink implements IActivitySink {
	public readonly id: string;
	private readonly primary: IActivitySink;
	private readonly observers: IActivitySink[];
	private readonly logger: ILogger;

	constructor(
		primary: IActivitySink,
		observers: IActivitySink[],
		logger?: ILogger,
	) {
		this.primary = primary;
		this.observers = observers;
		this.id = primary.id;
		this.logger =
			logger ?? createLogger({ component: "CompositeActivitySink" });
	}

	async postActivity(
		sessionId: string,
		activity: AgentActivityContent,
		options?: ActivityPostOptions,
	): Promise<ActivityPostResult> {
		const result = await this.primary.postActivity(
			sessionId,
			activity,
			options,
		);

		for (const observer of this.observers) {
			observer.postActivity(sessionId, activity, options).catch((error) => {
				this.logger.warn(
					`Observer activity sink "${observer.id}" failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			});
		}

		return result;
	}

	async createAgentSession(issueId: string): Promise<string> {
		return this.primary.createAgentSession(issueId);
	}
}
