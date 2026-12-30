/**
 * @dumbmice/pi-todo-loop — continuation driven by an rpiv-todo list.
 *
 * Pairs with `@juicesharp/rpiv-todo`; does not import or patch it. Hooks and tool:
 *
 *   context    drop a marker that would sit next to a human message, and
 *              nothing else: the prompt is never rewritten with task state
 *   turn_start capture open counts for same-scope deletion warnings
 *   turn_end   continue open tasks or goal verification (uncapped unless maxRounds is
 *              set), and stop when the agent calls todo_loop_block
 *   todo_loop_block  the agent's "I cannot proceed on my own" signal: a person, or work it started
 *   /todoloop  status | pause | resume | reset   (the list is `COMMAND_INFO`; Tab completes it)
 *
 * Architecture notes worth keeping in mind when changing this file:
 *
 *   - A `turn_end` continuation must leave the final message role != assistant,
 *     so one entry is mandatory (`_buildBoundaryContext().canContinue` in pi
 *     1.11.0). We append a `custom_message` with `display: false`.
 *   - Markers are never added to a request by this extension, and are only removed
 *     when one would sit next to a human message. A marker at the tail is the nudge.
 *   - pi's non-assistant requirement binds the *persisted projection* checked at
 *     `turn_end`, not the provider request (register item 3).
 *   - The marker customType is deliberately stable: sessions created by earlier
 *     builds keep filtering correctly.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { decide, initialState, plural, type LoopState } from "./loop.ts";
import { readSnapshot, type Snapshot } from "./state.ts";

/**
 * Snapshot of the pi extension API surface this file depends on. Keep in step
 * with the header of `docs/pi-api-alignment.md`.
 *
 * No pi type import on purpose: the extension is loaded by pi and the type
 * package would otherwise need to be a dependency, for one signature.
 */
export const PI_API_SNAPSHOT = "1.11.0";

/** The part of `ExtensionContext` this extension reads. */
interface SessionContext {
	readonly cwd: string;
	readonly sessionManager: { getBranch(): readonly unknown[] };
	readonly ui: { notify(message: string, level: "info" | "error" | "warning"): void };
}

/** Stable across versions: the tail check must keep recognising markers from earlier builds. */
export const MARKER_TYPE = "todo-loop:continue";

/**
 * The only text this extension ever gives the model. It keeps the persisted
 * history alternating, gives `turn_end` a non-assistant tail, and points at the
 * todo tool rather than restating state: the list is the agent's to read.
 * It carries no counters, so a stale marker in history cannot claim the loop is
 * on some other round.
 */
export const MARKER_BODY =
	"Continue with the open todo tasks; use the todo tool to read and update the list. If the human's latest instruction says to stop or limits what to do, do that instead.";

/**
 * The same nudge for the first settle since progress that did not move the list — the shape
 * a blocked agent has. It is offered on exactly one request: repeating it would be pressure
 * rather than information. The concession stays last, so the block still ends by telling the
 * model the human outranks it.
 */
export const MARKER_BODY_HINT =
	"Continue with the open todo tasks; use the todo tool to read and update the list. If you cannot proceed — you need a person, or you are waiting on work you started — call todo_loop_block with the reason. If the human's latest instruction says to stop or limits what to do, do that instead.";

/** Verification always offers the exit, without embedding any goal or task data. */
export const MARKER_BODY_VERIFY =
	"Use goal({action: 'get'}) to read the active goal and check its acceptance criteria. Only if all are met, use the goal tool's 'complete' action with concrete evidence. Otherwise create missing todos for this goal with the todo tool, or call todo_loop_block with the reason if you need a person or are waiting on work you started. If the human's latest instruction says to stop or limits what to do, do that instead.";

export const CONFIG_PATH = join(homedir(), ".pi/agent/todo-loop.json");
const KILL_SWITCH_GLOBAL = join(homedir(), ".pi/agent/todo-loop-off");

/**
 * Overrides for tests and embedding. Production always uses the documented
 * paths; nothing else in the extension varies.
 */
export interface TodoLoopOptions {
	/** Replaces `~/.pi/agent/todo-loop.json`. */
	configPath?: string;
	/** Replaces `~/.pi/agent/todo-loop-off`. */
	killSwitchGlobal?: string;
	/** Replaces `.pi/todo-loop-off`, resolved against `ctx.cwd`. */
	killSwitchLocal?: string;
}

