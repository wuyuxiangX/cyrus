/**
 * Activity sinks for posting agent session activities to various platforms.
 *
 * @module sinks
 */

export { CompositeActivitySink } from "./CompositeActivitySink.js";
export type {
	ActivityPostOptions,
	ActivityPostResult,
	ActivitySignal,
	IActivitySink,
} from "./IActivitySink.js";
export {
	type LarkIssueProgressMetadata,
	LarkIssueProgressSink,
	type LarkIssueProgressSinkOptions,
	type LarkOriginRef,
	parseLarkOriginTag,
} from "./LarkIssueProgressSink.js";
export { LinearActivitySink } from "./LinearActivitySink.js";
export { NoopActivitySink } from "./NoopActivitySink.js";
