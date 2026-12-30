/**
 * The pi-facing half: the two hooks and the command, driven through a stub
 * `pi` object. No model, no network, no real session.
 *
 * These cases exist because the request shapes (marker retention, tail
 * replacement) cannot be checked by the pure-logic tests.
 */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { MARKER_BODY, MARKER_BODY_HINT, MARKER_BODY_VERIFY, MARKER_TYPE, parseCommand } from "../src/index.ts";
import { branchWith, callTool, harness, marker, run, setHuman, setTasks, task } from "./helpers/harness.ts";

test("context removes a marker next to a human message and adds nothing", async () => {
	const h = harness(branchWith([task(1, "pending"), task(2, "in_progress")]));
	const sent = [{ role: "user", content: "go" }, marker(), { role: "assistant", content: "partial" }];
	const result = await run(h, "context", { messages: sent });
	assert.equal(result.messages.length, 2, "one message removed, none added");
	assert.deepEqual(result.messages.map((message: any) => message.role), ["user", "assistant"]);
	assert.deepEqual(result.messages[0], sent[0], "the human's message is byte-for-byte what they sent");
});
test("a marker next to the human message is dropped even when nothing is injected", async () => {
	const h = harness(branchWith([task(1, "completed")]));
	const result = await run(h, "context", { messages: [{ role: "user", content: "go" }, marker(), { role: "assistant", content: "a" }] });
	// The marker would sit between two user-role messages, which is the adjacency it must
	// never create. With no open tasks there is nothing to inject either.
	assert.deepEqual(result.messages.map((message: any) => message.role), ["user", "assistant"]);
});

test("a marker between two assistant turns is left alone", async () => {
	// This is the marker's whole job: it is what keeps `assistant → assistant` legal.
	const h = harness(branchWith([task(1, "completed")]));
	assert.equal(
		await run(h, "context", { messages: [{ role: "assistant", content: "a" }, marker(), { role: "assistant", content: "b" }] }),
		undefined,
		"removing the glue would expose two assistant turns in a row",
	);
});

test("a request with no markers and no continuation is never rewritten", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	for (const messages of [[{ role: "user", content: "go" }], [{ role: "assistant", content: "a" }], [{ role: "user", content: "go" }, { role: "assistant", content: "a" }]]) {
		assert.equal(await run(h, "context", { messages }), undefined);
	}
});
test("the prompt is never rewritten with task state", async () => {
	// The extension's only agent-facing text is the nudge. No list, no reminder, no
	// clause: whatever the model needs it reads with the todo tool.
	const h = harness(branchWith([task(1, "pending"), task(2, "pending")]));
	for (const messages of [
		[{ role: "user", content: "go" }],
		[{ role: "assistant", content: "a" }, { role: "toolResult", content: "r" }],
		[{ role: "user", content: "go" }, { role: "assistant", content: "a" }, marker()],
	]) {
		const result = await run(h, "context", { messages });
		if (result === undefined) continue;
		assert.ok(result.messages.length <= messages.length, "a request may only shrink");
		assert.ok(
			messages.every((message: any, index: number) => result.messages[index] === message),
			"surviving messages are untouched objects",
		);
	}
});
test("the tail marker is the nudge and is left alone", async () => {
	// Dropping it would leave the continuation request ending on an assistant turn,
	// which is the shape pi refuses to continue from in the first place.
	const h = harness(branchWith([task(1, "pending")]));
	assert.equal(
		await run(h, "context", { messages: [{ role: "user", content: "go" }, { role: "assistant", content: "a" }, marker()] }),
		undefined,
	);
});
test("an ordinary request is not touched at all", async () => {
	const h = harness(branchWith([task(1, "pending"), task(2, "pending")]));
	for (const messages of [
		[{ role: "user", content: "go" }, { role: "assistant", content: "a" }],
		[{ role: "assistant", content: "a" }, { role: "toolResult", content: "r" }],
	]) {
		assert.equal(await run(h, "context", { messages }), undefined);
	}
});
test("the request never ends with two user-role messages", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	// Realistic orders only: a marker is always persisted after an assistant turn.
	for (const messages of [
		[{ role: "user", content: "go" }, { role: "assistant", content: "a" }, marker()],
		[{ role: "user", content: "go" }, marker(), { role: "assistant", content: "b" }],
		[{ role: "user", content: "go" }, marker(), { role: "assistant", content: "b" }, marker()],
		[{ role: "user", content: "go" }, { role: "assistant", content: "a" }, marker(), marker()],
	]) {
		const result = await run(h, "context", { messages });
		const roles = (result?.messages ?? messages).map((message: any) => (message.customType ? "user" : message.role));
		for (let index = 1; index < roles.length; index += 1) {
			assert.notEqual(`${roles[index - 1]}/${roles[index]}`, "user/user", JSON.stringify(messages.map((m: any) => m.role)));
		}
	}
});
test("context leaves a malformed payload alone instead of rewriting it", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	for (const payload of [{}, { messages: null }, { messages: "nope" }]) {
		assert.equal(await run(h, "context", payload), undefined);
	}
});

test("the global kill switch disables both hooks", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	writeFileSync(h.options.killSwitchGlobal, "");

	assert.equal(await run(h, "context", { messages: [] }), undefined);
	assert.equal(
		await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] }),
		undefined,
		"no continuation while disabled",
	);
});

test("the project-local kill switch disables both hooks", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	mkdirSync(join(h.ctx.cwd, ".pi"), { recursive: true });
	writeFileSync(join(h.ctx.cwd, ".pi", "off-local"), "");

	assert.equal(await run(h, "context", { messages: [] }), undefined);
	assert.equal(await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] }), undefined);
});

test("turn_end requests one turn with a hidden marker when work is open", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	// A settle turn: no tool results, so the run was about to end.
	const result = await run(h, "turn_end", {
		outcome: "completed",
		toolResults: [],
		entries: [{ type: "custom", customType: "someone-else", data: {} }],
	});

	assert.equal(result?.continue, true);
	const appended = result.entries.at(-1);
	assert.equal(appended.type, "custom_message", "pi's boundary needs a non-assistant tail entry");
	assert.notEqual(appended.role, "assistant");
	assert.equal(appended.customType, MARKER_TYPE);
	assert.equal(appended.display, false, "the marker must never render");
	assert.equal(result.entries.length, 2, "existing proposals are preserved");
	assert.match(appended.content, /Continue with the open todo tasks/, "the body carries the instruction");
	assert.doesNotMatch(appended.content, /\d/, "and no counters");
});

