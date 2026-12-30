# Working on this repository

Instructions for anyone — human or coding agent — changing `@dumbmice/pi-todo-loop`. For what the extension
does and how to install it, read [README.md](README.md).

## Layout

```
src/index.ts              pi wiring: context, turn_start, turn_end, /todoloop
src/loop.ts               the pure decision policy (rounds, stalls, hint, anchor reset)
src/state.ts              reads rpiv-todo state off the session branch
src/config.ts             config load and coercion, defaults on any failure
test/loop.test.ts         decision policy: cap, stalls, hint, anchor reset, error outcomes
test/state.test.ts        branch reader: both shapes, recency preference, malformed input
test/config.test.ts       config coercion: clamps, garbage, below-1 values
test/index.test.ts        the pi-facing half through a stub `pi`: tail handling, kill switch, caps
test/scope-clear.test.ts pre-turn scope and clear warnings across idle switches
test/state-machine.test.ts the counters as a table of event sequences (the suite to extend)
test/helpers/harness.ts   the stub `pi`, mutable branch and scripted context those two share
test/fixture.test.ts      the same hooks over real captured lines (test/fixtures/branch.jsonl)
test/docs.test.ts         pins the version table, invariant map, reason table, config table, links
scripts/check-pack.mjs    asserts the published tarball contains what package.json promises
scripts/pack-json.mjs     reads `npm pack --json` in both shapes (array, object)
test/pack-json.test.ts    pins both shapes
docs/pi-api-alignment.md  every deliberate workaround over pi's documented extension API
docs/behaviour.md         how it behaves, precisely: markers, counters, stalls, the block tool, cost
README.md                 user-facing documentation (what it is, install, config, troubleshooting)
AGENTS.md                 this file
CONTRIBUTING.md           four-line pointer to this file (GitHub convention)
CHANGELOG.md              Keep a Changelog format, released and unreleased entries
package.json              scripts, engines, the files allow-list, pi.extensions entry point
tsconfig.json             the strict / noEmit settings used by typecheck
.github/workflows/        test.yml (Node 22.6, 22 and 24: ci, test, typecheck, pack)
```

## Requirements and commands

Node >= 22.19 (`engines`, the floor pi itself requires; the entry point is TypeScript and the test
runner uses `--experimental-strip-types`, which exists from 22.6). **If `npm test` fails with
`node: bad option: --experimental-strip-types`, a pre-22 node is first in `PATH`** — nvm's v20 shadows
pi's own node in a typical shell. `pretest` now says so instead of leaking the raw node error. Run the
publish (and the tests) with pi's node first:

```bash
export PATH="$HOME/.local/share/pi-node/current/bin:$PATH"
npm publish --access public
``` devDependencies stay limited to `typescript` and `@types/node`; the test
workflow installs with `npm ci`.

```bash
npm install        # devDependencies only: typescript, @types/node
npm test           # node:test, no model, no key, no network
npm run typecheck  # tsc -p tsconfig.json, strict
npm run pack:check # asserts src, docs, tsconfig, README, AGENTS, CONTRIBUTING, LICENSE, CHANGELOG ship

# one file, while iterating
node --experimental-strip-types --no-warnings --test test/loop.test.ts
```

There is no pi install and no build step: the source is TypeScript that pi loads directly, and
`npm run typecheck` resolves no pi types because the extension imports none.

## Design decisions worth preserving

These are the invariants the suite protects. Changing one means changing its test, any affected
README text, the matching `docs/pi-api-alignment.md` item (or marking that item inapplicable), and
adding a `CHANGELOG.md` line — all in the same commit.

- **A `todo`-only clear is announced, not policed.** The loop's success and failure states are the same
  observable; a warning is the most it may do about it.
- **The extension never writes task or goal text into a request.** The model reads state through
  the `todo` and `goal` tools' own results. Nothing here renders a subject, a status or an id, so there is no
  escaping to get wrong and no way for a task subject to forge an instruction. Keep it that way: a
  future "show the list in the prompt" feature reintroduces the whole sanitiser.
