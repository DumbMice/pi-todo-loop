import assert from "node:assert/strict";
import { test } from "node:test";
import { readSnapshot, snapshotFrom, normalizeTask, EMPTY_SNAPSHOT } from "../src/state.ts";

const customEntry = (tasks: unknown[], id = "e-todo") => ({
	type: "custom",
	customType: "rpiv-todo-state",
	id,
	data: { action: "create", tasks, nextId: tasks.length + 1 },
});

const messageEntry = (role: string, extra: Record<string, unknown> = {}, id = `e-${role}`) => ({
	type: "message",
	id,
	message: { role, ...extra },
});

test("reads the newest rpiv-todo custom entry", () => {
	const branch = [
		messageEntry("user"),
		customEntry([{ id: 1, subject: "a", status: "pending" }], "old"),
		customEntry([{ id: 1, subject: "a", status: "completed" }], "new"),
	];
	const snapshot = readSnapshot(branch);
	assert.equal(snapshot.tasks.length, 1);
	assert.equal(snapshot.tasks[0].status, "completed");
	assert.equal(snapshot.open.length, 0);
});

const goalEntry = (goals: unknown, tasks: unknown[] = []) => ({
	...customEntry(tasks),
	data: { sessionId: "s", tasks, nextId: 5, goals, nextGoalId: 3 },
});

test("only standalone tasks count without an active goal", () => {
	const tasks = [
		{ id: 1, subject: "a", status: "completed", goalId: 2 },
		{ id: 2, subject: "b", status: "pending" },
	];
	for (const status of ["paused", "blocked", "completed", "cancelled"]) {
		const goals = [{ id: 2, status, subject: "ship", acceptanceCriteria: ["pass"], reason: "waiting", evidence: "tested" }];
		const snapshot = readSnapshot([goalEntry(goals, tasks)]);
		assert.equal(snapshot.invalidGoalScope, undefined);
		assert.equal(snapshot.activeGoalId, undefined);
		assert.equal(snapshot.signature, "2:pending");
		assert.deepEqual(snapshot.open.map((task) => task.id), [2]);
	}
});

test("only the active goal counts and switching empty goals changes the signature", () => {
	const active = { id: 2, subject: "ship", status: "active", acceptanceCriteria: ["pass"] };
	const snapshot = readSnapshot([goalEntry([{ ...active, id: 1, status: "paused" }, active], [
		{ id: 1, subject: "a", status: "pending" }, { id: 2, subject: "b", status: "pending", goalId: 1 },
		{ id: 3, subject: "c", status: "deleted", goalId: 2 }, { id: 4, subject: "d", status: "completed", goalId: 2 },
	])]);
	assert.equal(snapshot.activeGoalId, 2);
	assert.deepEqual(snapshot.tasks.map((task) => task.id), [4]);
	assert.equal(snapshot.open.length, 0);
	const empty = readSnapshot([goalEntry([active])]);
	assert.notEqual(empty.signature, "");
	assert.notEqual(empty.signature, readSnapshot([goalEntry([{ ...active, id: 1 }])]).signature);
});

test("a newer todo result updates tasks without losing the latest custom goal scope", () => {
	const goal = { id: 2, status: "active", subject: "ship", acceptanceCriteria: ["pass"] };
	const active = goalEntry([goal]);
	const result = messageEntry("toolResult", {
		toolName: "todo", details: { tasks: [{ id: 1, subject: "a", status: "pending", goalId: 2 }, { id: 2, subject: "b", status: "pending" }] },
	});
	const snapshot = readSnapshot([active, messageEntry("user"), result]);
	assert.equal(snapshot.anchor, "e-user");
	assert.equal(snapshot.invalidGoalScope, undefined);
	assert.deepEqual(snapshot.open.map((task) => task.id), [1]);
	const malformed = { ...active, data: { ...active.data, tasks: null } };
	assert.equal(readSnapshot([active, malformed]).invalidGoalScope, true);
	for (const details of [{ tasks: null }, { nextId: 2 }, { tasks: [], sessionId: "" }]) {
		const bad = messageEntry("toolResult", { toolName: "todo", details });
		assert.equal(readSnapshot([active, bad]).invalidGoalScope, true);
	}
	const linked = goalEntry([goal], [{ id: 1, subject: "a", status: "pending", goalId: 2 }]);
	assert.equal(readSnapshot([result]).invalidGoalScope, true, "a result cannot establish ownership alone");
	const lost = messageEntry("toolResult", { toolName: "todo", details: { tasks: [{ id: 1, subject: "a", status: "pending" }] } });
	assert.equal(readSnapshot([active, result, lost]).invalidGoalScope, true, "membership added in an intervening result");
	const omitted = messageEntry("toolResult", { toolName: "todo", details: { tasks: [] } });
	assert.equal(readSnapshot([active, lost, omitted, result]).invalidGoalScope, true, "omission cannot reset ownership");
	for (const mask of [{ recoverId: "missing" }, { forkMask: true }]) {
		assert.equal(readSnapshot([{ ...active, data: { ...active.data, ...mask } }]).invalidGoalScope, true);
	}
	assert.equal(readSnapshot([active, result, result]).invalidGoalScope, undefined);
	assert.equal(readSnapshot([active, { ...result, message: { role: "toolResult", toolName: "todo", details: { action: "list" } } }]).activeGoalId, 2);
	assert.equal(readSnapshot([{ ...active, data: { ...active.data, sessionId: "" } }]).invalidGoalScope, true);
	for (const tasks of [[], [{ id: 1, subject: "a", status: "pending" }], [{ id: 1, subject: "a", status: "pending", goalId: 3 }]]) {
		const changed = messageEntry("toolResult", { toolName: "todo", details: { tasks } });
		assert.equal(readSnapshot([linked, changed]).invalidGoalScope, true);
	}
	for (const newer of [goalEntry([{ ...goal, status: "completed", evidence: "tested" }]), customEntry([])]) {
		const inconsistent = readSnapshot([active, newer, result]);
		assert.equal(inconsistent.invalidGoalScope, true);
		assert.equal(inconsistent.activeGoalId, undefined);
	}
});