const goalTools = ["todo", "goal", "todo_loop_block"];
const activeGoal = { id: 42, status: "active", subject: "private subject", acceptanceCriteria: ["private criterion"] };

test("goal verification is one constant hidden marker with the usual context filtering", async () => {
	const h = harness(branchWith([]));
	h.activeTools.list = goalTools;
	setTasks(h, [task(1, "pending")], [activeGoal]);
	const settle = { outcome: "completed", toolResults: [], entries: [] };
	const first = await run(h, "turn_end", settle);
	assert.deepEqual(first.entries, [{ type: "custom_message", customType: MARKER_TYPE, display: false, content: MARKER_BODY_VERIFY }]);
	assert.match(MARKER_BODY_VERIFY, /goal.*get.*acceptance criteria.*complete.*evidence.*todo.*todo_loop_block/i);
	assert.doesNotMatch(MARKER_BODY_VERIFY, /private|\d/);
	assert.deepEqual((await run(h, "turn_end", settle)).entries, first.entries, "no separate stall variant");
	await h.commands.todoloop.handler("", h.ctx);
	assert.match(h.notices.at(-1) as string, /phase: goal verification\ntasks open: 0 of 0/);
	const projected = { ...first.entries[0], role: "custom" };
	const assistant = { role: "assistant", content: "done" };
	const human = { role: "user", content: "next" };
	assert.equal(await run(h, "context", { messages: [assistant, projected] }), undefined);
	assert.deepEqual((await run(h, "context", { messages: [assistant, projected, human] })).messages, [assistant, human]);
});

test("adding missing goal work returns to task nudges and completing the goal ends verification", async () => {
	const h = harness(branchWith([]));
	h.activeTools.list = goalTools;
	const settle = { outcome: "completed", toolResults: [], entries: [] };
	const work = { ...task(1, "pending"), goalId: activeGoal.id };
	setTasks(h, [], [activeGoal]);
	assert.equal((await run(h, "turn_end", settle)).entries[0].content, MARKER_BODY_VERIFY);
	setTasks(h, [work], [activeGoal]);
	assert.equal((await run(h, "turn_end", settle)).entries[0].content, MARKER_BODY);
	await h.commands.todoloop.handler("", h.ctx);
	assert.match(h.notices.at(-1) as string, /phase: goal tasks\ntasks open: 1 of 1/);
	setTasks(h, [{ ...work, status: "completed" }], [activeGoal]);
	assert.equal((await run(h, "turn_end", settle)).entries[0].content, MARKER_BODY_VERIFY);
	const completed = { ...activeGoal, status: "completed", evidence: "Tests passed" };
	const done = { ...work, status: "completed" };
	setTasks(h, [done], [completed]);
	assert.equal(await run(h, "turn_end", settle), undefined);
	h.activeTools.list = ["todo"];
	setTasks(h, [done, task(2, "pending")], [completed]);
	assert.equal((await run(h, "turn_end", settle)).entries[0].content, MARKER_BODY);
	await h.commands.todoloop.handler("", h.ctx);
	assert.doesNotMatch(h.notices.at(-1) as string, /phase: goal/);
	assert.match(h.notices.at(-1) as string, /tasks open: 1 of 1/);
});

test("orphaned goal tasks stop continuation until a consistent snapshot returns", async () => {
	const h = harness(branchWith([]));
	h.activeTools.list = goalTools;
	const tasks = [{ ...task(1, "pending"), goalId: activeGoal.id }, task(2, "pending")];
	for (const goals of [undefined, [], [{ ...activeGoal, id: activeGoal.id + 1 }]]) {
		setTasks(h, tasks, goals);
		assert.equal(await run(h, "turn_end", { outcome: "completed" }), undefined);
		await h.commands.todoloop.handler("", h.ctx);
		assert.match(h.notices.at(-1) as string, /^todo-loop inert \(invalid goal snapshot\)[\s\S]*last: stopped: invalid goal snapshot/);
	}
	setTasks(h, tasks, [activeGoal]);
	assert.equal((await run(h, "turn_end", { outcome: "completed" })).entries[0].content, MARKER_BODY);
});

test("invalid goals cannot trigger repeated verification", async () => {
	const h = harness(branchWith([]));
	h.activeTools.list = goalTools;
	for (const goals of [[{ ...activeGoal, id: 0 }], [{ ...activeGoal, id: 2 ** 53 }], [activeGoal, activeGoal],
		[activeGoal, { ...activeGoal, id: 2 }], [{ ...activeGoal, acceptanceCriteria: [] }], [{ ...activeGoal, subject: " " }]]) {
		setTasks(h, [], goals);
		for (let i = 0; i < 2; i++) assert.equal(await run(h, "turn_end", { outcome: "completed" }), undefined);
		await h.commands.todoloop.handler("", h.ctx);
		assert.match(h.notices.at(-1) as string, /stopped: invalid goal snapshot/);
	}
});

test("a guarded tool turn interrupts the stall hint sequence", async () => {
	const h = harness(branchWith([]));
	h.activeTools.list = goalTools;
	setTasks(h, [{ ...task(1, "pending"), goalId: activeGoal.id }], [activeGoal]);
	const stop = { outcome: "completed" };
	assert.equal((await run(h, "turn_end", stop)).entries[0].content, MARKER_BODY);
	h.activeTools.throws = true;
	await run(h, "turn_end", { ...stop, toolResults: [{ toolName: "read" }] });
	h.activeTools.throws = false;
	assert.equal((await run(h, "turn_end", stop)).entries[0].content, MARKER_BODY);
	assert.equal((await run(h, "turn_end", stop)).entries[0].content, MARKER_BODY_HINT);
});

test("active goals require todo, goal and block tools even with tasks open", async () => {
	for (const tasks of [[], [{ ...task(1, "pending"), goalId: activeGoal.id }]]) {
		for (const list of [["todo"], ["goal"], ["todo", "goal"], undefined]) {
			const h = harness(branchWith([]));
			h.activeTools.list = list;
			setTasks(h, tasks, [activeGoal]);
			assert.equal(await run(h, "turn_end", { outcome: "completed" }), undefined);
			await h.commands.todoloop.handler("", h.ctx);
			const status = h.notices.at(-1) as string;
			assert.match(status, /^todo-loop inert .*tool/);
			assert.match(status, /asked to continue: 0 /);
			assert.match(status, !list ? /cannot confirm/ : list.length === 2 ? /no todo_loop_block tool/ : list.includes("todo") ? /no goal tool/ : /no todo tool/);
			h.activeTools.list = goalTools;
			assert.equal((await run(h, "turn_end", { outcome: "completed" })).continue, true);
		}
	}
});