- **The `context` hook may remove a marker and must never add anything.** A marker is dropped when
  either non-marker neighbour is user-role (next to a human message, or in a run), because there it
  would project to `user → user`. A marker at the tail is the nudge and always stays: dropping it
  would leave the continuation ending on an assistant turn, which pi refuses to continue from. The
  test `no returned request ever contains two adjacent user-role messages` is the general statement;
  if you change the filter, run it first.
- **The marker body is one of three constants** in `src/index.ts`: `MARKER_BODY` (plain),
  `MARKER_BODY_HINT` (plain plus the `todo_loop_block` clause), and `MARKER_BODY_VERIFY` (check the
  active goal, always offering the block tool). None carries a round counter: a marker must not claim
  the loop is on round `n` after that chain ended. Counters live in memory and are reported by `/todoloop`.
- **The only *variable* agent-facing text is the nudge.** One of three fixed messages, appended once
  per continuation. No state block, no reminder, no per-request rewrite: the list is the agent's to
  read with the todo tool. The tool declaration (`todo_loop_block`) is constant and carries no task
  state, but it is in every request — count it in cost claims: the declaration plus the one-line
  `<tools>` snippet and the `<rules>` guidelines, including a separate rule to block before asking the user. It
  declares a `promptSnippet` and a guideline that names it, because pi only shows a tool in the
  prompt's `<tools>` list when a snippet exists; without one the exit is in the tool array but absent
  from that summary. The non-assistant constraint is pi's `turn_end` projection check, not the request (register
  item 3) — do not re-derive a coupling between the two.
- **One entry per continuation is a floor, not a choice.** pi has no `resume()` that appends nothing.
  Do not try to reach zero entries; keep the single `custom_message` with `display: false`.
- **The marker `customType` is a stable literal.** The tail check must keep recognising markers written
  by earlier builds; do not derive it from the package name or version.
- **Task state is read from the branch on every turn.** No in-memory cache of the list, no
  `session_compact` resync handler: memory would drift across forks and compaction. Loop state
  (counters, anchor, pause) *is* in memory, and a restart necessarily starts a new budget.
- **The decision is a pure function.** `decide()` in `src/loop.ts` takes a value and returns a value.
  It must stay free of pi, filesystem and time so the caps can be tested exhaustively.
- **Only a settle spends a round.** `turn_end` fires for every assistant response, including one that
  ended in a tool call; those already cause pi's next request, so the hook returns before deciding. A
  round, a marker and a stall are therefore always about a turn that would have ended the run.
- **A tool turn spends no round and resets `settleRun`, whatever its outcome** — an errored or aborted
  one also records the stop. Tool turns already cause pi's next request, so they must not consume a
  round; because they are work, the stop right after one is not asked about, and the stop after that is.
- **Nothing stops the loop for being quiet.** There is no strike limit: `settleRun === 2` decides when
  the task nudge names `todo_loop_block` — the second consecutive stop with no work between them and no list
  change, once per run of settles, the one shape the question answers. A blocked agent and a lazy
  one are indistinguishable from here, so the agent is asked rather than judged. With the required
  tools present, stops are a clear standalone list with no active goal, a cap, an error,
  `todo_loop_block`, and your pause or kill switch. There is no cap by default, so a stall that
  never resolves warns every tenth settle
  instead of ending the run.
- **A stop keeps the counters; only a new human message resets them.** Clearing `rounds` / `staleSettles` on
  stop re-arms a full budget on the next `turn_end` under the same anchor (another extension's
  continuation, a provider retry). The anchor comparison is the only *automatic* reset;
  `/todoloop reset` and process start clear the counters explicitly. A queued human message is a
  new anchor, so it resets the budget the ordinary way.
- **Open means "not finished".** `CLOSED_STATUSES` is an exclusion list (`completed`, `deleted`), not an
  allow-list: a status the todo tool adds later must not make a task vanish and the loop report the
  list clear while work remains.
