/**
 * rpiv-todo state, read-only.
 *
 * The extension never writes todo state and never imports rpiv-todo. It reads
 * the two shapes a todo tool persists on the session branch:
 *
 *   1. `custom` entries with `customType: "rpiv-todo-state"` — the authoritative
 *      snapshot written by every mutation (state/replay.ts upstream).
 *   2. a `todo` toolResult carrying `details.tasks` — the fallback, used when the
 *      custom entry shape is absent or unrecognised.
 *
 * Both are extension-authored session data, which pi does not send to the LLM
 * (that is exactly the gap this extension closes).
 *
 * Everything here fails soft: a malformed branch degrades to "no list" rather
 * than throwing inside a turn boundary.
 */

import { isDeepStrictEqual } from "node:util";

export interface Task {
	id: number;
	subject: string;
	status: string;
	activeForm?: string;
	goalId?: number;
	/** Internal: the id was derived from the array position, not supplied by the payload. */
	syntheticId?: true;
}

export interface Snapshot {
	/** Absent for standalone work. */
	activeGoalId?: number;
	/** Do not nudge a goal-aware task manager that cannot restore this scope. */
	invalidGoalScope?: true;
	/** Non-deleted tasks in the current scope, in list order. */
	tasks: Task[];
	/** Tasks that are not `completed` or `deleted`. */
	open: Task[];
	/** `id:status` joined, prefixed by the active goal even when it has no tasks. */
	signature: string;
	/** Id of the newest human message on the branch; never empty once seen. */
	anchor: string;
}

export const EMPTY_SNAPSHOT: Snapshot = { tasks: [], open: [], signature: "", anchor: "" };

const TODO_CUSTOM_TYPE = "rpiv-todo-state";
const TODO_TOOL_NAME = "todo";
const CLOSED_STATUSES = new Set(["completed", "deleted"]);