test("a tool wake clears a verification block even when the tool lookup fails", async () => {
	const h = harness(branchWith([]));
	h.activeTools.list = goalTools;
	setTasks(h, [], [activeGoal]);
	const settle = { outcome: "completed", toolResults: [] };
	assert.equal((await run(h, "turn_end", settle)).entries[0].content, MARKER_BODY_VERIFY);
	await callTool(h, "todo_loop_block", { reason: "waiting for the review" });
	await run(h, "turn_end", { outcome: "completed", toolResults: [{ toolName: "todo_loop_block" }] });
	await h.commands.todoloop.handler("", h.ctx);
	assert.match(h.notices.at(-1) as string, /^todo-loop waiting/, "the block's own turn is not a wake");

	h.activeTools.throws = true;
	assert.equal(await run(h, "turn_end", { outcome: "completed", toolResults: [{ toolName: "goal" }] }), undefined);
	assert.match(h.notices.at(-1) as string, /cannot confirm todo and goal tools/);
	h.activeTools.throws = false;
	const resumed = await run(h, "turn_end", settle);
	assert.equal(resumed?.entries[0].content, MARKER_BODY_VERIFY);
});

test("a stalled goal warns about verification rather than zero open tasks", async () => {
	const h = harness(branchWith([]));
	h.activeTools.list = goalTools;
	setTasks(h, [], [activeGoal]);
	for (let turn = 0; turn < 11; turn += 1) await run(h, "turn_end", { outcome: "completed" });
	assert.match(h.notices.at(-1) as string, /replied 10 times.*goal verification/);
});

test("turn_end stops on an errored or aborted turn and does not spend a round", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	for (const outcome of ["error", "aborted"]) {
		const result = await run(h, "turn_end", { outcome, toolResults: [], entries: [] });
		assert.equal(result, undefined, outcome);
	}
	const status = await h.commands.todoloop.handler("", h.ctx);
	assert.equal(status, undefined);
	assert.match(h.notices.at(-1) as string, /asked to continue: 0 \(no limit\)/);
});

test("turn_end stops when the list is clear, and reports why", async () => {
	const h = harness(branchWith([task(1, "completed")]));
	const result = await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] });
	assert.equal(result, undefined);

	await h.commands.todoloop.handler("", h.ctx);
	assert.match(h.notices.at(-1) as string, /stopped: list is clear/);
});

test("turn_end tolerates a malformed event payload instead of throwing", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	const result = await run(h, "turn_end", { outcome: "completed" });
	assert.equal(result?.continue, true, "missing toolResults/entries degrade, not crash");
	assert.deepEqual(
		result.entries.map((entry: any) => entry.customType),
		[MARKER_TYPE],
	);
});

test("the round cap is sticky for one human message", async () => {
	const h = harness(branchWith([task(1, "pending")]), { maxRounds: 1 });
	const work = { outcome: "completed", toolResults: [], entries: [] };

	assert.equal((await run(h, "turn_end", work))?.continue, true, "round 1");
	assert.equal(await run(h, "turn_end", work), undefined, "cap reached");

	await h.commands.todoloop.handler("", h.ctx);
	assert.match(h.notices.at(-1) as string, /stopped: 1 continuation used/);
});

test("pause stops the continuation and the marker cleanup", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	const work = { outcome: "completed", toolResults: [], entries: [] };
	const history = [{ role: "user", content: "u" }, marker(), { role: "assistant", content: "a" }];

	await h.commands.todoloop.handler("pause", h.ctx);
	assert.equal(await run(h, "turn_end", work), undefined, "no continuation while paused");
	assert.equal(await run(h, "context", { messages: history }), undefined, "and no history rewrite");

	await h.commands.todoloop.handler("resume", h.ctx);
	assert.equal((await run(h, "turn_end", work))?.continue, true);
	assert.ok(await run(h, "context", { messages: history }));
});
test("/todoloop Tab completion is registered and filters the argument by prefix", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	const complete = h.commands.todoloop.getArgumentCompletions;
	assert.equal(typeof complete, "function", "pi draws the suggestion list from this hook");
	if (!complete) return;

	assert.deepEqual(complete("")?.map((item) => item.value), ["status", "pause", "resume", "reset"], "an empty prefix offers the whole list");
	assert.deepEqual(complete("p")?.map((item) => item.value), ["pause"]);
	assert.deepEqual(complete("re")?.map((item) => item.value), ["resume", "reset"]);
	assert.deepEqual(complete("PAU")?.map((item) => item.value), ["pause"], "the parser lowercases, so completion does too");
	assert.equal(complete("nope"), null, "nothing matches: pi expects null, not an empty list");
	assert.equal(complete("pause now"), null, "a space means an argument is being typed");
});

test("/todoloop completes only arguments its parser accepts", async () => {
	// The completions and the parse whitelist read one table, so a name cannot be offered
	// by Tab and then rejected as unknown.
	const h = harness(branchWith([task(1, "pending")]));
	const offered = h.commands.todoloop.getArgumentCompletions?.("") ?? [];
	assert.equal(offered.length, 4);
	for (const { value } of offered) {
		await h.commands.todoloop.handler(value, h.ctx);
		assert.doesNotMatch(h.notices.at(-1) as string, /unknown argument/, `${value} parses`);
	}
});

test("a turn that ran tools spends no round and appends no marker", async () => {
	// `turn_end` fires per assistant response. A response that ended in a tool call
	// already causes pi's next request, so it is not a continuation and must not
	// consume the budget — otherwise a 13-response job exhausts maxRounds 12 before
	// the model ever settles.
	const h = harness(branchWith([task(1, "pending"), task(2, "pending")]), { maxRounds: 12 });
	const toolTurn = { outcome: "completed", toolResults: [{ role: "toolResult" }], entries: [] };

	for (let turn = 0; turn < 13; turn += 1) {
		assert.equal(await run(h, "turn_end", toolTurn), undefined, `tool turn ${turn} must not continue`);
	}

	const settle = await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] });
	assert.equal(settle?.continue, true, "the first settle still gets a continuation");
	assert.equal(settle.entries.length, 1, "exactly one marker, on the settle");

	await h.commands.todoloop.handler("", h.ctx);
	assert.match(h.notices.at(-1) as string, /asked to continue: 1 of 12/, "13 tool turns cost nothing");
});