- **Count one scope.** Only tasks linked to the active goal count; without one only standalone tasks
  count. An active goal with no open tasks needs verification, even without a list. This spends the
  same budget; the goal id changes the signature, not the anchor. `todo`, `goal` and `todo_loop_block` must be
  explicitly available for either phase of an active goal.
- **The newer of the two task arrays wins.** Custom entry and toolResult fallback are compared by branch
  position, not by type preference; preference by type would serve a stale list forever if the tool
  stopped writing custom entries partway through a session. Only the latest valid custom snapshot
  supplies goal scope, regardless of which shape supplies the tasks.
- **No todo tool in the session, no loop.** A delegated subagent gets a strict tool allowlist that
  drops `todo` while its forked branch still carries the parent's list, so it can never satisfy a
  nudge — one child collected 335 of them. after the kill-switch and pause check, `turn_end` asks
  `pi.getActiveTools()` and stays inert (`stopped: no todo tool in this session`) when `todo` is
  absent. An older host without
  `getActiveTools` counts as present for standalone work only.
- **No runtime dependencies.** The only imports are `node:` builtins. Argument validation, config
  parsing and rendering are hand-written for that reason.
- **Fail soft at the boundary.** Parsing a branch, a config file or an entry never throws: malformed
  input degrades to "no list" or to defaults. A thrown boundary handler is reported and the turn
  continues, but the loop would then stop silently — inert is better than loud.
- **Nothing is written.** No files, no network, no process execution. The only reads are the optional
  config, the two kill-switch paths and the session branch.
- **The kill switch is checked in the context and turn hooks and in `todo_loop_block`'s `execute`.** It cannot remove
  the tool from the prompt: pi builds `<tools>`/`<rules>` from the registration, so a disabled session
  still advertises an exit that will be refused. Disabling takes effect on the next request, without
  `/reload`.
- **No pi type import; `pi: any` at the registration boundary.** Contexts the file reads are typed
  structurally (`SessionContext`). Adding the pi types would make a dependency out of a package that
  deliberately has none.

## Invariant → test map

Find the invariant you are touching, run the case that pins it, and add a neighbour if your change
introduces an edge.