function isGoalId(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// Mirror the goal writer's scope invariants. No subject, criterion or evidence
// leaves this reader. A malformed scope cannot safely fall back to standalone.
function goalScope(goals: unknown, original: readonly any[], results: Record<string, unknown>[]) {
	const invalid = { invalidGoalScope: true as const, activeGoalId: undefined };
	const nonempty = (value: unknown) => typeof value === "string" && !!value.trim();
	if (!Array.isArray(goals)) return invalid;
	const owners = new Map<number, string>();
	let activeGoalId: number | undefined;
	for (const g of goals) {
		if (!isGoalId(g?.id) || owners.has(g.id) || !nonempty(g.subject)
			|| !Array.isArray(g.acceptanceCriteria) || !g.acceptanceCriteria.length || !g.acceptanceCriteria.every(nonempty)
			|| !["active", "paused", "blocked", "completed", "cancelled"].includes(g.status)
			|| [g.description, g.reason, g.progress, g.evidence].some(v => v !== undefined && typeof v !== "string")
			|| (g.status === "completed" && !nonempty(g.evidence))
			|| (["blocked", "cancelled"].includes(g.status) && !nonempty(g.reason))) return invalid;
		if (g.status === "active") {
			if (activeGoalId !== undefined) return invalid;
			activeGoalId = g.id;
		}
		owners.set(g.id, g.status);
	}
	const validLinks = (tasks: readonly any[]) => {
		const byId = new Map(tasks.map(t => [t?.id, t]));
		if (byId.size !== tasks.length) return false;
		return tasks.every(t => isGoalId(t?.id) && typeof t.subject === "string"
			&& ["pending", "in_progress", "completed", "deleted"].includes(t.status)
			&& [t.description, t.activeForm, t.owner].every(v => v === undefined || typeof v === "string")
			&& (t.goalId === undefined || (owners.has(t.goalId)
				&& (owners.get(t.goalId) !== "completed" || CLOSED_STATUSES.has(t.status))))
			&& (t.blockedBy === undefined || (Array.isArray(t.blockedBy) && t.blockedBy.every((id: number) => {
				const dependency = byId.get(id);
				return dependency && id !== t.id && dependency.status !== "deleted" && dependency.goalId === t.goalId;
			}))));
	};
	if (!validLinks(original)) return invalid;
	// Replay oldest first. A task introduced by one result must keep its goal
	// even if a later result changes its status or removes its membership.
	let previous = original;
	const standalone = new Set<number>();
	for (let i = results.length - 1; i >= 0; i--) {
		const result = results[i];
		if (result.recoverId !== undefined || result.forkMask === true) return invalid;
		for (const task of previous) if (task.goalId === undefined) standalone.add(task.id);
		if (result.goals !== undefined && !isDeepStrictEqual(result.goals, goals)) return invalid;
		if (!Array.isArray(result.tasks) || !validLinks(result.tasks)) return invalid;
		if (result.tasks.some(t => t.goalId !== undefined && standalone.has(t.id))) return invalid;
		const next = new Map(result.tasks.map(t => [t.id, t.goalId]));
		if (previous.some(t => next.get(t.id) !== t.goalId)) return invalid;
		previous = result.tasks;
	}
	return { activeGoalId, invalidGoalScope: undefined };
}

/**
 * Normalise one task. A missing or unusable id falls back to the array index so
 * a single bad field cannot silently shrink the list toward "clear".
 */
export function normalizeTask(value: unknown, index = 0): Task | undefined {
	// An array is a wrapper the reader does not understand, not a task: keeping it
	// would produce a phantom "open" task that never lets the loop report the list
	// clear.
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;

	// Only a string can need conversion — `Number(...)` on anything else is the only
	// place this file could throw.
	const numeric = typeof record.id === "number" ? record.id : typeof record.id === "string" ? Number(record.id) : Number.NaN;
	const usableId = typeof record.id === "number" || (typeof record.id === "string" && record.id.trim() !== "");
	const id = usableId && Number.isInteger(numeric) && numeric >= 0 ? numeric : index;

	const subject =
		typeof record.subject === "string"
			? record.subject
			: typeof record.content === "string"
				? record.content
				: "";

	// Fail-open (see isOpen) makes status matching load-bearing, so normalise it:
	// "Completed " from another tool must not read as open forever.
	const status = typeof record.status === "string" ? record.status.trim().toLowerCase() : "pending";

	// A record with neither a label nor a status is not a task; keeping it would make
	// the list permanently "open" on a phantom entry.
	if (subject === "" && typeof record.status !== "string") return undefined;

	// A malformed link must not turn goal work into standalone work.
	if (record.goalId !== undefined && !isGoalId(record.goalId)) return undefined;
	const task: Task = {
		id,
		subject,
		status,
		...(record.goalId !== undefined ? { goalId: record.goalId } : {}),
		...(typeof record.activeForm === "string" ? { activeForm: record.activeForm } : {}),
	};
	if (!(usableId && Number.isInteger(numeric) && numeric >= 0)) task.syntheticId = true;
	return task;
}

/**
 * Open means "not finished". An allow-list would fail closed: a status the
 * todo tool adds or renames later (`blocked`, a localised value) would vanish
 * from the injected block and the loop would report the list clear with work
 * still outstanding.
 */
export function isOpen(task: Task): boolean {
	return !CLOSED_STATUSES.has(task.status);
}

/**
 * Give every task a distinct id without ever renumbering one the payload supplied.
 *
 * A real id is what the model must use to update the task, so it is reserved first;
 * only synthetic ids (derived from the array position) and duplicates of a real id are
 * moved to a free number above the reserved set.
 */
function withUniqueIds(tasks: readonly Task[]): Task[] {
	const reserved = new Set<number>();
	for (const task of tasks) if (task.syntheticId !== true) reserved.add(task.id);

	const used = new Set<number>();
	let next = 1;
	const freeId = (): number => {
		while (reserved.has(next) || used.has(next)) next += 1;
		used.add(next);
		return next;
	};

	return tasks.map((task) => {
		if (task.syntheticId !== true && !used.has(task.id)) {
			used.add(task.id);
			return task;
		}
		const { syntheticId: _synthetic, ...rest } = task;
		return { ...rest, id: freeId() };
	});
}

export function snapshotFrom(tasks: readonly Task[], anchor = "", activeGoalId?: number): Snapshot {
	const kept = withUniqueIds(tasks.filter((task) => task.goalId === activeGoalId && task.status !== "deleted"));
	const scope = activeGoalId === undefined ? "" : `goal:${activeGoalId};`;
	return {
		...(activeGoalId !== undefined ? { activeGoalId } : {}),
		tasks: kept,
		open: kept.filter(isOpen),
		signature: scope + kept.map((task) => `${task.id}:${task.status}`).join(","),
		anchor,
	};
}

/** A human message anchor: never empty, so the "no anchor yet" sentinel stays unambiguous. */
function anchorFromEntry(entry: Record<string, unknown>, index: number): string | undefined {
	if (entry.type !== "message") return undefined;
	const message = entry.message as Record<string, unknown> | undefined;
	if (message?.role !== "user") return undefined;
	// If pi ever materialises a custom_message as a plain user message, our own
	// marker must not become the anchor: it changes every round and would reset
	// the budget on every continuation.
	if (typeof message.customType === "string") return undefined;
	const id = entry.id;
	return typeof id === "string" && id !== "" ? id : `#${index}`;
}

/**
 * Read the latest snapshot from a branch, newest entry first.
 *
 * Both shapes are located by their position, and the newer one wins: preference
 * by type alone would serve a stale list forever if the todo tool stopped
 * writing custom entries partway through a session. Only the latest valid custom
 * entry supplies goal scope; a newer task-only tool result cannot erase it.
 */
export function readSnapshot(entries: readonly unknown[]): Snapshot {
	let tasks: unknown[] | undefined;
	let activeGoalId: number | undefined;
	const results: Record<string, unknown>[] = [];
	let goalEnvelope = false;
	let malformedNewer = false;
	const badOwner = (id: unknown) => id !== undefined && (typeof id !== "string" || !id.trim());
	let foundCustom = false;
	let invalidGoalScope = false;
	let anchor = "";

	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (typeof entry !== "object" || entry === null) continue;
		const record = entry as Record<string, unknown>;

		if (anchor === "") {
			const found = anchorFromEntry(record, index);
			if (found !== undefined) anchor = found;
		}

		if (!foundCustom && record.type === "custom" && record.customType === TODO_CUSTOM_TYPE) {
			const data = record.data as Record<string, unknown> | undefined;
			if (Array.isArray(data?.tasks)) {
				tasks ??= data.tasks;
				if (data.goals !== undefined) {
					goalEnvelope = true;
					const scope = goalScope(data.goals, data.tasks, results);
					activeGoalId = scope.activeGoalId;
					invalidGoalScope ||= !!scope.invalidGoalScope || malformedNewer || badOwner(data.sessionId)
						|| data.recoverId !== undefined || data.forkMask === true;
				}
				foundCustom = true;
			} else {
				// Keep the legacy fallback, but never verify stale goals that the writer refuses to open.
				malformedNewer = true;
				if (data?.goals !== undefined) invalidGoalScope = true;
			}
		} else if (!foundCustom && record.type === "message") {
			const message = record.message as Record<string, unknown> | undefined;
			if (message?.role === "toolResult" && message.toolName === TODO_TOOL_NAME) {
				const details = message.details as Record<string, unknown> | undefined;
				if (Array.isArray(details?.tasks)) {
					tasks ??= details.tasks;
					results.push(details);
					malformedNewer ||= badOwner(details.sessionId);
				} else if (["tasks", "nextId", "sessionId", "goals", "nextGoalId"].some(key => Object.hasOwn(details ?? {}, key))) {
					malformedNewer = true;
					if (details?.goals !== undefined) invalidGoalScope = true;
				}
			}
		}

		if (foundCustom && anchor !== "") break;
	}

	if (!goalEnvelope) {
		// Legacy lists have no goal ownership. A result cannot establish it alone.
		const linked = (task: any) => task?.goalId !== undefined;
		invalidGoalScope ||= !!tasks?.some(linked) || results.some(result =>
			(result.goals !== undefined && (!Array.isArray(result.goals) || result.goals.length > 0))
			|| (Array.isArray(result.tasks) && result.tasks.some(linked)));
	}
	const normalized = (tasks ?? []).map(normalizeTask).filter((task): task is Task => task !== undefined);
	const snapshot = snapshotFrom(normalized, anchor, activeGoalId);
	if (invalidGoalScope) snapshot.invalidGoalScope = true;
	return snapshot;
}