test("the human's own message is left exactly as sent", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	assert.equal(
		await run(h, "context", { messages: [{ role: "assistant", content: "waiting" }, { role: "user", content: "keep going" }] }),
		undefined,
		"a human's prompt is never rewritten",
	);
});
test("tool turns spend no round, clear the stall, and restart the hint's run", async () => {
	// The case this extension exists for: the model runs tools and never updates the
	// list. Without clearing, a later settle would look like the second half of a
	// stall the tool turns already answered.
	const h = harness(branchWith([task(1, "pending")]));
	const settle = { outcome: "completed", toolResults: [], entries: [] };
	const toolTurn = { outcome: "completed", toolResults: [{ role: "toolResult" }], entries: [] };

	assert.equal((await run(h, "turn_end", settle))?.continue, true, "settle 1 is free");
	assert.equal((await run(h, "turn_end", settle))?.continue, true, "settle 2 is the first stall");

	for (let turn = 0; turn < 3; turn += 1) assert.equal(await run(h, "turn_end", toolTurn), undefined);

	await h.commands.todoloop.handler("", h.ctx);
	assert.match(h.notices.at(-1) as string, /asked to continue: 2 \(no limit\)/, "the tool turns cleared the stall");

	const next = await run(h, "turn_end", settle);
	assert.equal(next?.continue, true, "so the next settle is a stall again");
	assert.doesNotMatch(
		next.entries.at(-1).content,
		/todo_loop_block/,
		"it came straight after work, so nothing is asked yet",
	);

	const after = await run(h, "turn_end", settle);
	assert.match(
		after.entries.at(-1).content,
		/todo_loop_block/,
		"the stop after that is stop-nudge-stop, so the tool-heavy stall is still asked",
	);
});
test("a marker after a human message is dropped, not merged", async () => {
	// The queued-message order: assistant, human message, marker. The marker's
	// predecessor is a human message, so it would project to `user → user`.
	const h = harness(branchWith([task(1, "pending")]));
	const result = await run(h, "context", {
		messages: [
			{ role: "assistant", content: "a" },
			{ role: "user", content: "actually, do this instead" },
			marker(),
		],
	});
	assert.equal(result.messages.length, 2, "no third message, no merge");
	assert.deepEqual(result.messages.map((message: any) => message.role), ["assistant", "user"]);
	assert.equal(result.messages.at(-1).content, "actually, do this instead", "the human's text is not appended to");
});
test("a marker between an assistant turn and a human message is dropped", async () => {
	// A marker only separates two assistant turns. Once a human message follows it,
	// the marker is redundant — and leaving it would put two user-role messages in a
	// row, which strict providers reject.
	const h = harness(branchWith([task(1, "pending")]));
	const result = await run(h, "context", {
		messages: [{ role: "assistant", content: "a" }, marker(), { role: "user", content: "do this instead" }],
	});
	const roles = result.messages.map((message: any) => (message.customType ? "marker" : message.role));
	assert.deepEqual(roles, ["assistant", "user"], "one user-role tail, block merged into the human message");
});

test("no returned request ever contains two adjacent user-role messages", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	const cases: unknown[][] = [
		[{ role: "assistant", content: "a" }, marker()],
		[{ role: "assistant", content: "a" }, marker(), marker()],
		[{ role: "assistant", content: "a" }, marker(), { role: "user", content: "h" }],
		[{ role: "user", content: "u" }, { role: "assistant", content: "a" }, marker(), { role: "user", content: "h" }, { role: "assistant", content: "b" }],
		[{ role: "assistant", content: "a" }, { role: "user", content: "h" }, marker(), { role: "assistant", content: "b" }],
		[{ role: "user", content: "u" }, marker(), { role: "assistant", content: "a" }],
		[{ role: "assistant", content: "a" }, { role: "toolResult", content: "r" }, marker()],
	];
	for (const messages of cases) {
		const result = await run(h, "context", { messages });
		const roles = (result?.messages ?? []).map((message: any) =>
			typeof message.customType === "string" ? "user" : message.role,
		);
		for (let index = 1; index < roles.length; index += 1) {
			assert.notEqual(
				`${roles[index - 1]}/${roles[index]}`,
				"user/user",
				`adjacent user-role messages for ${JSON.stringify(messages.map((m: any) => m.role))}`,
			);
		}
	}
});

test("a queued human message followed by a marker does not survive as an adjacency", async () => {
	// The order a queued message produces: assistant, human, marker, then the next turn.
	// The marker's predecessor is a human message, so it cannot be alternation glue.
	const h = harness(branchWith([task(1, "pending")]));
	const result = await run(h, "context", {
		messages: [
			{ role: "assistant", content: "a" },
			{ role: "user", content: "queued" },
			marker(),
			{ role: "assistant", content: "b" },
		],
	});
	const roles = result.messages.map((message: any) => (message.customType ? "marker" : message.role));
	assert.deepEqual(roles, ["assistant", "user", "assistant"], "the marker is dropped and nothing is injected");
});
test("an aborted turn carrying tool results reports the stop and keeps the stall", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	const settle = { outcome: "completed", toolResults: [], entries: [] };
	await run(h, "turn_end", settle);
	await run(h, "turn_end", settle);
	const aborted = await run(h, "turn_end", { outcome: "aborted", toolResults: [{ role: "toolResult" }], entries: [] });
	assert.equal(aborted, undefined);
	await h.commands.todoloop.handler("", h.ctx);
	assert.match(h.notices.at(-1) as string, /asked to continue: 2 \(no limit\)/);
	assert.match(h.notices.at(-1) as string, /last: stopped: turn outcome was aborted/);
});
test("a stop is announced, and a repeated reason is not announced twice", async () => {
	const h = harness(branchWith([task(1, "completed")]));
	const settle = { outcome: "completed", toolResults: [], entries: [] };

	await run(h, "turn_end", settle); // nothing to continue
	assert.match(h.notices.at(-1) as string, /todo-loop: stopped: list is clear/);
	const after = h.notices.length;

	await run(h, "turn_end", settle); // same reason
	assert.equal(h.notices.length, after, "an unchanged reason is not repeated");
});
test("a list emptied by deleting its tasks is announced", async () => {
	const h = harness([
		{ type: "message", id: "user-1", message: { role: "user", content: "go" } },
		{ type: "custom", customType: "rpiv-todo-state", id: "t1", data: { tasks: [task(1, "pending"), task(2, "in_progress")] } },
	]);
	await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] });
	const before = h.notices.length;
	h.branch.push({
		type: "custom",
		customType: "rpiv-todo-state",
		id: "t2",
		data: { tasks: [task(1, "deleted"), task(2, "deleted")] },
	});
	await run(h, "turn_end", {
		outcome: "completed",
		toolResults: [
			{ toolName: "todo", details: { action: "delete", tasks: [task(1, "deleted")] } },
			{ toolName: "todo", details: { action: "delete", tasks: [task(1, "deleted"), task(2, "deleted")] } },
		],
		entries: [],
	});
	const said = h.notices.slice(before).filter((line) => line.includes("deleted rather than completed"));
	assert.equal(said.length, 1, "deleting the list is announced once");
	assert.match(said[0] as string, /2 tasks were deleted/);
	assert.match(said[0] as string, /check the work before trusting the result/);
});