| Invariant | Pinned by |
|---|---|
| invalid or missing goal ownership stops continuation | `orphaned goal tasks stop continuation until a consistent snapshot returns`, `invalid goals cannot trigger repeated verification` |
| every tool turn breaks a stall, even when tool lookup fails | `a guarded tool turn interrupts the stall hint sequence` |
| goal scope follows the latest custom state, including with newer tool results | `only standalone tasks count without an active goal`, `only the active goal counts and switching empty goals changes the signature`, `a newer todo result updates tasks without losing the latest custom goal scope` |
| active goals require all three tools and verify even with no tasks | `active goals require todo, goal and block tools even with tasks open`, `an active goal verifies only when it has no open tasks`, `adding missing goal work returns to task nudges and completing the goal ends verification` |
| verification uses one fixed marker and shares continuation safeguards | `goal verification is one constant hidden marker with the usual context filtering`, `goal verification respects failures and the cap after anchor reset`, `state machine: goal verification shares the task budget and a tool turn costs nothing`, `state machine: goal verification honours a block until a new human message`, `a stalled goal warns about verification rather than zero open tasks` |
| standalone work continues only while items are open | `continues while work is open and the turn did work`, `stops when the list is clear`, `stops when there is no list at all` |
| error and aborted outcomes never continue | `never continues on an error or aborted turn` |
| the hint asks on the second consecutive stop, once per run of settles | `the hint asks exactly one stop after the last one`, `state machine: the block clause asks on the second consecutive stop, and once per run` |
| a tool turn restarts the hint run, so a tool-heavy stall is still asked | `state machine: a tool turn restarts the clause run, so a tool-heavy stall is still asked` |
| the first sighting of a list is progress, not a stall | `the first sighting of a list counts as progress, not a stall` |
| a list change is progress, so it is never asked about | `a list change is progress, so it is not asked about` |
| no cap by default; a configured cap stops the loop | `no round cap by default`, `a configured round cap stops the loop`, `config caps are honoured` |
| a new human message resets the budget, including in status before a decision | `a new human message resets the budget`, `state machine: a new message that immediately blocks reports fresh counters`, `state machine: blocking on the same message keeps both counters`, `state machine: a new message reports zero counters before the first decision even when paused` |
| a stop keeps the counters for the anchor, and a new message clears them | `a stop keeps the counters, so a cap stays shut for the same anchor`, `a new human message after a stop starts a fresh budget`, `the round cap is sticky for one human message` |
| the newest custom entry wins over older ones | `reads the newest rpiv-todo custom entry` |
| the toolResult fallback works and loses to the custom entry | `falls back to todo toolResult details`, `prefers the custom entry over the toolResult fallback` |
| the anchor is the newest `role:"user"` message without a `customType` — not assistant, toolResult, our own marker, or another extension's custom user message | `anchor is the newest human message id, ignoring assistant and toolResult`, `our own projected marker never becomes the anchor`, `a user message without an id anchors on its position` |
| `deleted` tasks leave list, open set and signature | `deleted tasks are excluded from tasks, open and signature` |
| malformed entries degrade to the empty snapshot | `malformed or missing state degrades to the empty snapshot` |
| a status change moves the signature | `signature changes when a status changes` |
| a record with neither a label nor a status is not a task, and arrays are not tasks | `a record with neither a label nor a status is not a task`, `an array element is not a task` |
| only a `todo` tool's own shapes are read | `a foreign custom entry or toolResult carrying tasks is ignored` |
| an unknown status counts as open, and status text is normalised | `an unknown status counts as open, not as done`, `status is normalised, so a differently-cased value still closes` |
| ids are made distinct: a synthetic or colliding id moves to a free number, a unique real id is never renumbered | `a positional id never shadows a real one`, `duplicate ids in the source are made distinct`, `a synthetic id never renumbers a real one, even when it comes first` |
| a task without a usable id falls back to its position | `a task without a usable id falls back to its position, not to being dropped`, `a null or empty id falls back to the position instead of colliding on 0` |
| the newer shape wins, in either order | `the newer of a custom entry and a toolResult wins, in either order` |
| a malformed context payload is not rewritten | `context leaves a malformed payload alone instead of rewriting it` |
| either kill switch disables both hooks | `the global kill switch disables both hooks`, `the project-local kill switch disables both hooks` |
| only a settle spends a round: tool turns cost nothing | `a turn that ran tools spends no round and appends no marker` |
| a tool turn restarts the hint run, so a tool-heavy stall is still asked | `tool turns spend no round, clear the stall, and restart the hint's run` |
| only the first nudge that did not move the list names the block tool | `only the first nudge that did not move the list names todo_loop_block` |
| `todo_loop_block` stops the loop and reports the reason | `todo_loop_block stops the loop until a reply or a wake, and reports the reason` |
| a block without a reason is refused | `a block without a reason is refused and does not stop the loop` |
| the human's next message clears the block | `the human's next message clears the block` |
| a wake clears the block, and the block's own tool turn does not | `a block ends when the session is woken, not only when the human speaks`, `state machine: a wake ends the block and the loop continues in the same message` |
| a block whose own turn lands while the loop is off does not eat the next wake | `a block that ends while paused does not eat the next wake`, `state machine: a block whose own turn lands while paused still ends on the wake`, `state machine: a block whose own turn lands under the kill switch still ends on the wake` |
| the description, the parameter and the post-block result all allow waiting | `the block tool declares a prompt snippet and a self-naming guideline`, `todo_loop_block stops the loop until a reply or a wake, and reports the reason` |
| the nudge's second reason (waiting on work) is documented and pinned | `the nudge's second reason is described where the nudge is described`, `only the first nudge that did not move the list names todo_loop_block` |
| the block stops the loop and the next human message resumes it, end to end | `state machine: the agent asks for a person: the loop stops until the human answers` |
| a block survives pause and resume, and reset clears it | `state machine: a block survives pause and resume, and reset clears it`, `/todoloop reset clears a pending block` |
| the block's tool turn costs no round, and no marker is written after it | `state machine: the block call's tool turn costs no round, and the settle after it stops` |
| a model-authored reason is flattened and bounded | `a reason is flattened to one line and bounded` |
| the kill switch silences the block tool too | `the kill switch also silences todo_loop_block` |
| a session without the todo tool is never nudged, even with an inherited list; the loop is inert until the tool returns | `a session without the todo tool is never nudged, even with an inherited list open`, `state machine: without the todo tool the loop is inert even with an inherited list open`, `state machine: regaining the todo tool resumes the loop`, `a session without the todo tool is never continued and spends no round` |
| an unknown tool list (missing API, undefined, non-array, throwing) keeps the standalone loop running | `an unknown tool list keeps the normal behaviour` |
| a disabled or paused session stays silent even without the todo tool, and PAUSED outranks inert | `a disabled session stays silent even without the todo tool`, `a paused session stays silent and reports PAUSED, not inert, without the todo tool` |
| a tool wake ends the block even if the tool guard stops the block's own turn or the wake | `a block whose own turn lands without the todo tool still ends on the wake`, `a tool wake clears a verification block even when the tool lookup fails` |
| the block tool declares a prompt snippet, a self-naming guideline and a separate block-before-asking rule in `<rules>` | `the block tool declares a prompt snippet and a self-naming guideline` |
| a paused loop refuses the block tool and stays silent | `a paused loop refuses todo_loop_block and stays silent` |
| Tab completion offers exactly the arguments the parser accepts, and only the first word | `/todoloop Tab completion is registered and filters the argument by prefix`, `/todoloop completes only arguments its parser accepts` |
| an uncapped runaway warns every tenth no-progress settle | `an uncapped runaway warns every tenth settle that changes nothing` |
| the warning counts replies since the list changed, not replies in a row | `the warning counts replies since the list changed, not replies in a row` |
| emptying the list by deleting tasks warns; by completing them does not | `a list emptied by deleting its tasks is announced`, `a list emptied by ticking finished tasks is silent`, `an older tombstone does not make a completion look like a deletion` |
| turn_start captures idle scope changes before the first mutation | `the first standalone clear after an idle goal pause is announced`, `a clear with no open tasks at turn start is silent`, `a scope switch during the turn does not announce a clear` |
| clear and deletion warnings compare open tasks only within the same scope | `a missing block tool cannot suppress a goal clear warning`, `switching task scopes does not announce a clear or deletion`, `clearing open tasks within the same goal is announced`, `a turn that clears the list with the todo clear action is announced` |
| a stall clause that lands on the cap round is reported, not dropped | `a cap that lands on the bare stall names it in the reason` |
| the next human message clears the block and the stale `last:` | `the human's next message clears the block` |
| a continuation appends one hidden `custom_message` with a constant body and preserves prior proposals | `turn_end requests one turn with a hidden marker when work is open` |
| a malformed event payload does not throw | `turn_end tolerates a malformed event payload instead of throwing` |
| clamped and invalid config values fall back | `numbers are clamped so a typo cannot defeat the cap it configures`, `a value below 1 is treated as invalid, not as zero`, `valid fields override, invalid ones are ignored` |
| an errored or aborted turn is never continued | `turn_end stops on an errored or aborted turn and does not spend a round` |
| the cap and pause gate the loop at the hook level | `the round cap is sticky for one human message`, `pause stops the continuation and the marker cleanup` |
| the prompt is never rewritten with task state | `the prompt is never rewritten with task state`, `context removes a marker next to a human message and adds nothing` |
| an ordinary request comes back untouched | `an ordinary request is not touched at all`, `a request with no markers and no continuation is never rewritten` |
| a human's own message is never edited | `the human's own message is left exactly as sent` |
| a marker next to a human message is removed; markers between assistant turns stay | `a marker after a human message is dropped, not merged`, `a marker between an assistant turn and a human message is dropped`, `a marker between two assistant turns is left alone` |
| the tail marker survives as the nudge | `the tail marker is the nudge and is left alone`, `a run of markers at the tail keeps one, so the nudge survives` |
| a real continuation request ends on a marker and gains nothing | `the context hook keeps real markers and adds nothing to the request`, `the captured markers are the shape the context hook looks for` |
| the docs match the code | `the pi snapshot constant appears in the README and the register`, `the verification date appears in the README and the register`, `the tested rpiv-todo version is recorded in both places`, `the CHANGELOG documents the version in package.json`, `every README link target inside the repository exists`, `every test name the invariant map cites actually exists`, `every stop reason the code can report appears in the README table`, `the README configuration table states every default, not just the numbers` |


## Adding or changing a continuation rule

1. Put the logic in `decide()` (`src/loop.ts`), not in the hook. The hook only adapts events and
   applies the returned state. Add a row to `SCENARIOS` in `test/state-machine.test.ts` for the new
   behaviour before touching prose.
2. Add the field to `LoopState` or `DecisionInput` if new information is needed, and make it
   default-safe: a session recorded by an older build must still decide sensibly.
3. Add cases to `test/loop.test.ts`: the new rule, its boundary, and the ordering against the reset
   and cap rules. Order matters — the anchor reset runs before every other check.
4. Add a user-visible line to the `/todoloop` status if an operator needs to see it.
5. Update the README *What it looks like* section and `CHANGELOG.md` under `[Unreleased]`.

## Fragile areas

Ranked by how easily a small change breaks them.

1. **Two different tails.** A continuation whose *persisted projection* ends on an assistant message is
   rejected by pi (`canContinue`); the *request* has no such constraint but must keep role alternation.
   Conflating the two produced the round-2 marker leak. `test/index.test.ts` pins both shapes.
2. **Counter lifecycle.** `rounds`, `staleSettles`, `settleRun` and `anchor` are mutated in one place and reset in three
   (anchor change, `/todoloop reset`, process start). A missing reset either loops forever or refuses to
   continue after one bad turn; a reset in the wrong place (inside `stop()`) silently re-arms the cap.
3. **The anchor.** It must be human-authored and never empty. `#<index>` is the fallback when an entry
   carries no id; returning `""` would make "no anchor yet" and "this entry had no id"
   indistinguishable, freezing the per-message reset. A branch switch that lands on a sibling branch
   with the same newest user entry keeps the spent budget — deliberate, so a fork cannot refill it.