test("falls back to todo toolResult details", () => {
	const branch = [
		messageEntry("user"),
		messageEntry("toolResult", {
			toolName: "todo",
			details: { tasks: [{ id: 7, subject: "from tool", status: "in_progress" }] },
		}),
	];
	const snapshot = readSnapshot(branch);
	assert.deepEqual(
		snapshot.open.map((t) => t.id),
		[7],
	);
});

test("prefers the custom entry over the toolResult fallback", () => {
	const branch = [
		messageEntry("toolResult", {
			toolName: "todo",
			details: { tasks: [{ id: 1, subject: "stale", status: "pending" }] },
		}),
		customEntry([{ id: 2, subject: "fresh", status: "pending" }]),
	];
	const snapshot = readSnapshot(branch);
	assert.deepEqual(
		snapshot.open.map((t) => t.subject),
		["fresh"],
	);
});

test("anchor is the newest human message id, ignoring assistant and toolResult", () => {
	const branch = [
		messageEntry("user", {}, "user-1"),
		messageEntry("assistant", {}, "a-1"),
		messageEntry("toolResult", { toolName: "todo" }, "t-1"),
		messageEntry("user", {}, "user-2"),
		messageEntry("assistant", {}, "a-2"),
	];
	assert.equal(readSnapshot(branch).anchor, "user-2");
});

test("deleted tasks are excluded from tasks, open and signature", () => {
	const snapshot = snapshotFrom([
		{ id: 1, subject: "gone", status: "deleted" },
		{ id: 2, subject: "live", status: "pending" },
	]);
	assert.equal(snapshot.tasks.length, 1);
	assert.equal(snapshot.signature, "2:pending");
});

test("signature changes when a status changes", () => {
	const a = snapshotFrom([{ id: 1, subject: "a", status: "pending" }]);
	const b = snapshotFrom([{ id: 1, subject: "a", status: "in_progress" }]);
	assert.notEqual(a.signature, b.signature);
});

test("activeForm and content fallbacks are normalised", () => {
	const task = normalizeTask({ id: "3", content: "legacy subject", status: "in_progress", activeForm: "running" });
	assert.equal(task?.id, 3);
	assert.equal(task?.subject, "legacy subject");
	assert.equal(task?.activeForm, "running");
});

test("malformed or missing state degrades to the empty snapshot", () => {
	assert.deepEqual(readSnapshot([]), EMPTY_SNAPSHOT);
	assert.deepEqual(readSnapshot([{ type: "custom", customType: "rpiv-todo-state" }]), EMPTY_SNAPSHOT);
	assert.deepEqual(readSnapshot([{ type: "message" }, null, 42]), EMPTY_SNAPSHOT);
	assert.deepEqual(readSnapshot([customEntry([])]), { ...EMPTY_SNAPSHOT, anchor: "" });
});

test("a task without a usable id falls back to its position, not to being dropped", () => {
	const snapshot = readSnapshot([customEntry([{ subject: "no id" }, { id: "x", subject: "bad" }])]);
	assert.deepEqual(
		snapshot.tasks.map((t) => t.id),
		[1, 2],
		"dropping it would shrink the list toward clear",
	);
});

test("an unknown status counts as open, not as done", () => {
	const snapshot = snapshotFrom([
		{ id: 1, subject: "a", status: "blocked" },
		{ id: 2, subject: "b", status: "completed" },
		{ id: 3, subject: "c", status: "deleted" },
	]);
	assert.deepEqual(
		snapshot.open.map((t) => t.id),
		[1],
	);
});

test("the newer of a custom entry and a toolResult wins, in either order", () => {
	const tool = messageEntry("toolResult", {
		toolName: "todo",
		details: { tasks: [{ id: 9, subject: "from tool", status: "pending" }] },
	});
	const custom = customEntry([{ id: 8, subject: "from custom", status: "pending" }]);

	const customNewer = readSnapshot([tool, custom]);
	assert.deepEqual(
		customNewer.open.map((t) => t.subject),
		["from custom"],
	);
	const toolNewer = readSnapshot([custom, tool]);
	assert.deepEqual(
		toolNewer.open.map((t) => t.subject),
		["from tool"],
	);
});