test("switching task scopes does not announce a clear or deletion", async () => {
	const linked = { ...task(1, "pending"), goalId: activeGoal.id };
	for (const { work, from, to, action } of [
		{ work: task(1, "pending"), from: [], to: [activeGoal], action: "clear" },
		{ work: linked, from: [activeGoal], to: [{ ...activeGoal, status: "paused" }], action: "delete" },
		{ work: linked, from: [activeGoal], to: [{ ...activeGoal, status: "paused" }, { ...activeGoal, id: 43 }], action: "clear" },
	]) {
		const h = harness(branchWith([]));
		h.activeTools.list = goalTools;
		setTasks(h, [work], from);
		assert.equal((await run(h, "turn_end", { outcome: "completed" })).entries[0].content, MARKER_BODY);
		setTasks(h, [work], to);
		await run(h, "turn_end", { outcome: "completed", toolResults: [{ toolName: "todo", details: { action } }] });
		assert.deepEqual(h.notices, [], "the previous scope still has its open task");
	}
});

test("a missing block tool cannot suppress a goal clear warning", async () => {
	const h = harness(branchWith([]));
	h.activeTools.list = ["todo", "goal"];
	setTasks(h, [{ ...task(1, "pending"), goalId: activeGoal.id }], [activeGoal]);
	await run(h, "turn_start", {});
	setTasks(h, [{ ...task(1, "deleted"), goalId: activeGoal.id }], [activeGoal]);
	assert.equal(await run(h, "turn_end", { outcome: "completed", toolResults: [{ toolName: "todo", details: { action: "clear" } }] }), undefined);
	assert.ok(h.notices.some(line => line.includes("list was cleared")));
	assert.match(h.notices.at(-1) as string, /no todo_loop_block tool/);
});

test("clearing open tasks within the same goal is announced", async () => {
	const h = harness(branchWith([]));
	h.activeTools.list = goalTools;
	setTasks(h, [{ ...task(1, "pending"), goalId: activeGoal.id }], [activeGoal]);
	await run(h, "turn_end", { outcome: "completed" });
	setTasks(h, [], [activeGoal]);
	await run(h, "turn_end", { outcome: "completed", toolResults: [{ toolName: "todo", details: { action: "clear" } }] });
	assert.match(h.notices.at(-1) as string, /cleared in the turn that emptied it/);
});

test("an older tombstone does not make a completion look like a deletion", async () => {
	// rpiv-todo keeps deleted tasks as tombstones in every later snapshot. Counting rows would
	// fire here — the deletion happened two turns earlier; this turn finished the work.
	const h = harness([
		{ type: "message", id: "user-1", message: { role: "user", content: "go" } },
		{ type: "custom", customType: "rpiv-todo-state", id: "t1", data: { tasks: [task(1, "deleted"), task(2, "in_progress")] } },
	]);
	await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] });
	const before = h.notices.length;
	h.branch.push({
		type: "custom",
		customType: "rpiv-todo-state",
		id: "t2",
		data: { tasks: [task(1, "deleted"), task(2, "completed")] },
	});
	await run(h, "turn_end", {
		outcome: "completed",
		toolResults: [
			{ toolName: "todo", details: { action: "update", tasks: [task(1, "deleted"), task(2, "completed")] } },
		],
		entries: [],
	});
	assert.doesNotMatch(h.notices.slice(before).join("\n"), /deleted rather than completed/, "a tombstone from an earlier turn is not news");
});

test("a todo result with no details says it could not tell", async () => {
	const h = harness([
		{ type: "message", id: "user-1", message: { role: "user", content: "go" } },
		{ type: "custom", customType: "rpiv-todo-state", id: "t1", data: { tasks: [task(1, "pending")] } },
	]);
	await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] });
	const before = h.notices.length;
	h.branch.push({ type: "custom", customType: "rpiv-todo-state", id: "t2", data: { tasks: [task(1, "completed")] } });
	await run(h, "turn_end", { outcome: "completed", toolResults: [{ toolName: "todo" }], entries: [] });
	const said = h.notices.slice(before).filter((line) => line.includes("no way to tell whether tasks were finished or deleted"));
	assert.equal(said.length, 1, "says it could not tell");
});
test("a list emptied by ticking finished tasks is silent", async () => {
	// Finishing the work in earlier turns and then closing every task in one turn is the
	// honest ending. Warning there would fire on most healthy runs.
	const h = harness([
		{ type: "message", id: "user-1", message: { role: "user", content: "go" } },
		{ type: "custom", customType: "rpiv-todo-state", id: "t1", data: { tasks: [task(1, "in_progress")] } },
	]);
	await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] });
	const before = h.notices.length;
	h.branch.push({ type: "custom", customType: "rpiv-todo-state", id: "t2", data: { tasks: [task(1, "completed")] } });
	await run(h, "turn_end", {
		outcome: "completed",
		toolResults: [{ toolName: "todo", details: { tasks: [task(1, "completed")] } }],
		entries: [],
	});
	assert.doesNotMatch(h.notices.slice(before).join("\n"), /deleted rather than completed|cannot tell/, "completed, not deleted: nothing to say");
});

