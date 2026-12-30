/**
 * Shared harness for the hook-level suites: a stub `pi`, a mutable branch, and a
 * scripted context. No model, no network, no real session.
 *
 * Kept out of `*.test.ts` so both `index.test.ts` and `state-machine.test.ts` can
 * drive the same object and `test/docs.test.ts` does not count these helpers as
 * tests.
 */

import { existsSync, mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import todoLoop, { MARKER_TYPE, type ArgCompletion } from "../../src/index.ts";

type Handler = (event: any, ctx: any) => Promise<any> | any;

export interface Harness {
	/** The branch `ctx.sessionManager.getBranch()` returns. Mutate it to script state. */
	branch: unknown[];
	handlers: Record<string, Handler[]>;
	commands: Record<
		string,
		{ handler: Handler; getArgumentCompletions?: (prefix: string) => ArgCompletion[] | null }
	>;
	/** Tools the extension registered, by name — `todo_loop_block` lives here. */
	tools: Record<string, any>;
	/**
	 * What `pi.getActiveTools()` reports. Set `list` to drop `todo` for a subagent (or to a
	 * non-array to test the unknown shape), `report: false` to return undefined, `throws` to throw.
	 */
	activeTools: { list: unknown; report: boolean; throws: boolean; missing: boolean };
	notices: string[];
	ctx: any;
	options: { dir: string; configPath: string; killSwitchGlobal: string; killSwitchLocal: string };
}

export const MARKER = MARKER_TYPE;

export const task = (id: number, status: string, subject = `task ${id}`): Record<string, unknown> => ({
	id,
	status,
	subject,
});

/** A branch with one human message and one todo snapshot. */
export function branchWith(tasks: unknown[]): unknown[] {
	return [
		{ type: "message", id: "user-1", message: { role: "user", content: "go" } },
		{ type: "custom", customType: "rpiv-todo-state", id: "todo-1", data: { tasks } },
	];
}

/**
 * A marker as pi projects it into `event.messages`: a `custom_message` entry arrives
 * with `role: "custom"`, not `role: "user"` (`createCustomMessage` in pi 1.11.0).
 * Using the real shape is what makes the alternation tests able to fail.
 */
export const marker = (): Record<string, unknown> => ({
	role: "custom",
	customType: MARKER_TYPE,
	content: "<todo_loop_continue/>",
	display: false,
});

export function harness(branch: unknown[], config?: Record<string, unknown>): Harness {
	const dir = mkdtempSync(join(tmpdir(), "todo-loop-test-"));
	const configPath = join(dir, "todo-loop.json");
	if (config !== undefined) writeFileSync(configPath, JSON.stringify(config));

	const notices: string[] = [];
	const handlers: Record<string, Handler[]> = {};
	const commands: Harness["commands"] = {};
	const tools: Record<string, any> = {};
	const activeTools: { list: unknown; report: boolean; throws: boolean; missing: boolean } = {
		list: ["read", "bash", "todo"],
		report: true,
		throws: false,
		missing: false,
	};

	const pi = {
		get getActiveTools() {
			if (activeTools.missing) return undefined;
			return () => {
				if (activeTools.throws) throw new Error("getActiveTools failed");
				return activeTools.report ? activeTools.list : undefined;
			};
		},
		on(name: string, handler: Handler) {
			(handlers[name] ??= []).push(handler);
		},
		registerCommand(name: string, definition: Harness["commands"][string]) {
			commands[name] = definition;
		},
		registerTool(definition: any) {
			tools[definition.name] = definition;
		},
	};

	const ctx = {
		cwd: dir,
		sessionManager: { getBranch: () => branch },
		ui: { notify: (message: string) => notices.push(message) },
	};

	const options = {
		dir,
		configPath,
		killSwitchGlobal: join(dir, "off-global"),
		killSwitchLocal: ".pi/off-local",
	};

	todoLoop(pi, options);
	return { branch, handlers, commands, tools, notices, ctx, options, activeTools };
}

/** Call a registered tool the way pi does: (toolCallId, params, signal, onUpdate, ctx). */
export async function callTool(h: Harness, name: string, params: unknown): Promise<any> {
	const tool = h.tools[name];
	if (!tool) throw new Error(`no tool registered as ${name}`);
	return tool.execute("call-1", params, undefined, undefined, h.ctx);
}

export async function run(h: Harness, event: string, payload: any): Promise<any> {
	let result: any;
	for (const handler of h.handlers[event] ?? []) result = await handler(payload, h.ctx);
	return result;
}

/** Append a task-state snapshot to the branch, as a real todo tool call would. */
export function setTasks(h: Harness, tasks: unknown[], goals?: unknown[]): void {
	h.branch.push({
		type: "custom",
		customType: "rpiv-todo-state",
		id: `todo-${h.branch.length}`,
		data: { tasks, goals },
	});
}

/** Append a human message, which changes the anchor. */
export function setHuman(h: Harness, text = "next"): void {
	h.branch.push({
		type: "message",
		id: `user-${h.branch.length}`,
		message: { role: "user", content: text },
	});
}

export function killSwitch(h: Harness, on: boolean): void {
	const path = h.options.killSwitchGlobal;
	if (on) writeFileSync(path, "");
	else if (existsSync(path)) unlinkSync(path);
}

export function projectKillSwitch(h: Harness, on: boolean): void {
	const path = join(h.ctx.cwd, ".pi", "off-local");
	if (on) {
		mkdirSync(join(h.ctx.cwd, ".pi"), { recursive: true });
		writeFileSync(path, "");
	} else if (existsSync(path)) {
		unlinkSync(path);
	}
}