4. **State shape drift in the todo tool.** Both shapes are read defensively; keep `normalizeTask`
   tolerant of renamed fields (`content` vs `subject`) and of unusable ids, and keep `withUniqueIds` in
   `snapshotFrom` — it moves only synthetic or *colliding* ids, never a unique one the payload supplied,
   because that number is what the model must use to update the task.
5. **Branch walking.** Walk newest-first until the newest valid custom snapshot and the anchor are
   both known, or the branch ends. A newer toolResult supplies the tasks but cannot tell us whether
   a goal is active. Breaking out on the list alone leaves
   `anchor` empty, which makes every turn look like a new human message and re-arms the full budget each
   time.

## Tests

`test/*.test.ts` uses `node:test` and imports the source directly; nothing needs a model, a key or a
network. `test/state-machine.test.ts` is the one to extend when you touch the counters: it replays sequences in
the vocabulary pi actually produces — `settle` (a response with no tool calls), `tool` (a response that
ended in tool calls), `edit` (the list changed), `human` (a new message), plus pause/resume/reset/
error/abort/kill-switch — and asserts the whole outcome at once: continuations, markers, rounds,
stalls, the block tool, the reason `/todoloop` prints and its header. Every release-blocking defect in this repository's
history lived in that interaction, so a new rule belongs there as a row in `SCENARIOS` before it belongs
in prose.