test("a list cleared alongside real tool work is not announced", async () => {
	const h = harness([
		{ type: "message", id: "user-1", message: { role: "user", content: "go" } },
		{ type: "custom", customType: "rpiv-todo-state", id: "t1", data: { tasks: [task(1, "pending")] } },
	]);
	await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] });
	const before = h.notices.length;
	h.branch.push({ type: "custom", customType: "rpiv-todo-state", id: "t2", data: { tasks: [task(1, "completed")] } });
	await run(h, "turn_end", { outcome: "completed", toolResults: [{ toolName: "todo" }, { toolName: "bash" }], entries: [] });
	assert.equal(h.notices.length, before, "real work needs no warning");
});

test("a run of markers keeps one, so no two assistant turns end up adjacent", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	const result = await run(h, "context", {
		messages: [
			{ role: "assistant", content: "a" },
			marker(),
			marker(),
			{ role: "assistant", content: "b" },
		],
	});
	const roles = result.messages.map((message: any) => (message.customType ? "marker" : message.role));
	assert.deepEqual(roles, ["assistant", "marker", "assistant"]);
	assert.equal(result.messages.length, 3, "one marker survives, no block is added");
});

test("a run of markers at the tail keeps one, so the nudge survives", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	const result = await run(h, "context", { messages: [{ role: "assistant", content: "a" }, marker(), marker()] });
	assert.deepEqual(result.messages.map((message: any) => (message.customType ? "marker" : message.role)), ["assistant", "marker"]);
});

test("only the first nudge that did not move the list names todo_loop_block", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	const settle = { outcome: "completed", toolResults: [], entries: [] };

	const first = await run(h, "turn_end", settle);
	assert.doesNotMatch(first.entries.at(-1).content, /todo_loop_block/, "a first nudge does not ask for a reason");

	const second = await run(h, "turn_end", settle);
	assert.match(second.entries.at(-1).content, /todo_loop_block/, "the repeat stop does");

	const third = await run(h, "turn_end", settle);
	assert.doesNotMatch(third.entries.at(-1).content, /todo_loop_block/, "one request, not a series");
	assert.match(second.entries.at(-1).content, /waiting on work you started/, "the clause covers waiting, not only a person");
	assert.match(third.entries.at(-1).content, /If the human's latest instruction says to stop/, "the concession still ends the nudge");
});

test("todo_loop_block stops the loop until a reply or a wake, and reports the reason", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	const result = await callTool(h, "todo_loop_block", { reason: "waiting on Dana's review" });
	assert.match(result.content[0].text, /Dana's review/, "the model is told what the human will see");
	assert.match(
		result.content[0].text,
		/until a person replies or the work you named wakes you/,
		"the result names both ways out, not only the human's next message",
	);
	assert.match(h.notices.at(-1) as string, /waiting — waiting on Dana's review/);

	assert.equal(
		await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] }),
		undefined,
		"no continuation after the block",
	);
	assert.equal(
		await run(h, "context", { messages: [{ role: "assistant", content: "a" }, marker()] }),
		undefined,
		"and the prompt is still untouched",
	);
	await h.commands.todoloop.handler("", h.ctx);
	const status = h.notices.at(-1) as string;
	assert.match(status, /waiting: waiting on Dana's review/);
	assert.match(status, /last: waiting: waiting on Dana's review/);
});

test("a block without a reason is refused and does not stop the loop", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	const result = await callTool(h, "todo_loop_block", { reason: "   " });
	assert.match(result.content[0].text, /needs a reason/);
	assert.match(result.content[0].text, /what you are waiting for/, "the refusal allows the waiting case too");
	assert.equal(
		(await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] }))?.continue,
		true,
		"the loop is still running",
	);
});

test("the human's next message clears the block", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	await callTool(h, "todo_loop_block", { reason: "need a decision" });
	assert.equal(await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] }), undefined);

	setHuman(h); // the human answers: a new anchor
	// A tool turn returns before `decide`, so it is the case that exposes a stale `last:`.
	await run(h, "turn_end", { outcome: "completed", toolResults: [{ role: "toolResult" }], entries: [] });
	await h.commands.todoloop.handler("", h.ctx);
	assert.doesNotMatch(h.notices.at(-1) as string, /waiting:/, "the stale reason stops being reported");
	assert.match(h.notices.at(-1) as string, /last: resumed by user/);

	const next = await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] });
	assert.equal(next?.continue, true, "a new message resumes the loop");
	assert.equal(next.entries.length, 1);
});

test("a reason is flattened to one line and bounded", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	await callTool(h, "todo_loop_block", { reason: "a\nb\tc \u001b[31m " + "x".repeat(300) });
	await h.commands.todoloop.handler("", h.ctx);
	const status = h.notices.at(-1) as string;
	const line = status.split("\n").find((entry) => entry.startsWith("waiting: ")) ?? "";
	assert.match(line, /^waiting: a b c \[31m x+$/, "newlines, tabs and escapes are flattened");
	assert.ok(line.length <= 215, `the reason must be bounded (${line.length})`);
});

test("a paused loop refuses todo_loop_block and stays silent", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	await h.commands.todoloop.handler("pause", h.ctx);
	h.notices.length = 0;
	const result = await callTool(h, "todo_loop_block", { reason: "need you" });
	assert.match(result.content[0].text, /not running/);
	assert.equal(h.notices.length, 0, "a paused extension does not speak");
});

test("the kill switch also silences todo_loop_block", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	writeFileSync(h.options.killSwitchGlobal, "");
	const result = await callTool(h, "todo_loop_block", { reason: "need you" });
	assert.match(result.content[0].text, /not running/);
	assert.equal(h.notices.length, 0, "a disabled extension does not speak");
});

test("/todoloop reset clears a pending block", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	await callTool(h, "todo_loop_block", { reason: "need you" });
	assert.equal(await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] }), undefined);

	await h.commands.todoloop.handler("reset", h.ctx);
	const next = await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] });
	assert.equal(next?.continue, true, "reset is the escape hatch, and it is a documented one");
});

