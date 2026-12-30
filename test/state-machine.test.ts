/**
 * The state machine, as a table of event sequences.
 *
 * Every release-blocking defect in this repository's history lived in one place:
 * the interaction between pi's `turn_end` cadence and the four counters. The other
 * suites test units; this one replays realistic event sequences against the real
 * hooks and asserts the whole observable outcome at once — counters, the
 * continuation decision, the marker count, and the reason `/todoloop` reports.
 *
 * Vocabulary, matching pi's behaviour:
 *
 *   settle  an assistant response with no tool calls — the only turn that can end
 *           the run, and so the only turn that can spend a round or a stall
 *   tool    an assistant response that ended in tool calls — pi requests the next
 *           turn itself; costs no round, writes no marker, clears the stall
 *   block   the agent called todo_loop_block — the loop stops until a human replies
 *   edit    the todo list changed (a tool call that updated it)
 *   human   a new message from the person, which resets the budget
 *
 * Adding a case here is the cheap way to pin a policy change: append a row to
 * `SCENARIOS`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { branchWith, callTool, harness, killSwitch, run, setHuman, setTasks, task, type Harness } from "./helpers/harness.ts";
import { MARKER_TYPE } from "../src/index.ts";

type Step =
	| { do: "settle" }
	| { do: "tool" }
	| { do: "edit"; tasks: unknown[] }
	| { do: "goal"; tasks: unknown[] }
	| { do: "human" }
	| { do: "error" }
	| { do: "aborted" }
	| { do: "pause" }
	| { do: "resume" }
	| { do: "reset" }
	| { do: "killSwitch"; on: boolean }
	| { do: "clear" }
	| { do: "block"; reason?: string }
	| { do: "todoTool"; on: boolean };

interface Expected {
	continuations: number;
	markers: number;
	rounds: number;
	stale: number;
	reason: RegExp;
	mode: RegExp;
	/** Markers that carried the `todo_loop_block` clause; asserted only when given. */
	hintMarkers?: number;
}

interface Outcome {
	/** Continuations proposed over the whole sequence. */
	continuations: number;
	/** Markers appended over the whole sequence. */
	markers: number;
	rounds: number;
	stale: number;
	/** The `last:` line `/todoloop` prints at the end. */
	reason: string;
	/** The header `/todoloop` prints at the end. */
	mode: string;
	hints: number;
}

interface Scenario {
	name: string;
	steps: Step[];
	config?: Record<string, unknown>;
	expect: Expected;
}

const OPEN = [task(1, "in_progress"), task(2, "pending")];
const ONE_DONE = [task(1, "completed"), task(2, "pending")];
const ALL_DONE = [task(1, "completed"), task(2, "completed")];

interface StepResult {
	continued: boolean;
	markers: number;
	/** Of those markers, how many named the block tool. */
	hints: number;
}

async function play(h: Harness, step: Step): Promise<StepResult> {
	const fromTurnEnd = (result: any): StepResult => ({
		continued: result?.continue === true,
		markers: Array.isArray(result?.entries)
			? (result.entries as unknown[]).filter(
					(entry) => (entry as Record<string, unknown>).customType === MARKER_TYPE,
				).length
			: 0,
		hints: Array.isArray(result?.entries)
			? (result.entries as unknown[]).filter(
					(entry) =>
						(entry as Record<string, unknown>).customType === MARKER_TYPE &&
						String((entry as Record<string, unknown>).content ?? "").includes("todo_loop_block"),
				).length
			: 0,
	});

	switch (step.do) {
		case "settle":
			return fromTurnEnd(await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] }));
		case "tool":
			return fromTurnEnd(
				await run(h, "turn_end", { outcome: "completed", toolResults: [{ role: "toolResult" }], entries: [] }),
			);
		case "edit":
			setTasks(h, step.tasks);
			return fromTurnEnd(await run(h, "turn_end", { outcome: "completed", toolResults: [], entries: [] }));
		case "goal":
			h.activeTools.list = ["todo", "goal", "todo_loop_block"];
			setTasks(h, step.tasks, [{ id: 1, status: "active", subject: "ship", acceptanceCriteria: ["pass"] }]);
			return { continued: false, markers: 0, hints: 0 };
		case "human":
			setHuman(h);
			return { continued: false, markers: 0, hints: 0 };
		case "error":
			return fromTurnEnd(await run(h, "turn_end", { outcome: "error", toolResults: [], entries: [] }));
		case "aborted":
			return fromTurnEnd(await run(h, "turn_end", { outcome: "aborted", toolResults: [], entries: [] }));
		case "pause":
			await h.commands.todoloop.handler("pause", h.ctx);
			return { continued: false, markers: 0, hints: 0 };
		case "resume":
			await h.commands.todoloop.handler("resume", h.ctx);
			return { continued: false, markers: 0, hints: 0 };
		case "reset":
			await h.commands.todoloop.handler("reset", h.ctx);
			return { continued: false, markers: 0, hints: 0 };
		case "killSwitch":
			killSwitch(h, step.on);
			return { continued: false, markers: 0, hints: 0 };
		case "clear":
			setTasks(h, ALL_DONE);
			return { continued: false, markers: 0, hints: 0 };
		case "block":
			await callTool(h, "todo_loop_block", { reason: step.reason ?? "waiting on a review" });
			return { continued: false, markers: 0, hints: 0 };
		case "todoTool":
			h.activeTools.list = step.on ? ["read", "bash", "todo"] : ["read", "bash"];
			return { continued: false, markers: 0, hints: 0 };
	}
}