/**
 * One table for the `/todoloop` argument: Tab completion, the parse whitelist and the
 * "use …" text all read it. They were three separate lists, which is how a subcommand
 * ends up documented but unparseable (or the reverse).
 */
export const COMMAND_INFO = [
	{ name: "status", hint: "mode, continuations used, open tasks, why it last stopped" },
	{ name: "pause", hint: "stop continuing until resume or restart" },
	{ name: "resume", hint: "let the next turn continue again" },
	{ name: "reset", hint: "restart the count for this message and forget a pending block" },
] as const;

const COMMAND_NAMES: readonly string[] = COMMAND_INFO.map((command) => command.name);

/**
 * Parse a `/todoloop` argument down to its subcommand: first word, lowercased. Shared with the
 * completion test, because pi replaces the *whole* argument with a completion's `value` — so a
 * value that is only the fragment the user typed would land as a different command.
 */
export function parseCommand(raw: string): string {
	return (raw ?? "").trim().toLowerCase().split(/\s+/)[0] ?? "";
}

/** "status, pause, resume or reset" — derived, so a message cannot name a command that does not exist. */
export const COMMAND_USAGE = `${COMMAND_NAMES.slice(0, -1).join(", ")} or ${COMMAND_NAMES[COMMAND_NAMES.length - 1]}`;

/** The shape pi's `getArgumentCompletions` returns. Typed here because there is no pi import. */
export interface ArgCompletion {
	value: string;
	label: string;
	description?: string;
}

/**
 * Tab completion for `/todoloop <arg>`. Only the first word is completed: after a space the
 * user is typing an argument, and offering `status` there would insert it in the wrong place.
 * `null` means "no suggestions", which is what pi expects when nothing matches.
 */
export function completeArgument(prefix: string): ArgCompletion[] | null {
	const typed = (prefix ?? "").trimStart();
	if (/\s/.test(typed)) return null;
	const needle = typed.toLowerCase();
	const matches = COMMAND_INFO.filter((command) => command.name.startsWith(needle));
	return matches.length === 0
		? null
		: matches.map((command) => ({ value: command.name, label: command.name, description: command.hint }));
}

function branchEntries(ctx: SessionContext): readonly unknown[] {
	try {
		return (ctx.sessionManager.getBranch() as readonly unknown[]) ?? [];
	} catch {
		return [];
	}
}