`test/index.test.ts` fakes pi's surface (an object with `on` and `registerCommand`, plus a
`SessionContext` over a hand-built branch) and asserts the hook *return values*; it is the only place
the tail coupling is checked. `test/docs.test.ts` reads the repository's own Markdown, which is how the
tested-version table is enforced. When fixing a bug, add the failing case first. Run `npm test` before every commit; CI repeats
it on Node 22 and 24 together with `npm run typecheck` and `npm run pack:check`.

### Try a change locally

There is no build step: pi loads `src/index.ts` through `package.json` → `pi.extensions`.

```bash
pi -e /absolute/path/to/pi-todo-loop    # one session, straight from the working copy
```

A live check needs `rpiv-todo` installed and an agent that creates a task list. Ask for two tasks and
then tell it to stop; with the loop active you should see it continue, and `/todoloop` should report
`round 1/12`. To watch the hidden machinery:

```bash
grep -c 'todo-loop:continue' ~/.pi/agent/sessions/<project>/*.jsonl   # one per continuation
```

## Documentation conventions

- `README.md` is for users of the extension, read top-down on npm: what it does, quick start, one
  example, when it helps and when it does not, configuration, commands, "is it working", troubleshooting,
  uninstall, requirements. No implementation inventories, no counter mechanics, no CI or release steps.
