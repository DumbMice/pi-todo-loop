import assert from "node:assert/strict";
import { test } from "node:test";
import { branchWith, harness, run, setHuman, setTasks, task } from "./helpers/harness.ts";

const active = { id: 42, status: "active", subject: "Ship", acceptanceCriteria: ["Tests pass"] };
const paused = { ...active, status: "paused" };
const clear = { outcome: "completed", toolResults: [{ toolName: "todo", details: { action: "clear" } }] };

test("the first standalone clear after an idle goal pause is announced", async () => {
	const h = harness(branchWith([]));
	h.activeTools.list = ["todo", "goal", "todo_loop_block"];
	setTasks(h, [task(1, "pending")], [active]);
	await run(h, "turn_start", {});
	await run(h, "turn_end", { outcome: "aborted", toolResults: [] });
	const before = h.notices.length;

	// /goals pauses the empty goal between runs, without a turn_end of its own.
	setTasks(h, [task(1, "pending")], [paused]);
	await run(h, "turn_start", {});
	setHuman(h);
	setTasks(h, [task(1, "deleted")], [paused]);
	assert.equal(await run(h, "turn_end", clear), undefined);
	assert.equal(h.notices.length, before + 1);
	assert.match(h.notices.at(-1) as string, /cleared in the turn that emptied it/);
});

test("a clear with no open tasks at turn start is silent", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	await run(h, "turn_start", {});
	await run(h, "turn_end", { outcome: "aborted", toolResults: [] });
	const before = h.notices.length;

	setTasks(h, [task(1, "completed")]);
	await run(h, "turn_start", {});
	setTasks(h, [task(1, "deleted")]);
	await run(h, "turn_end", clear);
	assert.equal(h.notices.length, before);
});

test("a scope switch during the turn does not announce a clear", async () => {
	const work = task(1, "pending");
	const h = harness(branchWith([work]));
	h.activeTools.list = ["todo", "goal", "todo_loop_block"];
	await run(h, "turn_start", {});
	setTasks(h, [work], [active]);
	await run(h, "turn_end", clear);
	assert.deepEqual(h.notices, [], "the standalone task is still open");
});
