import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxToolCall,
	type Message,
	type ToolCall,
} from "@earendil-works/pi-ai";
import type { ConversationId, EntryId, EntryRecord, SnapshotEvent } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { DurableEventAdapter, type DurableSessionEvent } from "../../src/core/durable/events.ts";
import { toJsonEvent } from "../../src/modes/json-event.ts";

function entry(id: number, kind: string, message: Message): EntryRecord {
	return { id: id as EntryId, conversationId: 0 as ConversationId, kind, model: [message] };
}

function snapshot(fields: Partial<SnapshotEvent>): SnapshotEvent {
	return {
		type: "snapshot",
		entries: [],
		tools: [],
		compactions: [],
		inbox: [],
		agent: {},
		usage: { models: {}, tools: {} },
		...fields,
	};
}

function adapterWith(missed: EntryRecord[]): { adapter: DurableEventAdapter; events: DurableSessionEvent[] } {
	const events: DurableSessionEvent[] = [];
	const adapter = new DurableEventAdapter({
		emit: async (event) => {
			events.push(event);
		},
		readInbox: async () => ({ items: [] }),
		readCompactionRecords: async () => [],
		readTaskOutcome: async () => undefined,
		entriesAfter: async (id) => missed.filter((each) => each.id > id),
		maxRetries: () => 3,
		retryDelayMs: (attempt) => 2 ** (attempt - 1),
		now: () => 0,
		report: (error) => {
			throw error;
		},
	});
	return { adapter, events };
}