- `docs/behaviour.md` is the depth the README links to: marker lifetime, role alternation, stalls,
  counter semantics, reason strings, where the list is read from, scope, cost. Technical, but
  written for a user debugging behaviour rather than a contributor.
- `docs/pi-api-alignment.md` is the register of deliberate workarounds over pi's documented extension
  API, and the record of which versions those were established against. Add an item when behaviour
  deviates; items with no output signal are marked _(silent)_. The tested-version table at the top,
  `PI_API_SNAPSHOT` in `src/index.ts`, and the README *Requirements* section move together in the
  same commit as the change that depends on them, and `test/docs.test.ts` fails if the constant, the
  date or the tested rpiv-todo version goes missing from either file. Note that `@juicesharp/rpiv-todo`
  is a *shape* dependency only (register item 12): it is never imported, so it has no `package.json`
  entry, and its tested version lives in that table rather than in a constant.
- `CHANGELOG.md` follows Keep a Changelog. Put unreleased work under `[Unreleased]` with
  Added/Changed/Fixed headings; add the version heading when the release is tagged. `test/docs.test.ts`
  fails if the published version has no entry, so this one is enforced.
- `AGENTS.md` (this file) holds contributor, architecture and release material.

## Release canary

Two failures this suite cannot see. The first is pi changing how a `display: false` `custom_message`
projects, or tightening `canContinue`; the second is how pi renders a custom tool into the system
prompt, since the harness stub never builds one — a tool without a `promptSnippet` was silently dropped
from `<tools>` in pi 1.5.0. Drafts are committed before the continuation is validated, so that change
would persist a marker, drop the continuation, and leave `/todoloop` reporting `continuing: round n/12`
until it reports a cap stop (`stopped: N continuations used, …`) with zero continuations (with the default there is no cap, so the symptom is a rising `continuing: round n` that never stops) — while every test here stays green, because the
harness drives a stub `pi`.

Before every version bump, on the *new* pi, run the documented live check once:

```bash
# `-ne` because the released copy registers the same tool name: `pi -e .` next to the installed
# version fails with `Tool "todo_loop_block" conflicts with …`.
pi -ne -e . -p "create two todos 'a' and 'b', then reply ok" --tools todo
grep -c 'todo-loop:continue' ~/.pi/agent/sessions/--<project>--/*.jsonl   # 0 is a failure
```

For the prompt half, run with `--mode json` and confirm the tool reached the system prompt section:

```bash
pi -ne -e . --mode json -p "reply ok" | grep -o 'todo_loop_block: Pause the todo loop'
```