async function playAll(scenario: Scenario): Promise<Outcome> {
	const h = harness(branchWith(OPEN), scenario.config);
	let continuations = 0;
	let markers = 0;
	let hints = 0;
	for (const step of scenario.steps) {
		const result = await play(h, step);
		if (result.continued) continuations += 1;
		markers += result.markers;
		hints += result.hints;
	}

	await h.commands.todoloop.handler("", h.ctx);
	const status = h.notices.at(-1) as string;
	const continues = status.match(/asked to continue: (\d+)/);
	const changed = status.match(/replies since the todo list last changed: (\d+)/);
	const reason = status.match(/last: (.*)/)?.[1] ?? status;
	return {
		continuations,
		markers,
		hints,
		rounds: Number(continues?.[1] ?? -1),
		stale: Number(changed?.[1] ?? -1),
		reason,
		mode: status.split("\n")[0],
	};
}

const SCENARIOS: Scenario[] = [
	{
		name: "goal verification shares the task budget and a tool turn costs nothing",
		config: { maxRounds: 2 },
		steps: [
			{ do: "goal", tasks: [{ ...task(1, "pending"), goalId: 1 }] }, { do: "settle" },
			{ do: "goal", tasks: [{ ...task(1, "completed"), goalId: 1 }] }, { do: "tool" },
			{ do: "settle" }, { do: "settle" },
		],
		expect: { continuations: 2, markers: 2, rounds: 2, stale: 1, reason: /2 continuations used, goal verification pending/, mode: /stopped/ },
	},
	{
		name: "goal verification honours a block until a new human message",
		steps: [
			{ do: "goal", tasks: [] }, { do: "settle" }, { do: "block" }, { do: "tool" },
			{ do: "settle" }, { do: "human" }, { do: "settle" },
		],
		expect: { continuations: 2, markers: 2, rounds: 1, stale: 0, reason: /goal verification pending, continue 1/, mode: /active/ },
	},
	{
		name: "a new message that immediately blocks reports fresh counters",
		steps: [{ do: "settle" }, { do: "settle" }, { do: "human" }, { do: "tool" }, { do: "block" }, { do: "tool" }, { do: "settle" }],
		expect: { continuations: 2, markers: 2, rounds: 0, stale: 0, reason: /waiting: waiting on a review/, mode: /waiting/ },
	},
	{
		name: "blocking on the same message keeps both counters",
		steps: [{ do: "settle" }, { do: "settle" }, { do: "block" }, { do: "tool" }, { do: "settle" }],
		expect: { continuations: 2, markers: 2, rounds: 2, stale: 1, reason: /waiting: waiting on a review/, mode: /waiting/ },
	},
	{
		name: "a new message reports zero counters before the first decision even when paused",
		steps: [{ do: "settle" }, { do: "settle" }, { do: "pause" }, { do: "human" }],
		expect: { continuations: 2, markers: 2, rounds: 0, stale: 0, reason: /paused by user/, mode: /PAUSED/ },
	},
	{
		name: "ideal run: every settle changes the list, then it clears",
		steps: [{ do: "edit", tasks: ONE_DONE }, { do: "edit", tasks: [task(1, "completed"), task(2, "completed")] }],
		expect: { continuations: 1, markers: 1, rounds: 1, stale: 0, reason: /stopped: list is clear/, mode: /stopped/ },
	},
	{
		name: "prose-only model: a configured cap stops a stream of no-progress settles",
		config: { maxRounds: 2 },
		steps: [{ do: "settle" }, { do: "settle" }, { do: "settle" }],
		expect: { continuations: 2, markers: 2, rounds: 2, stale: 2, reason: /2 continuations used/, mode: /stopped/ },
	},
	{
		name: "stale list with tool work: the stall is cleared, the cap stops it",
		config: { maxRounds: 3 },
		steps: [
			{ do: "settle" },
			{ do: "settle" },
			{ do: "tool" },
			{ do: "tool" },
			{ do: "settle" },
			{ do: "tool" },
			{ do: "settle" },
			{ do: "tool" },
			{ do: "settle" },
		],
		expect: {
			continuations: 3,
			markers: 3,
			rounds: 3,
			stale: 4,
			reason: /3 continuations used/,
			mode: /stopped/,
			// The old `stalled === 1` variant would ask twice here; `settleRun === 2` asks once.
			hintMarkers: 1,
		},
	},
	{
		name: "a tool turn spends no round and writes no marker",
		config: { maxRounds: 2 },
		steps: [
			{ do: "tool" },
			{ do: "tool" },
			{ do: "tool" },
			{ do: "settle" },
			{ do: "settle" },
		],
		expect: { continuations: 2, markers: 2, rounds: 2, stale: 1, reason: /2 tasks still open, continue 2\/2/, mode: /active/ },
	},
	{
		name: "cap stays shut across a repeated settle under the same message",
		config: { maxRounds: 1 },
		steps: [{ do: "settle" }, { do: "settle" }, { do: "settle" }],
		expect: {
			continuations: 1,
			markers: 1,
			rounds: 1,
			stale: 2,
			reason: /1 continuation used, 2 tasks still open, no todo change for \d+ replies/,
			mode: /stopped/,
		},
	},
	{
		name: "a new human message starts a new budget after a cap stop",
		config: { maxRounds: 1 },
		steps: [{ do: "settle" }, { do: "settle" }, { do: "human" }, { do: "settle" }],
		expect: { continuations: 2, markers: 2, rounds: 1, stale: 0, reason: /2 tasks still open, continue 1\/1/, mode: /active/ },
	},
	{
		name: "pause freezes the counters and resume lets the next settle continue",
		steps: [{ do: "settle" }, { do: "pause" }, { do: "settle" }, { do: "resume" }, { do: "settle" }],
		expect: { continuations: 2, markers: 2, rounds: 2, stale: 1, reason: /2 tasks still open, continue 2/, mode: /active/ },
	},
	{
		name: "reset clears the counters and restarts the budget",
		steps: [{ do: "settle" }, { do: "settle" }, { do: "settle" }, { do: "reset" }, { do: "settle" }],
		expect: { continuations: 4, markers: 4, rounds: 1, stale: 0, reason: /2 tasks still open, continue 1/, mode: /active/ },
	},
	{
		name: "an errored settle stops without spending a round, and the next settle can continue",
		steps: [{ do: "settle" }, { do: "error" }, { do: "edit", tasks: ONE_DONE }],
		expect: { continuations: 2, markers: 2, rounds: 2, stale: 0, reason: /1 task still open, continue 2/, mode: /active/ },
	},
	{
		name: "an aborted settle stops the loop and keeps the counters",
		steps: [{ do: "settle" }, { do: "aborted" }],
		expect: { continuations: 1, markers: 1, rounds: 1, stale: 0, reason: /turn outcome was aborted/, mode: /stopped/ },
	},
	{
		name: "the kill switch stops continuations and keeps the counters",
		steps: [{ do: "settle" }, { do: "killSwitch", on: true }, { do: "settle" }, { do: "killSwitch", on: false }],
		expect: { continuations: 1, markers: 1, rounds: 1, stale: 0, reason: /2 tasks still open, continue 1/, mode: /active/ },
	},
	{
		name: "the block clause asks on the second consecutive stop, and once per run",
		steps: [{ do: "settle" }, { do: "settle" }, { do: "settle" }, { do: "settle" }],
		expect: {
			continuations: 4,
			markers: 4,
			rounds: 4,
			stale: 3,
			reason: /2 tasks still open, continue 4/,
			mode: /active/,
			hintMarkers: 1,
		},
	},
	{
		name: "a tool turn restarts the clause run, so a tool-heavy stall is still asked",
		steps: [{ do: "tool" }, { do: "settle" }, { do: "settle" }, { do: "settle" }],
		expect: {
			continuations: 3,
			markers: 3,
			rounds: 3,
			stale: 2,
			reason: /2 tasks still open, continue 3/,
			mode: /active/,
			hintMarkers: 1,
		},
	},
	{
		name: "a wake ends the block and the loop continues in the same message",
		steps: [{ do: "block" }, { do: "tool" }, { do: "tool" }, { do: "settle" }],
		expect: {
			continuations: 1,
			markers: 1,
			rounds: 1,
			stale: 0,
			reason: /still open, continue 1/,
			mode: /active/,
		},
	},
	{
		name: "a block whose own turn lands under the kill switch still ends on the wake",
		steps: [{ do: "block" }, { do: "killSwitch", on: true }, { do: "tool" }, { do: "killSwitch", on: false }, { do: "tool" }, { do: "settle" }],
		expect: {
			continuations: 1,
			markers: 1,
			rounds: 1,
			stale: 0,
			reason: /still open, continue 1/,
			mode: /active/,
		},
	},
	{
		name: "a block whose own turn lands while paused still ends on the wake",
		steps: [{ do: "block" }, { do: "pause" }, { do: "tool" }, { do: "resume" }, { do: "tool" }, { do: "settle" }],
		expect: {
			continuations: 1,
			markers: 1,
			rounds: 1,
			stale: 0,
			reason: /still open, continue 1/,
			mode: /active/,
		},
	},
	{
		name: "without the todo tool the loop is inert even with an inherited list open",
		steps: [{ do: "todoTool", on: false }, { do: "settle" }, { do: "settle" }, { do: "settle" }],
		expect: {
			continuations: 0,
			markers: 0,
			rounds: 0,
			stale: 0,
			reason: /stopped: no todo tool in this session/,
			mode: /inert/,
		},
	},
	{
		name: "regaining the todo tool resumes the loop",
		steps: [{ do: "todoTool", on: false }, { do: "settle" }, { do: "todoTool", on: true }, { do: "settle" }],
		expect: {
			continuations: 1,
			markers: 1,
			rounds: 1,
			stale: 0,
			reason: /still open, continue 1/,
			mode: /active/,
		},
	},
	{
		name: "the agent asks for a person: the loop stops until the human answers",
		steps: [{ do: "settle" }, { do: "block" }, { do: "settle" }, { do: "human" }, { do: "settle" }],
		expect: {
			continuations: 2,
			markers: 2,
			rounds: 1,
			stale: 0,
			reason: /2 tasks still open, continue 1/,
			mode: /active/,
		},
	},
	{
		name: "a block survives pause and resume, and reset clears it",
		steps: [{ do: "block" }, { do: "pause" }, { do: "resume" }, { do: "settle" }, { do: "reset" }, { do: "settle" }],
		expect: {
			continuations: 1,
			markers: 1,
			rounds: 1,
			stale: 0,
			reason: /2 tasks still open, continue 1/,
			mode: /active/,
		},
	},
	{
		name: "the block call's tool turn costs no round, and the settle after it stops",
		config: { maxRounds: 3 },
		steps: [{ do: "tool" }, { do: "block" }, { do: "tool" }, { do: "settle" }, { do: "settle" }],
		expect: {
			continuations: 0,
			markers: 0,
			rounds: 0,
			stale: 0,
			reason: /waiting: waiting on a review/,
			mode: /waiting/,
		},
	},
	{
		name: "a cleared list stops immediately and reports it",
		steps: [{ do: "settle" }, { do: "clear" }, { do: "settle" }],
		expect: { continuations: 1, markers: 1, rounds: 1, stale: 0, reason: /stopped: list is clear/, mode: /stopped/ },
	},
];

