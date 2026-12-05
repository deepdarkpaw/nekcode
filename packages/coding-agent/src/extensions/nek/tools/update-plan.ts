import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import { openObject } from "@earendil-works/pi-ai/utils/schema-builders";
import { opt, type Static, str } from "@earendil-works/pi-schema";
import type { ExtensionContext, ToolDefinition } from "../../../core/extensions/types.ts";
import { generateDiffString } from "../../../core/tools/edit-diff.ts";
import { parseFrontmatter } from "../../../utils/frontmatter.ts";
import { UPDATE_PLAN } from "../prompts/tool-descriptions.ts";
import { findPlanById, isPlanTodo, UPDATE_PLAN_TOOL_NAME } from "../state/session-state.ts";
import type { Mode, PlanData, PlanRecord } from "../types.ts";
import { formatPlanDocument, updatePlanRenderers } from "../ui/renderers.ts";

const updatePlanSchema = openObject({
	plan_id: opt(str({ description: "Stable id of the plan to update. Omit this field to update the active plan." })),
	explanation: opt(str({ description: "One sentence explaining what changed in this plan revision" })),
});

/** Validated update_plan arguments. */
export type UpdatePlanToolInput = Static<typeof updatePlanSchema>;

/** update_plan details add the generated document diff to the replayable plan snapshot. */
interface UpdatePlanDetails extends PlanData {
	diff: string;
}

/** Access to plan mode, saved snapshots, and the shared plan lifecycle callback. */
export interface UpdatePlanToolOptions {
	getMode(): Mode;
	getPlans(): readonly PlanData[];
	getActivePlanId(): string | undefined;
	setPlan(plan: PlanRecord, markdown: string, ctx: ExtensionContext): void;
}

type PlanFrontmatter = Record<string, unknown>;
type PlanTodo = PlanRecord["todos"][number];

function readTodos(frontmatter: PlanFrontmatter): PlanTodo[] {
	if (frontmatter.todos === undefined) return [];
	if (!Array.isArray(frontmatter.todos) || !frontmatter.todos.every(isPlanTodo)) {
		throw new Error(
			"The plan frontmatter todos must be an array of objects with string id and content. Fix todos before calling update_plan.",
		);
	}
	return frontmatter.todos.map((todo) => ({ id: todo.id, content: todo.content }));
}

function nextPlanRecord(
	current: PlanRecord,
	overview: string,
	todos: PlanTodo[],
	oldDocument: string,
	newDocument: string,
): PlanRecord {
	return {
		...current,
		revision: oldDocument === newDocument ? current.revision : current.revision + 1,
		overview,
		todos,
	};
}

function targetPlan(options: UpdatePlanToolOptions, planIdArgument: string | undefined): PlanData {
	if (planIdArgument !== undefined && !planIdArgument.trim()) {
		throw new Error("plan_id must not be empty. Omit plan_id to update the active plan.");
	}
	const id = planIdArgument ?? options.getActivePlanId();
	if (!id) throw new Error("No active plan. Call create_plan first or select one with /plans.");
	const snapshot = findPlanById(options.getPlans(), id);
	if (!snapshot) throw new Error(`Unknown plan_id "${id}". Choose an id from the saved plans list.`);
	return snapshot;
}

/** Submit the selected plan file after the model has made exact incremental edits with read and edit. */
export function createUpdatePlanToolDefinition(
	options: UpdatePlanToolOptions,
): ToolDefinition<typeof updatePlanSchema, UpdatePlanDetails> {
	return {
		name: UPDATE_PLAN_TOOL_NAME,
		label: "Plan update",
		promptSnippet: "Plan mode: submit an edited plan file for user review",
		description: UPDATE_PLAN,
		parameters: updatePlanSchema,
		executionMode: "sequential",
		async execute(_toolCallId, params: UpdatePlanToolInput, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			if (options.getMode() !== "plan") throw new Error("update_plan is only available in plan mode.");
			const target = targetPlan(options, params.plan_id);
			const current = target.plan;

			const source = await readFile(current.path, "utf8");
			signal?.throwIfAborted();
			// The revision is computed from the snapshot read before the file: it must still be the saved one.
			const latest = options.getPlans().find((item) => item.plan.path === current.path);
			if (latest?.plan.revision !== current.revision) {
				throw new Error("The plan changed while update_plan read it. Call update_plan again.");
			}
			const parsed = parseFrontmatter(source);
			if (typeof parsed.frontmatter.overview !== "string") {
				throw new Error(
					"The plan frontmatter overview must be a string. Fix overview in the plan file before calling update_plan.",
				);
			}
			const todos = readTodos(parsed.frontmatter);
			const markdown = parsed.body.trim();
			if (!markdown)
				throw new Error("The plan body must not be empty. Add plan content before calling update_plan.");

			const oldDocument = formatPlanDocument({ plan: current, markdown: target.markdown });
			const newDocument = formatPlanDocument({
				plan: { ...current, overview: parsed.frontmatter.overview, todos },
				markdown,
			});
			const record = nextPlanRecord(current, parsed.frontmatter.overview, todos, oldDocument, newDocument);
			const diff = generateDiffString(oldDocument, newDocument).diff;
			options.setPlan(record, markdown, ctx);

			const shownPath = relative(ctx.cwd, record.path).replaceAll("\\", "/");
			const resultText = [
				diff || "No changes to the plan.",
				`Plan saved to ${shownPath} (revision ${record.revision}). Review the plan before implementation.`,
			].join("\n\n");
			return {
				content: [{ type: "text", text: resultText }],
				details: { plan: record, markdown, diff },
				terminate: true,
			};
		},
		...updatePlanRenderers,
	};
}