test("the block tool declares a prompt snippet and a self-naming guideline", async () => {
	// The stub `pi` never renders a prompt, so this pins the declaration pi needs — a
	// non-empty snippet (pi filters `<tools>` on it) and a guideline that names its tool
	// (pi appends guidelines flat). Whether they render is checked by the release canary.
	const h = harness(branchWith([task(1, "pending")]));
	const tool = h.tools.todo_loop_block;
	assert.ok(tool, "the tool must be registered");
	assert.match(tool.promptSnippet, /pause|stop/i, "a snippet is what opts the tool into <tools>");
	assert.match(tool.promptSnippet, /replies or a job finishes/, "the snippet names both endings: a reply, or the job");
	assert.match(tool.description, /waiting on work you already started/, "the description allows waiting, not only a person");
	assert.doesNotMatch(tool.description, /rest of this message/, "a wake resumes inside the same message, so the scope is not the message");
	assert.match(tool.parameters.properties.reason.description, /what you are waiting for/i, "the parameter asks for what is awaited, not only what a human owes");

	const guidelines: string[] = tool.promptGuidelines ?? [];
	const guideline = guidelines[0] ?? "";
	assert.ok(guideline.includes("todo_loop_block"), "a guideline must name its tool in pi's flat <rules>");
	assert.match(guideline, /do not use it/i, "the prohibition must be pinned, not only the recommendation");
	assert.match(guideline, /pick the reasonable option/i, "and the alternative to blocking");
	assert.match(guideline, /waiting on work you already started/i, "waiting is an allowed reason, not only a person");
	assert.match(guideline, /do not poll the todo list/i, "and busy-polling is named as the wrong answer");
	assert.ok(guidelines.includes("Before you ask the user for information, a decision, or approval, call todo_loop_block first. Then ask the question in your reply."),
		"a separate rule tells the agent to block before asking for human input");
});

test("an uncapped runaway warns every tenth settle that changes nothing", async () => {
	// No cap by default means nothing ends a prose-only run: the warning is the only signal
	// a human who walked away gets. `staleSettles` is the key because tool turns do not reset
	// it, so a tool-heavy run with a frozen list is caught too.
	const h = harness(branchWith([task(1, "pending")]));
	const settle = { outcome: "completed", toolResults: [], entries: [] };

	for (let turn = 1; turn <= 10; turn += 1) assert.equal((await run(h, "turn_end", settle))?.continue, true);
	assert.doesNotMatch(h.notices.join("\n"), /without updating the todo list/, "nine is too early to shout");

	await run(h, "turn_end", settle); // staleSettles 10
	assert.match(h.notices.at(-1) as string, /replied 10 times without updating the todo list, and 1 task is still open/);
	assert.match(h.notices.at(-1) as string, /todoloop pause to stop it, or set maxRounds in ~\/.pi\/agent\/todo-loop.json/);

	const after = h.notices.length;
	await run(h, "turn_end", settle); // stalled 11
	assert.equal(h.notices.length, after, "and it does not repeat every turn");
});

test("the warning counts replies since the list changed, not replies in a row", async () => {
	// `stalled` resets on a tool turn; `staleSettles` does not. This is the only shape that
	// tells the two apart, and it is the shape the warning exists for: tools running, list
	// frozen. Keying the warning on `stalled` would stay silent here.
	const h = harness(branchWith([task(1, "pending")]));
	const settle = { outcome: "completed", toolResults: [], entries: [] };
	const toolTurn = { outcome: "completed", toolResults: [{ role: "toolResult" }], entries: [] };

	for (let turn = 0; turn < 10; turn += 1) await run(h, "turn_end", settle);
	assert.doesNotMatch(h.notices.join("\n"), /without updating the todo list/, "nine replies since the change is still early");

	await run(h, "turn_end", toolTurn);
	await run(h, "turn_end", settle); // staleSettles 10, stalled 1
	assert.match(h.notices.at(-1) as string, /replied 10 times without updating the todo list/);
});

test("a todo change resets the warning counter", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	const settle = { outcome: "completed", toolResults: [], entries: [] };

	for (let turn = 0; turn < 9; turn += 1) await run(h, "turn_end", settle);
	setTasks(h, [task(1, "in_progress"), task(2, "pending")]); // the list moved
	await run(h, "turn_end", settle);
	assert.doesNotMatch(h.notices.join("\n"), /without updating the todo list/, "progress resets the count");
});

test("a turn that clears the list with the todo clear action is announced", async () => {
	const h = harness([
		{ type: "message", id: "user-1", message: { role: "user", content: "go" } },
		{ type: "custom", customType: "rpiv-todo-state", id: "t1", data: { tasks: [task(1, "pending"), task(2, "pending")] } },
	]);
	await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] });
	const before = h.notices.length;
	h.branch.push({ type: "custom", customType: "rpiv-todo-state", id: "t2", data: { tasks: [] } });
	await run(h, "turn_end", {
		outcome: "completed",
		toolResults: [{ toolName: "todo", details: { action: "clear" } }],
		entries: [],
	});
	const said = h.notices.slice(before).filter((line) => line.includes("cleared in the turn that emptied it"));
	assert.equal(said.length, 1, "clearing the list says nothing was completed");
});

test("every completion value is the whole argument, so accepting it runs that subcommand", async () => {
	// pi replaces the entire argument with `value`. A value that is only the fragment the user
	// typed — or one that carries an extra word — would parse as a different command, which is
	// the completion bug class. Pin the round trip for every suggestion, from every prefix.
	const h = harness(branchWith([task(1, "pending")]));
	const complete = h.commands.todoloop.getArgumentCompletions;
	if (!complete) return;

	for (const prefix of ["", "s", "p", "re", "res", "PAU"]) {
		for (const item of complete(prefix) ?? []) {
			assert.equal(parseCommand(item.value), item.value, `${item.value} must parse as itself`);
			assert.doesNotMatch(item.value, /\s/, `${item.value} must not carry a second word`);
			assert.ok(
				item.value.startsWith(prefix.trim().toLowerCase()),
				`${item.value} must continue what was typed (${prefix})`,
			);
		}
	}

	// The shape of the bug: "/cmd on --" pasting "/cmd --all". After Tab, the text the user
	// has must still be that same subcommand.
	assert.equal(parseCommand("p"), "p");
	assert.equal(parseCommand(complete("p")?.[0]?.value ?? ""), "pause", "accepting the suggestion runs pause");
	assert.equal(parseCommand("pause now"), "pause", "an argument after the subcommand is still that subcommand");
});