describe("DurableEventAdapter snapshot catch-up", () => {
	it("preserves argument replacements and field paths across the JSON/RPC boundary", async () => {
		const { adapter, events } = adapterWith([]);
		const partial = fauxAssistantMessage([
			fauxToolCall("write", { path: "G:", content: "# Arch" }, { id: "write-1" }),
		]);
		await adapter.handle([{ type: "message_start", message: partial }]);
		await adapter.handle([
			{
				type: "message_update",
				usage: partial.usage,
				changes: [
					{ type: "toolcall_delta", contentIndex: 0, path: ["path"], delta: "/project/ARD.md" },
					{ type: "toolcall_delta", contentIndex: 0, path: ["content"], delta: "\nfirst\nsecond\n" },
				],
			},
		]);
		const updates = events
			.map((event) => toJsonEvent(event))
			.flatMap((event) =>
				event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_delta"
					? [event.assistantMessageEvent]
					: [],
			);
		expect(updates[0]).toMatchObject({ arguments: { path: "G:", content: "# Arch" } });
		expect(updates[1]).toMatchObject({ argumentPath: ["path"], delta: "/project/ARD.md" });
		expect(updates[2]).toMatchObject({ argumentPath: ["content"], delta: "\nfirst\nsecond\n" });
		expect(updates.every((update) => !("partial" in update))).toBe(true);
		const replacement = fauxAssistantMessage([
			fauxToolCall("write", { path: "G:/project/ARD.md", content: "# Replaced" }, { id: "write-1" }),
		]);
		await adapter.handle([
			{ type: "message_update", usage: partial.usage, changes: [{ type: "message", message: replacement }] },
		]);
		const reset = events
			.map((event) => toJsonEvent(event))
			.findLast((event) => event.type === "message_update" && event.assistantMessageEvent.type === "start");
		expect(reset?.type === "message_update" && reset.assistantMessageEvent).toMatchObject({
			type: "start",
			message: replacement,
		});
	});
	it("emits the ends a delivery overflow skipped, then closes the turn and run", async () => {
		const user = entry(1, "pi.user", { role: "user", content: "go", timestamp: 1 });
		const call = fauxAssistantMessage([fauxToolCall("probe", {}, { id: "call-1" })], { stopReason: "toolUse" });
		const assistant = entry(2, "pi.assistant", call);
		const result = entry(3, "pi.tool-result", {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "probe",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 3,
		});
		const answer = entry(4, "pi.assistant", fauxAssistantMessage("done"));
		const { adapter, events } = adapterWith([user, assistant, result, answer]);
		// Attached mid-run, after the input; the tool was already running.
		adapter.attach(
			snapshot({
				entries: [user],
				run: { inputs: [] },
				tools: [{ callId: "call-1", name: "probe", status: "running" }],
			}),
		);

		await adapter.handle([snapshot({ entries: [user, assistant, result, answer] })]);

		const shape = events.map((event) =>
			event.type === "message_end" || event.type === "message_start"
				? `${event.type}:${event.message.role}`
				: event.type,
		);
		expect(shape).toEqual([
			// toolcall_start and toolcall_end; empty arguments have no delta.
			"message_start:assistant",
			"message_update",
			"message_update",
			"message_end:assistant",
			"tool_execution_end",
			"message_start:toolResult",
			"message_end:toolResult",
			"message_start:assistant",
			"message_update",
			"message_update",
			"message_update",
			"message_end:assistant",
			"turn_end",
			"agent_end",
			"agent_settled",
			"queue_update",
		]);
		const end = events.find((event) => event.type === "agent_end");
		expect(end?.type === "agent_end" ? end.messages.map((message) => message.role) : []).toEqual([
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(adapter.running).toBe(false);
		expect(adapter.lastEntryId).toBe(4);
	});

	it("starts a run it missed and continues the in-flight partial", async () => {
		const { adapter, events } = adapterWith([entry(1, "pi.user", { role: "user", content: "go", timestamp: 1 })]);
		adapter.attach(snapshot({}));
		const partial: AssistantMessage = fauxAssistantMessage("partial text");

		await adapter.handle([snapshot({ run: { inputs: [] }, generation: { attempt: 1, message: partial } })]);

		expect(events.map((event) => event.type)).toEqual([
			"agent_start",
			"turn_start",
			"message_start",
			"message_end",
			"message_start",
			"message_update",
			"message_update",
			"queue_update",
		]);
		expect(adapter.running).toBe(true);
	});
});

describe("DurableEventAdapter partial snapshots", () => {
	type Update = Extract<DurableSessionEvent, { type: "message_update" }>;
	const contentOf = (event: Update) => (event.message as AssistantMessage).content;

	it("gives every update its own message and partial, unchanged by later deltas or by listeners", async () => {
		const { adapter, events } = adapterWith([]);
		const partial = fauxAssistantMessage([
			{ type: "text", text: "" },
			fauxToolCall("write", { path: "a.txt", content: "" }, { id: "write-1" }),
		]);
		await adapter.handle([{ type: "message_start", message: partial }]);
		const delta = async (change: Update["assistantMessageEvent"] | object) =>
			adapter.handle([{ type: "message_update", usage: partial.usage, changes: [change as never] }]);
		await delta({ type: "text_delta", contentIndex: 0, delta: "Hello" });
		await delta({ type: "toolcall_delta", contentIndex: 1, path: ["content"], delta: "first" });
		const updates = events.filter((event): event is Update => event.type === "message_update");
		const textUpdate = updates.find((event) => event.assistantMessageEvent.type === "text_delta")!;
		const argsUpdate = updates.findLast((event) => event.assistantMessageEvent.type === "toolcall_delta")!;
		const textBlock = contentOf(textUpdate)[0] as { text: string };
		expect(textBlock.text).toBe("Hello");

		// A listener changes one side of an event: the other side and the adapter's own message stay as they were.
		textBlock.text = "changed by a listener";
		(contentOf(argsUpdate)[1] as ToolCall).arguments.content = "mutated";
		expect((textUpdate.assistantMessageEvent as { partial: AssistantMessage }).partial.content[0]).toMatchObject({
			text: "Hello",
		});
		await delta({ type: "text_delta", contentIndex: 0, delta: " world" });
		await delta({ type: "toolcall_delta", contentIndex: 1, path: ["content"], delta: " second" });
		const last = events.findLast((event): event is Update => event.type === "message_update")!;
		expect(contentOf(last)[0]).toMatchObject({ text: "Hello world" });
		expect(contentOf(last)[1]).toMatchObject({ arguments: { path: "a.txt", content: "first second" } });
		expect(contentOf(last)).not.toBe((last.assistantMessageEvent as { partial: AssistantMessage }).partial.content);
		// Earlier events keep their content.
		expect((argsUpdate.assistantMessageEvent as { partial: AssistantMessage }).partial.content[1]).toMatchObject({
			arguments: { content: "first" },
		});
	});
});
