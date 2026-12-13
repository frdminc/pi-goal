const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createJiti } = require("jiti");

// Exercise the pacing defaults regardless of the launch environment.
delete process.env.PI_GOAL_MIN_INTERVAL_MS;
delete process.env.PI_GOAL_MAX_INTERVAL_MS;
delete process.env.PI_GOAL_MAX_IDLE_CONTINUATIONS;

const jiti = createJiti(__filename);
const piGoal = jiti("../.pi/extensions/pi-goal/index.ts").default;

test("five idle turns persist and announce a single pause", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const handlers = new Map();
	const entries = [];
	const events = [];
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
		sendMessage: ({ details }) => {
			events.push(details.kind);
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
