/**
 * Loop policy: the pure decision function.
 *
 * Everything that can loop forever lives here, so it can be unit-tested without
 * running a model. `index.ts` only adapts pi events into `DecisionInput` and
 * applies the result.
 */

export interface LoopState {
	/** Continuations started since the last human message. */
	rounds: number;
	/**
	 * Assistant turns since the last tool turn. A stop that follows exactly one other stop —
	 * `settleRun === 2` — is the one-request-one-stop shape the hint asks about.
	 */
	settleRun: number;
	/** Task signature at the previous decision, to detect list changes. */
	lastSignature: string;
	/** Settles since the list last changed. Drives the every-tenth warning to the human. */
	staleSettles: number;
	/** Id of the user message the current budget belongs to. */
	anchor: string;
}

export interface LoopConfig {
	/** Continuations allowed per human message; `null` means no limit. */
	maxRounds: number | null;
}

export const DEFAULTS: LoopConfig = {
	// No cap by default: the loop ends when the list clears, the agent asks for a person,
	// or you stop it. Set a number to bound what one message of yours can cost.
	maxRounds: null,
};

export type DecisionInput = {
	/** `turn_end` outcome: "completed" is the only value that may continue. */
	outcome: string;
	/** Number of tool results in the turn that just ended. */
	toolResultCount: number;
	/** Active goal, if any; a clear task list then needs verification. */
	activeGoalId?: number;
	/** Current scoped task signature, empty when no list or active goal. */
	signature: string;
	/** Open (pending or in_progress) task count. */
	openCount: number;
	/** Total tracked task count, used only for the stop reason. */
	taskCount: number;
	/** Id of the newest human message on the branch. */
	anchor: string;
	state: LoopState;
	config: LoopConfig;
};

export interface Decision {
	/** True when the caller should request another turn. */
	continue: boolean;
	/** Use the fixed goal verification nudge instead of either task nudge. */
	verifyGoal: boolean;
	/** State to persist even on a stop. */
	next: LoopState;
	reason: string;
	/**
	 * True when this continuation should carry the "if you cannot proceed — you need a
	 * person, or you are waiting on work you started — call todo_loop_block" clause: the
	 * first settle since real progress that did not move the list. One request, not a series.
	 */
	hint: boolean;
}

/**
 * A stop keeps the counters. Only a new human message starts a new budget: a cap
 * or cap stop that cleared them would re-arm the full budget on the next
 * `turn_end` under the same anchor (another extension's continuation, a provider
 * retry). A queued human message is a new anchor by definition, so it resets the
 * budget the ordinary way.
 */
function stop(state: LoopState, reason: string): Decision {
	return { continue: false, next: { ...state }, verifyGoal: false, hint: false, reason };
}

/**
 * Decide whether to continue.
 *
 * Order matters: a new human message resets the budget before anything else, so
 * a long conversation cannot inherit the previous turn's spent rounds.
 */
export const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

export function decide(input: DecisionInput): Decision {
	const { state, config } = input;

	// A new human message owns a fresh budget.
	let current: LoopState =
		input.anchor !== state.anchor
			? {
					...state,
					rounds: 0,
					settleRun: 0,
					lastSignature: "",
					staleSettles: 0,
					anchor: input.anchor,
				}
			: { ...state };

	if (input.outcome !== "completed") {
		return stop(current, `stopped: turn outcome was ${input.outcome}`);
	}
	const verifyGoal = input.activeGoalId !== undefined && input.openCount === 0;
	if (input.openCount === 0 && !verifyGoal) {
		return stop(current, input.taskCount > 0 ? "stopped: list is clear" : "stopped: no list");
	}

	const progressed = input.toolResultCount > 0 || input.signature !== current.lastSignature;
	if (progressed) {
		current.staleSettles = 0;
	} else {
		current.staleSettles += 1;
	}

	// Every settle counts; a tool turn resets the run. `settleRun === 2` is exactly "it stopped,
	// we sent one request, and it stopped again" — the shape the hint asks about. A list change
	// is progress, so it is not asked there either, and the run keeps growing, so one stall asks
	// once rather than on every stop.
	current.settleRun += 1;
	const hint = !verifyGoal && current.settleRun === 2 && !progressed;
	const pending = verifyGoal ? "goal verification pending" : `${plural(input.openCount, "task")} still open`;

	if (config.maxRounds !== null && current.rounds >= config.maxRounds) {
		const stale =
			current.staleSettles >= 2 ? `, no todo change for ${current.staleSettles} replies` : "";
		// A hint that comes due on the cap round has no continuation left to ride in.
		// Do not drop it silently: the human reads the reason, and the agent may be
		// blocked rather than done.
		const stalled = hint ? ", the agent may need you" : "";
		return stop(
			current,
			`stopped: ${plural(config.maxRounds, "continuation")} used, ${pending}${stale}${stalled}`,
		);
	}

	current.rounds += 1;
	current.lastSignature = input.signature;
	const of = config.maxRounds === null ? "" : `/${config.maxRounds}`;
	return {
		continue: true,
		next: current,
		verifyGoal,
		hint,
		reason: `continuing: ${pending}, continue ${current.rounds}${of}`,
	};
}

export function initialState(): LoopState {
	return { rounds: 0, settleRun: 0, lastSignature: "", staleSettles: 0, anchor: "" };
}