export default function todoLoop(pi: any, options: TodoLoopOptions = {}): void {
	const configPath = options.configPath ?? CONFIG_PATH;
	const killSwitchGlobal = options.killSwitchGlobal ?? KILL_SWITCH_GLOBAL;
	const killSwitchLocal = options.killSwitchLocal ?? ".pi/todo-loop-off";

	// Forks can inherit a list but not the tools to act on it. Older hosts without a tool
	// list keep standalone behaviour. Active goals also need a usable exit.
	const continuationGuard = ({ activeGoalId, invalidGoalScope }: Snapshot): { reason: string; mode: string } | undefined => {
		if (invalidGoalScope) return {
			reason: "stopped: invalid goal snapshot",
			mode: "inert (invalid goal snapshot)",
		};
		let active: unknown;
		try {
			active = pi.getActiveTools?.();
		} catch {
			// Treat a failed lookup like an unavailable API.
		}
		if (!Array.isArray(active)) {
			if (activeGoalId === undefined) return undefined;
			return {
				reason: "stopped: cannot confirm todo and goal tools for the active goal",
				mode: "inert (cannot confirm todo and goal tools for the active goal)",
			};
		}
		if (!active.includes("todo")) {
			return {
				reason: "stopped: no todo tool in this session",
				mode: "inert (the todo tool is not in this session's tool list)",
			};
		}
		if (activeGoalId !== undefined && !active.includes("goal")) {
			return {
				reason: "stopped: no goal tool in this session",
				mode: "inert (the active goal needs the goal tool in this session)",
			};
		}
		if (activeGoalId !== undefined && !active.includes("todo_loop_block")) {
			return {
				reason: "stopped: no todo_loop_block tool for the active goal",
				mode: "inert (the active goal needs the todo_loop_block tool in this session)",
			};
		}
		return undefined;
	};

	const isDisabled = (ctx: SessionContext): boolean => {
		try {
			return existsSync(killSwitchGlobal) || existsSync(join(ctx.cwd, killSwitchLocal));
		} catch {
			// existsSync swallows ENOENT; anything else must not fail a turn.
			return false;
		}
	};

	const state: LoopState & {
		paused: boolean;
		reason: string;
		lastOpenCount: number;
		lastActiveGoalId: number | undefined;
		/**
		 * Set by `todo_loop_block`: stop nudging until the human replies, or (for "waiting on work
		 * I started") until that work finishes and the session is woken.
		 */
		waiting: { reason: string; anchor: string } | null;
		/** The block call's own tool turn must not clear the wait it just set. */
		waitingJustSet: boolean;
	} = {
		...initialState(),
		paused: false,
		reason: "idle",
		lastOpenCount: 0,
		lastActiveGoalId: undefined,
		waiting: null,
		waitingJustSet: false,
	};

	// The agent's own exit. A blocked agent looks exactly like a lazy one from the loop's
	// side, so the loop cannot detect it — but the agent can say so: a person, or work it
	// started. One sentence of state, ended by the human's reply or by a wake.
	pi.registerTool({
		name: "todo_loop_block",
		label: "Block the todo loop",
		description:
			"Pause only when you need a person or are waiting on work you already started and continuing would mean inventing work. The human sees your reason. Their reply or a wake from that work resumes the loop.",
		// Without a snippet pi leaves the tool out of the prompt's `<tools>` summary; it is
		// still in the request's tool array, but a model reading the prompt summary does not
		// see the exit until the nudge names it. The exit must not be hidden that way.
		promptSnippet: "Pause the todo loop until a person replies or a job finishes",
		promptGuidelines: [
			"Use todo_loop_block when you cannot proceed on the open todo tasks — because you need a person (a decision, a review, a credential) or because you are waiting on work you already started, such as a background subagent, which will tell you when it finishes. Name what you are waiting for. If the choice is yours to make, pick the reasonable option and say what you assumed instead; do not use it to end work you could finish yourself. While something you started is still running, block once and wait to be woken — do not poll the todo list or the job's status to look busy.",
			"Before you ask the user for information, a decision, or approval, call todo_loop_block first. Then ask the question in your reply.",
		],
		parameters: {
			type: "object",
			properties: {
				reason: {
					type: "string",
					description: "What you are waiting for, or what you need from a person, in one sentence.",
				},
			},
			required: ["reason"],
			additionalProperties: false,
		},
		async execute(_id: any, params: any, _signal: any, _onUpdate: any, ctx: SessionContext) {
			// The hooks respect the kill switch and pause; a tool must not be the one
			// surface that keeps talking after the extension was switched off.
			if (isDisabled(ctx) || state.paused) {
				return {
					content: [
						{ type: "text", text: "The todo loop is not running in this session, so there is nothing to block." },
					],
					details: undefined,
				};
			}
			// Model-authored and rendered in the TUI: one line, bounded, no control characters.
			// `\p{Cc}` covers C0 and C1 (U+0085 NEL and U+009B CSI included); the slice is by
			// code point, so a cut at the limit cannot split a surrogate pair.
			const cleaned = String(params?.reason ?? "")
				.replace(/\p{Cc}+/gu, " ")
				.replace(/\s+/g, " ")
				.trim();
			const reason = [...cleaned].slice(0, 200).join("");
			if (reason === "") {
				return {
					content: [
						{
							type: "text",
							text: "todo_loop_block needs a reason: one sentence saying what you are waiting for, or what you need from a person.",
						},
					],
					details: undefined,
				};
			}
			const snapshot = readSnapshot(branchEntries(ctx));
			state.waiting = { reason, anchor: snapshot.anchor };
			state.waitingJustSet = true;
			state.reason = `waiting: ${reason}`;
			ctx.ui?.notify?.(`todo-loop: waiting — ${reason}`, "info");
			return {
				content: [
					{
						type: "text",
						text: `The loop is stopped until a person replies or the work you named wakes you; the human sees: ${reason}. Do not look for other work in the meantime.`,
					},
				],
				details: undefined,
			};
		},
	});

	pi.on("context", async (event: any, ctx: SessionContext) => {
		if (isDisabled(ctx) || state.paused) return undefined;
		// A hook that rewrites an unknown payload into a one-message request is
		// worse than doing nothing; leave the request alone.
		if (!Array.isArray(event?.messages)) return undefined;

		const original = event.messages as unknown[];
		const record = (message: unknown): Record<string, unknown> | null =>
			typeof message === "object" && message !== null ? (message as Record<string, unknown>) : null;
		const isMarker = (message: unknown): boolean => record(message)?.customType === MARKER_TYPE;
		// pi projects every role except these to a user-role message in the request.
		const NON_USER_ROLES = new Set(["assistant", "toolResult", "system", "tool"]);
		const isUserRole = (message: unknown): boolean => {
			const role = record(message)?.role;
			return typeof role === "string" && !NON_USER_ROLES.has(role);
		};

		// Nothing is ever *added* to a request: the prompt the human sends, and every
		// tool turn, go out exactly as built. The one thing this hook may do is remove
		// the marker this extension itself appended, when it would sit next to a human
		// message and project to `user → user` — an adjacency pi's providers reject, and
		// one the extension created. Between two assistant turns the marker stays: it is
		// the glue that keeps that pair alternating.
		const neighbour = (list: unknown[], from: number, step: number): unknown => {
			for (let index = from; index >= 0 && index < list.length; index += step) {
				if (!isMarker(list[index])) return list[index];
			}
			return undefined;
		};
		const kept = original.filter((message, index, list) => {
			if (!isMarker(message)) return true;
			// Keep only the first marker of a run: that is what preserves
			// `assistant → marker → assistant`, while testing the literal neighbours drops
			// the whole run and leaves two assistant turns adjacent.
			if (isMarker(list[index - 1])) return false;
			const previous = neighbour(list, index - 1, -1);
			const next = neighbour(list, index + 1, 1);
			// Drop it only when it would project to `user → user`: next to a human message,
			// on either side. A marker at the tail is the nudge itself — dropping it would
			// leave the continuation request ending on an assistant turn.
			return !isUserRole(previous) && !isUserRole(next);
		});

		return kept.length === original.length ? undefined : { messages: kept };
	});

	// /goals can change scope while idle. Compare the same scope before and after
	// this turn's tools, not the one that happened to be active last turn.
	const rememberOpenTasks = (snapshot: Snapshot): void => {
		state.lastOpenCount = snapshot.invalidGoalScope ? 0 : snapshot.open.length;
		state.lastActiveGoalId = snapshot.activeGoalId;
	};
	pi.on("turn_start", (_event: unknown, ctx: SessionContext) => {
		if (isDisabled(ctx) || state.paused) {
			state.lastOpenCount = 0;
			return;
		}
		rememberOpenTasks(readSnapshot(branchEntries(ctx)));
	});

	pi.on("turn_end", async (event: any, ctx: SessionContext) => {
		if (isDisabled(ctx) || state.paused) {
			// No hook state is maintained while the loop is off. A block's own turn that ends
			// here can never be consumed later, so forget the exemption rather than let it
			// swallow the next genuine wake.
			state.waitingJustSet = false;
			return undefined;
		}
		const snapshot = readSnapshot(branchEntries(ctx));
		const toolResults = Array.isArray(event?.toolResults) ? (event.toolResults as unknown[]) : [];
		const toolResultCount = toolResults.length;
		// A reply or a tool wake ends the wait even if the tool guard prevents a nudge.
		// Only the block's own turn is exempt, even if reported without tool results.
		if (state.waiting !== null && state.waiting.anchor !== snapshot.anchor) {
			state.waiting = null;
			state.reason = "resumed by user";
		} else if (toolResultCount > 0 && !state.waitingJustSet) {
			state.waiting = null;
		}
		state.waitingJustSet = false;

		// A tool turn interrupts consecutive stops even if tool discovery fails.
		if (toolResultCount > 0) state.settleRun = 0;
		// `turn_end` fires for every assistant response, including one that ended in a
		// tool call. Such a turn already causes pi's next request, so a continuation
		// would be redundant — and counting it as a round spends the budget on work the
		// loop did not cause. Only a settle (no tool results) can spend a round.
		//
		// A tool turn is *work*, so it clears the stall counter and re-arms the block
		// hint: an agent that keeps working is not stuck, and a later stall is a new
		// question rather than a repeat of the old one.
		// A list that empties in a turn whose only tool calls were `todo` is the loop's success
		// state and its failure state at once. Never police it — but do not launder the trust.
		// Count *calls*, not snapshot rows: rpiv-todo keeps deleted tasks as tombstones in every
		// later snapshot, so counting rows would fire on a completion two turns after a deletion
		// and would count the same tombstone once per call.
		const sameScope = !snapshot.invalidGoalScope && state.lastActiveGoalId === snapshot.activeGoalId;
		if (sameScope && snapshot.open.length === 0 && state.lastOpenCount > 0 && toolResultCount > 0) {
			const names = toolResults.map((result) => String((result as Record<string, unknown>)?.toolName ?? ""));
			if (names.every((name) => name === "todo")) {
				const actions = toolResults.map((result) =>
					String(((result as Record<string, unknown>)?.details as Record<string, unknown> | undefined)?.action ?? ""),
				);
				const known = actions.some((action) => action !== "");
				const deleted = actions.filter((action) => action === "delete").length;
				const line =
					deleted > 0
						? `${plural(deleted, "task")} ${deleted === 1 ? "was" : "were"} deleted rather than completed in the turn that emptied the list. A deleted task is not finished work, so check the work before trusting the result.`
						: actions.includes("clear")
							? "the todo list was cleared in the turn that emptied it, so nothing there was completed. Check the work before trusting the result."
							: known
								? ""
								: "the todo list emptied in a turn that only ran the todo tool, and its result carries no task list, so there is no way to tell whether tasks were finished or deleted. Check the work before trusting the result.";
				if (line !== "") ctx.ui?.notify?.(`todo-loop: ${line}`, "warning");
			}
		}
		// Keep the last observation as a fallback when no turn_start is delivered.
		rememberOpenTasks(snapshot);

		// A missing tool prevents a continuation, not a warning about an observed deletion.
		const guard = continuationGuard(snapshot);
		if (guard) {
			const { reason } = guard;
			if (state.reason !== reason) {
				state.reason = reason;
				ctx.ui?.notify?.(`todo-loop: ${reason}`, "info");
			}
			return undefined;
		}
		const config = loadConfig(configPath);
		if (toolResultCount > 0) {
			if (String(event?.outcome) !== "completed") {
				state.reason = `stopped: turn outcome was ${String(event?.outcome)}`;
				return undefined;
			}
			return undefined;
		}

		// The agent stopped to wait. Nothing continues until the human replies — their next
		// message is a new anchor, so the block clears itself — or until it is woken.
		if (state.waiting !== null) {
			const waiting = `waiting: ${state.waiting.reason}`;
			if (state.reason !== waiting) {
				state.reason = waiting;
				ctx.ui?.notify?.(`todo-loop: ${waiting}`, "info");
			}
			return undefined;
		}

		const decision = decide({
			outcome: String(event?.outcome),
			toolResultCount,
			activeGoalId: snapshot.activeGoalId,
			signature: snapshot.signature,
			openCount: snapshot.open.length,
			taskCount: snapshot.tasks.length,
			anchor: snapshot.anchor,
			state,
			config,
		});

		if (!decision.continue) {
			const previous = state.reason;
			Object.assign(state, decision.next, { reason: decision.reason });
			// A stop is otherwise silent until someone runs /todoloop.
			if (previous !== decision.reason) ctx.ui?.notify?.(`todo-loop: ${decision.reason}`, "info");
			return undefined;
		}

		// Build the proposal before committing the counters: a throw here (or a
		// proposal pi rejects) must not leave `/todoloop` reporting a round that
		// never happened.
		const entries = Array.isArray(event?.entries) ? (event.entries as unknown[]) : [];
		const next = decision.next;
		const proposal = {
			continue: true,
			entries: [
				...entries,
				{
					type: "custom_message",
					customType: MARKER_TYPE,
					content: decision.verifyGoal ? MARKER_BODY_VERIFY : decision.hint ? MARKER_BODY_HINT : MARKER_BODY,
					display: false,
				},
			],
		};

		Object.assign(state, next, { reason: decision.reason });
		// With no cap by default, a runaway must still become visible. `staleSettles` counts
		// settles since the list last changed and tool turns do not clear it, so this also
		// catches the model this package exists for: tools running, list frozen.
		if (next.staleSettles > 0 && next.staleSettles % 10 === 0) {
			const open = snapshot.open.length;
			const pending = decision.verifyGoal
				? "goal verification is still pending"
				: `${open} ${open === 1 ? "task is" : "tasks are"} still open`;
			const left = config.maxRounds === null ? 0 : config.maxRounds - next.rounds;
			const brake =
				config.maxRounds === null
					? "Run /todoloop pause to stop it, or set maxRounds in ~/.pi/agent/todo-loop.json to limit how often it continues"
					: left <= 0
						? `Your limit is ${config.maxRounds} continuations per message and this message has used ${next.rounds}, so it stops on the next reply`
						: `Your limit is ${config.maxRounds} continuations per message and this message has used ${next.rounds}, so it can continue ${left === 1 ? "once more" : `${left} more times`}`;
			ctx.ui?.notify?.(
				`todo-loop: the agent has replied ${next.staleSettles} times without updating the todo list, and ${pending}. It keeps being asked to continue. ${brake}`,
				"warning",
			);
		}
		return proposal;
	});

	pi.registerCommand("todoloop", {
		description: "Show or control the todo-driven continuation loop",
		getArgumentCompletions: completeArgument,
		handler: async (args: string, ctx: SessionContext) => {
			const raw = (args ?? "").trim();
			const command = parseCommand(raw);
			const rest = raw.toLowerCase().split(/\s+/).slice(1);
			const config = loadConfig(configPath);

			if (command === "pause") {
				state.paused = true;
				state.reason = "paused by user";
				ctx.ui?.notify?.("todo-loop: paused in this session", "info");
				return;
			}
			if (command === "resume") {
				state.paused = false;
				state.reason = "resumed by user";
				ctx.ui?.notify?.("todo-loop: resumed", "info");
				return;
			}
			if (command === "reset") {
				Object.assign(state, initialState(), {
					paused: state.paused,
					reason: "counters reset",
					waiting: null,
					waitingJustSet: false,
				});
				ctx.ui?.notify?.("todo-loop: counters reset", "info");
				return;
			}

			if (command !== "" && !COMMAND_NAMES.includes(command)) {
				ctx.ui?.notify?.(
					`todo-loop: unknown argument "${command}"; use ${COMMAND_USAGE}`,
					"warning",
				);
			} else if (rest.length > 0) {
				ctx.ui?.notify?.(
					`todo-loop: ignoring extra arguments "${rest.join(" ")}"; use ${COMMAND_USAGE}`,
					"warning",
				);
			}

			const snapshot = readSnapshot(branchEntries(ctx));
			// A new request can block or pause before decide() gets a chance to reset
			// its budget. Report only this message's counts without mutating loop state.
			const counters = state.anchor === snapshot.anchor ? state : initialState();
			const waitingNow = state.waiting !== null && state.waiting.anchor === snapshot.anchor;
			const mode = isDisabled(ctx)
				? "DISABLED (kill-switch present)"
				: state.paused
					? "PAUSED"
					: continuationGuard(snapshot)?.mode ?? (waitingNow
						? "waiting (your reply, or whatever it is waiting for, resumes the loop)"
						: state.reason.startsWith("stopped:")
							? "stopped (your next message restarts the count)"
							: "active");
			ctx.ui?.notify?.(
				[
					`todo-loop ${mode}`,
					`asked to continue: ${counters.rounds}${config.maxRounds === null ? " (no limit)" : ` of ${config.maxRounds}`}`,
					`replies since the todo list last changed: ${counters.staleSettles}`,
					// Only while it still belongs to this message: the human's next one
					// resumes the loop even though the reason is still in memory.
					...(waitingNow ? [`waiting: ${(state.waiting as { reason: string }).reason}`] : []),
					...(snapshot.activeGoalId === undefined ? [] : [snapshot.open.length ? "phase: goal tasks" : "phase: goal verification"]),
					`tasks open: ${snapshot.open.length} of ${snapshot.tasks.length}`,
					`counting from: your message ${snapshot.anchor || "(none yet)"} — a new message restarts the count`,
					`last: ${waitingNow ? `waiting: ${(state.waiting as { reason: string }).reason}` : state.reason}`,
					`config ${configPath}`,
				].join("\n"),
				"info",
			);
		},
	});
}