test("status is normalised, so a differently-cased value still closes", () => {
	const snapshot = readSnapshot([
		customEntry([
			{ id: 1, subject: "trailing space", status: "Completed " },
			{ id: 2, subject: "upper", status: "DELETED" },
			{ id: 3, subject: "open", status: "Pending" },
		]),
	]);
	assert.deepEqual(
		snapshot.open.map((t) => t.id),
		[3],
	);
	assert.equal(snapshot.tasks[0].status, "completed");
});

test("a null or empty id falls back to the position instead of colliding on 0", () => {
	const snapshot = readSnapshot([
		customEntry([
			{ id: null, subject: "a", status: "pending" },
			{ id: "", subject: "b", status: "pending" },
			{ id: 7, subject: "c", status: "pending" },
		]),
	]);
	assert.deepEqual(
		snapshot.tasks.map((t) => t.id),
		[1, 2, 7],
		"the real id 7 is never renumbered",
	);
});

test("our own projected marker never becomes the anchor", () => {
	const branch = [
		{ type: "message", id: "human-1", message: { role: "user", content: "go" } },
		{ type: "message", id: "marker-1", message: { role: "user", customType: "todo-loop:continue", content: "x" } },
	];
	assert.equal(readSnapshot(branch).anchor, "human-1");
});

test("a user message without an id anchors on its position", () => {
	const branch = [{ type: "message", message: { role: "user", content: "go" } }];
	assert.equal(readSnapshot(branch).anchor, "#0");
});

test("a positional id never shadows a real one", () => {
	// Two malformed ids used to collapse onto an existing id, so the model saw two
	// tasks with the same number and could not address them separately.
	const snapshot = readSnapshot([
		customEntry([
			{ id: 1, subject: "real 1", status: "pending" },
			{ id: true, subject: "bool id falls back to index 1", status: "pending" },
			{ id: -1, subject: "negative falls back to index 2", status: "pending" },
		]),
	]);
	const ids = snapshot.tasks.map((t) => t.id);
	assert.equal(new Set(ids).size, ids.length, `ids must be distinct, got ${ids.join(",")}`);
	assert.equal(snapshot.tasks[0].id, 1, "the real id is untouched");
});

test("duplicate ids in the source are made distinct", () => {
	const snapshot = readSnapshot([
		customEntry([
			{ id: 1, subject: "a", status: "pending" },
			{ id: 1, subject: "b", status: "completed" },
		]),
	]);
	assert.deepEqual(
		snapshot.tasks.map((t) => t.id),
		[1, 2],
	);
});

test("a synthetic id never renumbers a real one, even when it comes first", () => {
	// The bug this pins: assigning positional ids in list order used to see the
	// synthetic 1 before the real 2 and renumber the real one.
	const snapshot = readSnapshot([
		customEntry([
			{ id: 1, subject: "real 1", status: "pending" },
			{ id: "x", subject: "no usable id", status: "pending" },
			{ id: 2, subject: "real 2", status: "pending" },
		]),
	]);
	assert.deepEqual(
		snapshot.tasks.map((t) => [t.id, t.subject]),
		[
			[1, "real 1"],
			[3, "no usable id"],
			[2, "real 2"],
		],
		"real ids stay as the payload wrote them",
	);
});

test("a record with neither a label nor a status is not a task", () => {
	// Before this, `{}` became an open task with id 0 and no text, so the loop could
	// never report the list clear.
	const snapshot = readSnapshot([customEntry([{}, { id: 1, subject: "real", status: "completed" }])]);
	assert.deepEqual(
		snapshot.tasks.map((t) => t.id),
		[1],
	);
	assert.equal(snapshot.open.length, 0);
});

test("an array element is not a task", () => {
	const snapshot = readSnapshot([customEntry([[{ id: 1, status: "pending" }]])]);
	assert.equal(snapshot.tasks.length, 0);
});

test("a foreign custom entry or toolResult carrying tasks is ignored", () => {
	const snapshot = readSnapshot([
		{ type: "custom", customType: "other-extension", id: "x", data: { tasks: [{ id: 5, status: "pending" }] } },
		{
			type: "message",
			id: "y",
			message: { role: "toolResult", toolName: "someone-else", details: { tasks: [{ id: 6, status: "pending" }] } },
		},
	]);
	assert.equal(snapshot.tasks.length, 0, "only a todo tool with the expected name is read");
});

test("a task without a status is open, not completed", () => {
	const snapshot = readSnapshot([customEntry([{ id: 1, subject: "no status" }])]);
	assert.equal(snapshot.open.length, 1, "fail-open: missing status must not read as done");
});

test("the anchor survives an entry that also carries a list", () => {
	const branch = [
		{ type: "message", id: "u1", message: { role: "user", content: "go" } },
		customEntry([{ id: 1, subject: "a", status: "pending" }]),
	];
	assert.equal(readSnapshot(branch).anchor, "u1");
});