for (const scenario of SCENARIOS) {
	test(`state machine: ${scenario.name}`, async () => {
		const outcome = await playAll(scenario);
		assert.equal(outcome.continuations, scenario.expect.continuations, "continuations proposed");
		assert.equal(outcome.rounds, scenario.expect.rounds, "continuations left");
		assert.equal(outcome.stale, scenario.expect.stale, "replies since the todo list last changed");
		assert.equal(outcome.markers, scenario.expect.markers, "markers written");
		if (scenario.expect.hintMarkers !== undefined) {
			assert.equal(outcome.hints, scenario.expect.hintMarkers, "markers that named the block tool");
		}
		assert.match(outcome.reason, scenario.expect.reason, `last reason: ${outcome.reason}`);
		assert.match(outcome.mode, scenario.expect.mode, `status header: ${outcome.mode}`);
	});
}

test("state machine: every continuation appends exactly one marker, and nothing else does", async () => {
	const h = harness(branchWith(OPEN));
	const step = (outcome: string, toolResults: unknown[]) => ({ outcome, toolResults, entries: [] });

	await run(h, "turn_end", step("completed", [{ role: "toolResult" }]));
	await run(h, "turn_end", step("completed", []));
	await run(h, "turn_end", step("completed", [{ role: "toolResult" }]));
	const continuation = await run(h, "turn_end", step("completed", []));
	await run(h, "turn_end", step("completed", [{ role: "toolResult" }]));

	const markers = (continuation.entries as unknown[]).filter(
		(entry) => (entry as Record<string, unknown>).customType === MARKER_TYPE,
	);
	assert.equal(markers.length, 1);
	assert.equal((markers[0] as Record<string, unknown>).display, false);
	assert.equal((markers[0] as Record<string, unknown>).type, "custom_message");
});