test("a block ends when the session is woken, not only when the human speaks", async () => {
	// The async-subagent case: the model blocks while a job runs, the completion wakes the
	// session, and the loop must resume — otherwise a blocked turn kills the rest of the message.
	const h = harness(branchWith([task(1, "pending")]));
	await callTool(h, "todo_loop_block", { reason: "waiting on the Astra revision" });

	// The block call's own tool turn: must not clear the wait it just set.
	await run(h, "turn_end", { outcome: "completed", toolResults: [{ role: "toolResult" }], entries: [] });
	assert.equal(
		await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] }),
		undefined,
		"still waiting while nothing has woken it",
	);

	// A wake: something started a run again and the agent worked (a tool turn).
	await run(h, "turn_end", { outcome: "completed", toolResults: [{ role: "toolResult" }], entries: [] });
	const resumed = await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] });
	assert.equal(resumed?.continue, true, "work resumed, so the loop resumes");
});

test("a block that ends while paused does not eat the next wake", async () => {
	// The block's own turn is the only one exempted. If the loop is off for that turn, the
	// exemption must be dropped, or the next genuine wake is mistaken for it and swallowed.
	const h = harness(branchWith([task(1, "pending")]));
	const toolTurn = { outcome: "completed", toolResults: [{ role: "toolResult" }], entries: [] };
	const settle = { outcome: "completed", toolResults: [], entries: [] };

	await callTool(h, "todo_loop_block", { reason: "waiting on the review" });
	await h.commands.todoloop.handler("pause", h.ctx);
	await run(h, "turn_end", toolTurn); // the block's own turn, while paused
	await h.commands.todoloop.handler("resume", h.ctx);
	await run(h, "turn_end", toolTurn); // the wake

	const resumed = await run(h, "turn_end", settle);
	assert.equal(resumed?.continue, true, "the wake must resume the loop, not be eaten by the exemption");
});

test("a session without the todo tool is never nudged, even with an inherited list open", async () => {
	// The delegated-subagent case: a fork carries the parent's todo state, and the worker
	// allowlist drops the todo tool, so the child can never satisfy a nudge. One such child
	// collected 335 nudges before this guard existed.
	const h = harness(branchWith([task(1, "in_progress"), task(2, "pending")]));
	h.activeTools.list = ["read", "bash", "edit", "write"];
	const settle = { outcome: "completed", toolResults: [], entries: [] };

	assert.equal(await run(h, "turn_end", settle), undefined, "no continuation without the tool");
	await h.commands.todoloop.handler("", h.ctx);
	assert.match(h.notices.at(-1) as string, /stopped: no todo tool in this session/);

	// And when the tool is there, the same branch still drives the loop.
	h.activeTools.list.push("todo");
	const withTool = await run(h, "turn_end", settle);
	assert.equal(withTool?.continue, true, "the guard is the tool list, nothing else");
});

test("a session without the todo tool is never continued and spends no round", async () => {
	const h = harness(branchWith([task(1, "pending")]), { maxRounds: 1 });
	h.activeTools.list = ["read", "bash"];
	const settle = { outcome: "completed", toolResults: [], entries: [] };

	for (let turn = 0; turn < 5; turn += 1) {
		assert.equal(await run(h, "turn_end", settle), undefined, `settle ${turn} must not continue`);
	}
	const notices = h.notices.filter((line) => line.includes("no todo tool in this session"));
	assert.equal(notices.length, 1, "said once, not on every stop");

	await h.commands.todoloop.handler("", h.ctx);
	const status = h.notices.at(-1) as string;
	assert.match(status, /inert \(the todo tool is not in this session's tool list\)/);
	assert.match(status, /asked to continue: 0 of 1/, "no round was spent while inert");
});

test("an unknown tool list keeps the normal behaviour", async () => {
	// A host without getActiveTools, one that returns undefined, a non-array, or a throw: all mean "cannot
	// tell", which must be "assume present". Treating any of them as absent would silently
	// disable the loop on an older or odd host.
	const settle = { outcome: "completed", toolResults: [], entries: [] };
	for (const setup of [
		(h: any) => { h.activeTools.report = false; },
		(h: any) => { h.activeTools.list = {}; },
		(h: any) => { h.activeTools.throws = true; },
		(h: any) => { h.activeTools.missing = true; },
	] as const) {
		const h = harness(branchWith([task(1, "pending")]));
		setup(h);
		const result = await run(h, "turn_end", settle);
		assert.equal(result?.continue, true, "unknown is not absent");
	}
});

test("a disabled session stays silent even without the todo tool", async () => {
	// The kill switch is checked before every decision, and a disabled extension never
	// notifies. The toolless guard must sit behind that check, not in front of it.
	const h = harness(branchWith([task(1, "pending")]));
	h.activeTools.list = ["read", "bash"];
	writeFileSync(h.options.killSwitchGlobal, "");

	assert.equal(await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] }), undefined);
	assert.equal(h.notices.length, 0, "a disabled extension does not speak");

	await h.commands.todoloop.handler("", h.ctx);
	assert.match(h.notices.at(-1) as string, /^todo-loop DISABLED/, "and the header still says why");
});

test("a paused session stays silent and reports PAUSED, not inert, without the todo tool", async () => {
	const h = harness(branchWith([task(1, "pending")]));
	h.activeTools.list = ["read", "bash"];
	await h.commands.todoloop.handler("pause", h.ctx);
	const afterPause = h.notices.length;

	assert.equal(await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] }), undefined);
	assert.equal(h.notices.length, afterPause, "the toolless guard must not speak over a paused loop");

	await h.commands.todoloop.handler("", h.ctx);
	assert.match(h.notices.at(-1) as string, /^todo-loop PAUSED/, "paused outranks inert in the header");
});

test("a block whose own turn lands without the todo tool still ends on the wake", async () => {
	// Same shape as the paused case: the exemption must not survive a path that returns before
	// it is consumed, or the first wake after the tool comes back is swallowed.
	const h = harness(branchWith([task(1, "pending")]));
	const toolTurn = { outcome: "completed", toolResults: [{ role: "toolResult" }], entries: [] };
	const settle = { outcome: "completed", toolResults: [], entries: [] };

	await callTool(h, "todo_loop_block", { reason: "waiting on the review" });
	h.activeTools.list = ["read", "bash"]; // the tool disappears before the block's own turn
	await run(h, "turn_end", toolTurn);
	h.activeTools.list = ["read", "bash", "todo"];
	await run(h, "turn_end", toolTurn); // the wake

	const resumed = await run(h, "turn_end", settle);
	assert.equal(resumed?.continue, true, "the wake must not be eaten by a leftover exemption");
});