and read the pi changelog for `custom_message`, `display`, `canContinue`, `promptSnippet`,
`promptGuidelines`, plus rpiv-todo's for `reminder` (upstream PR #190 would put a second task block in
the request).

## Known limitations to revisit

- **The decision is at `turn_end`, one boundary early.** pi 1.5.0 documents `agent_before_settle` as
  the final actionable boundary that can append entries and request one continuation, and at
  `turn_end` the hook has to reconstruct "the run would otherwise end" from `toolResults.length === 0`.
  The consequence is a bounded wasted round when a human message is queued mid-turn, and the stall
  reset lives in the adapter rather than in `decide()`. Moving the decision is the next major change; it must
  ship with a CHANGELOG line because it changes which turns spend a round.
- **`getBranch()` is not the model-visible context** (register item 16): after compaction the panel can
  show work the model has no list for.

## Release process

Publishing runs in `.github/workflows/publish.yml` on a pushed `v*` tag, using npm
[trusted publishing](https://docs.npmjs.com/trusted-publishers): the job exchanges its OIDC token for a
short-lived publish credential, so the repository holds no `NPM_TOKEN`, and npm attaches a provenance
attestation automatically because the repository is public.

**The first version is published from the CLI**, because a package that does not exist yet cannot have
a trusted publisher configured from a workflow (npm also offers a *pending publisher* for that case):

```bash
npm login                 # or refresh the token in ~/.npmrc
npm publish --access public        # scoped: --access public is required
```

Then **configure the publisher once** at <https://www.npmjs.com/package/@dumbmice/pi-todo-loop/access>:

| Field | Value |
|---|---|
| Provider | GitHub Actions |
| Organization or user | `DumbMice` |
| Repository | `pi-todo-loop` |
| Workflow filename | `publish.yml` |
| Environment | leave empty |

Or from the CLI (npm >= 11.15):

```bash
npx npm@latest trust github @dumbmice/pi-todo-loop \
  --file publish.yml --repo DumbMice/pi-todo-loop --allow-publish
npx npm@latest trust list @dumbmice/pi-todo-loop
```

The workflow must keep that filename: npm pins the publisher to it. It skips the publish when the tag's
version already exists on npm, so the manual first release and a re-run of the same tag both work; the
GitHub release is still created. It runs `npm ci`, the suite, the
typecheck and `npm run pack:check`, refuses to publish when the tag and `package.json` disagree, packs
the tarball and asserts the packed manifest still declares `pi.extensions`, then publishes and creates
the GitHub release from the matching `CHANGELOG.md` section. It has no inputs: a manual `workflow_dispatch` is a
`dry_run` — it verifies everything and publishes nothing.

Cutting a release:

```bash
npm version patch --no-git-tag-version    # or minor/major; the tree must be clean
VERSION="$(node -p "require('./package.json').version")"
# move the CHANGELOG entry from [Unreleased] to "## [$VERSION] - YYYY-MM-DD"
git add -A
git commit -m "chore: release v$VERSION"
git tag -a "v$VERSION" -m "v$VERSION"
git push origin main --follow-tags
```

For the **first** release only: `npm publish --access public` before pushing the tag. Push the tag
anyway — the workflow notices the version already exists, skips the upload, and creates the GitHub
release.

`--follow-tags` pushes only **annotated** tags, which is why the recipe uses `git tag -a`. A pushed tag
starts the publish; nothing else does.

Until the trusted publisher is configured, `publish.yml` fails at the publish step by design (the OIDC
exchange is rejected) — and that is the safe failure: the checks still run, nothing is uploaded.
## Commits and security

- Commits follow Conventional Commits (`feat:`, `fix:`, `docs:`, `ci:`, `chore:`); release commits are
  `chore: release vX.Y.Z`.
- Style: tabs and double quotes, no formatter or linter in the repository. Do not reformat untouched
  lines.
- Report vulnerabilities through GitHub's private advisory form (Security → Report a vulnerability),
  not a public issue.
- Contributions are accepted under the MIT license (see [LICENSE](LICENSE)).
