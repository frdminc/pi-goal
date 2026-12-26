const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createJiti } = require("jiti");

// Exercise the pacing defaults regardless of the launch environment.
delete process.env.PI_GOAL_MIN_INTERVAL_MS;
delete process.env.PI_GOAL_MAX_INTERVAL_MS;
delete process.env.PI_GOAL_MAX_IDLE_CONTINUATIONS;
delete process.env.PI_GOAL_MAX_CONTINUATIONS;
delete process.env.PI_GOAL_VERBOSE_CONTINUATIONS;

const jiti = createJiti(__filename);
const piGoal = jiti("../.pi/extensions/pi-goal/index.ts").default;

function createHarness(t, { enableTimers = true } = {}) {
	if (enableTimers) t.mock.timers.enable({ apis: ["setTimeout"] });
	const handlers = new Map();
	const entries = [];
	const events = [];
	const messages = [];
	let goalCommand;
	let activeTools = [];
	const ctx = {
		hasPendingMessages: () => false,
		isIdle: () => true,
		sessionManager: { getBranch: () => entries },
		ui: { setStatus() {}, notify() {} },
	};
	const pi = {
		registerMessageRenderer() {},
		registerTool() {},
		registerCommand(name, command) {
			assert.equal(name, "goal");
			goalCommand = command.handler;
		},
		on: (name, handler) => handlers.set(name, handler),
		appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
		sendMessage: ({ details, display }) => {
			events.push(details.kind);
			messages.push({ kind: details.kind, display });
			if (details.kind === "paused") {
				assert.equal(entries.at(-1).data.goal.status, "paused");
				assert.deepEqual(activeTools, ["create_goal"]);
			}
		},
		getActiveTools: () => activeTools,
		setActiveTools: (tools) => { activeTools = tools; },
	};
	piGoal(pi);
	const emit = (name, event = {}) => handlers.get(name)(event, ctx);
	return { ctx, emit, entries, events, messages, goalCommand };
}

test("five idle turns persist and announce a single pause", async (t) => {
	const { ctx, emit, entries, events, goalCommand } = createHarness(t);

	emit("session_start");
	await goalCommand("verify the migration", ctx);

	for (let turn = 1; turn <= 5; turn++) {
		emit("turn_start");
		emit("turn_end");
		emit("agent_end");
		t.mock.timers.tick(1_800_000);
	}

	// The pause notice itself can trigger an agent turn.
	emit("turn_start");
	emit("turn_end");
	emit("agent_end");
	t.mock.timers.tick(1_800_000);
	assert.deepEqual(events, ["active", "continuation", "continuation", "continuation", "continuation", "paused"]);
	assert.equal(entries.filter(({ data }) => data.goal.status === "paused").length, 1);
});

test("continuations are quiet by default and visible when verbose is set", async (t) => {
	const prev = process.env.PI_GOAL_VERBOSE_CONTINUATIONS;
	t.after(() => {
		if (prev === undefined) delete process.env.PI_GOAL_VERBOSE_CONTINUATIONS;
		else process.env.PI_GOAL_VERBOSE_CONTINUATIONS = prev;
	});

	delete process.env.PI_GOAL_VERBOSE_CONTINUATIONS;
	const quiet = createHarness(t);
	quiet.emit("session_start");
	await quiet.goalCommand("verify quiet mode", quiet.ctx);
	for (let turn = 1; turn <= 5; turn++) {
		quiet.emit("turn_start");
		quiet.emit("turn_end");
		quiet.emit("agent_end");
		t.mock.timers.tick(1_800_000);
	}
	assert.deepEqual(quiet.messages, [
		{ kind: "active", display: true },
		{ kind: "continuation", display: false },
		{ kind: "continuation", display: false },
		{ kind: "continuation", display: false },
		{ kind: "continuation", display: false },
		{ kind: "paused", display: true },
	]);

	process.env.PI_GOAL_VERBOSE_CONTINUATIONS = "1";
	const verbose = createHarness(t, { enableTimers: false });
	verbose.emit("session_start");
	await verbose.goalCommand("verify verbose mode", verbose.ctx);
	verbose.emit("turn_start");
	verbose.emit("turn_end");
	verbose.emit("agent_end");
	// First idle turn backs off from 30s to 60s.
	t.mock.timers.tick(60_000);
	assert.deepEqual(verbose.messages, [
		{ kind: "active", display: true },
		{ kind: "continuation", display: true },
	]);
});

test("continuation count cap pauses and persists even when every turn uses a tool", async (t) => {
	const prev = process.env.PI_GOAL_MAX_CONTINUATIONS;
	t.after(() => {
		if (prev === undefined) delete process.env.PI_GOAL_MAX_CONTINUATIONS;
		else process.env.PI_GOAL_MAX_CONTINUATIONS = prev;
	});
	process.env.PI_GOAL_MAX_CONTINUATIONS = "2";

	const { ctx, emit, entries, events, goalCommand } = createHarness(t);
	emit("session_start");
	await goalCommand("verify tool-using cap", ctx);

	for (let turn = 1; turn <= 3; turn++) {
		emit("turn_start");
		emit("tool_execution_start");
		emit("turn_end");
		emit("agent_end");
		t.mock.timers.tick(30_000);
	}

	// The pause notice itself can trigger an agent turn.
	emit("turn_start");
	emit("turn_end");
	emit("agent_end");
	t.mock.timers.tick(1_800_000);
	assert.deepEqual(events, ["active", "continuation", "continuation", "paused"]);
	assert.equal(entries.filter(({ data }) => data.goal.status === "paused").length, 1);
});

test("/goal resume after cap pause gets a fresh window and persists a second pause", async (t) => {
	const prev = process.env.PI_GOAL_MAX_CONTINUATIONS;
	t.after(() => {
		if (prev === undefined) delete process.env.PI_GOAL_MAX_CONTINUATIONS;
		else process.env.PI_GOAL_MAX_CONTINUATIONS = prev;
	});
	process.env.PI_GOAL_MAX_CONTINUATIONS = "2";

	const { ctx, emit, entries, events, goalCommand } = createHarness(t);
	emit("session_start");
	await goalCommand("verify resume after cap", ctx);

	for (let turn = 1; turn <= 3; turn++) {
		emit("turn_start");
		emit("tool_execution_start");
		emit("turn_end");
		emit("agent_end");
		t.mock.timers.tick(30_000);
	}

	assert.deepEqual(events, ["active", "continuation", "continuation", "paused"]);
	assert.equal(entries.filter(({ data }) => data.goal.status === "paused").length, 1);

	// Resume while idle so queueContinuation receives ctx directly from /goal resume.
	await goalCommand("resume", ctx);
	t.mock.timers.tick(30_000);
	assert.equal(events.at(-1), "continuation");

	for (let turn = 1; turn <= 2; turn++) {
		emit("turn_start");
		emit("tool_execution_start");
		emit("turn_end");
		emit("agent_end");
		t.mock.timers.tick(30_000);
	}

	assert.deepEqual(events, [
		"active",
		"continuation",
		"continuation",
		"paused",
		"resumed",
		"continuation",
		"continuation",
		"paused",
	]);
	assert.equal(entries.filter(({ data }) => data.goal.status === "paused").length, 2);
});
