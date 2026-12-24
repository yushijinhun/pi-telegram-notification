import assert from "node:assert/strict";
import { test } from "node:test";
import { summaryTranscript, type RunningCall } from "../src/summary.ts";

const T0 = 1_800_000_000_000;

/** Session entries, the way Pi saves messages. Times are seconds after T0. */
function user(text: string, at: number): Record<string, unknown> {
  return { type: "message", message: { role: "user", content: text, timestamp: T0 + at * 1000 } };
}

function assistant(content: unknown[], at: number, seconds = 0, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "message", message: { role: "assistant", content, timestamp: T0 + at * 1000, durationMs: seconds * 1000, ...extra } };
}

function result(toolCallId: string, toolName: string, text: string, at: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "message",
    message: { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError: false, timestamp: T0 + at * 1000, ...extra },
  };
}

const thinking = (text: string) => ({ type: "thinking", thinking: text });
const text = (value: string) => ({ type: "text", text: value });
const call = (id: string, name: string, args: Record<string, unknown>) => ({ type: "toolCall", id, name, arguments: args });

test("a turn in progress shows what the agent thought, its calls with their arguments, the results and the running call", () => {
  const entries = [
    user("Fix the flaky test.", 0),
    assistant([thinking("The test fails on CI only,\nso I look at the timeouts first."), call("c1", "bash", { command: "npm test -- --grep flaky" })], 1, 2),
    result("c1", "bash", "1 failing\n  AssertionError: expected 3 to equal 4", 9, { isError: true, durationMs: 6000 }),
    assistant([thinking("The assertion is off by one."), call("c2", "edit", { path: "/repo/src/count.ts", edits: [{ oldText: "a", newText: "b" }] })], 10, 1),
    result("c2", "edit", "Successfully replaced 1 block(s).", 11),
    assistant([call("c3", "bash", { command: "npm test", timeout: 600 })], 12, 1),
  ];
  const running = new Map<string, RunningCall>([
    ["c3", { tool: "bash", args: { command: "npm test", timeout: 600 }, since: T0 + 13_000, partial: { content: [{ type: "text", text: "12 passing\n3 pending" }] } }],
  ]);
  assert.equal(summaryTranscript({ session: "demo", cwd: "/repo", state: "working", entries, running, now: T0 + 73_000 }), [
    "Session demo in /repo.",
    "",
    "The current turn, which started 1m ago:",
    "user: Fix the flaky test.",
    "thinking: The test fails on CI only, so I look at the timeouts first.",
    "call bash: npm test -- --grep flaky",
    "result bash, failed after 6s: 1 failing AssertionError: expected 3 to equal 4",
    "thinking: The assertion is off by one.",
    'call edit: path=/repo/src/count.ts, edits=[{"oldText":"a","newText":"b"}]',
    "result edit, ok: Successfully replaced 1 block(s).",
    "call bash: command=npm test, timeout=600",
    "",
    "Right now:",
    "bash has been running for 1m: command=npm test, timeout=600",
    "its output so far: 12 passing 3 pending",
  ].join("\n"));
});

test("a long turn keeps its prompt, counts the calls that are left out, and stays small", () => {
  const entries = [user("Port the parser to Rust.", 0)];
  for (let step = 1; step <= 400; step++) {
    entries.push(
      assistant([thinking(`Step ${step}: the next module to port. ${"It depends on the lexer. ".repeat(20)}`), call(`c${step}`, "bash", { command: `cargo test module_${step}` })], step * 10, 1),
      result(`c${step}`, "bash", `test result: ok. ${"x".repeat(5000)} ${step} passed`, step * 10 + 5),
    );
  }
  const transcript = summaryTranscript({ session: "demo", cwd: "/repo", state: "working", entries, now: T0 + 4_010_000 });
  const lines = transcript.split("\n");
  assert.deepEqual(lines.slice(2, 4), ["The current turn, which started 1h07m ago:", "user: Port the parser to Rust."]);
  // The newest steps are there in full, and the calls before them are counted.
  const shown = lines.filter((line) => line.startsWith("call bash: ")).length;
  assert.ok(shown >= 10 && shown < 40, `${shown} calls shown`);
  assert.equal(lines[4], `(the first ${400 - shown} tool calls of this turn are left out: bash ×${400 - shown})`);
  assert.equal(lines.at(-1), "The agent is working, and the model has not started its next message. The last step ended 5s ago.");
  assert.ok(transcript.includes("call bash: cargo test module_400\nresult bash, ok: test result: ok. x"));
  assert.match(transcript, / 400 passed\n\nRight now:/);
  // Thoughts from the steps that are left out tell what they were for: the first, the last, and some between.
  const outline = lines.filter((line) => line.startsWith("thought: "));
  assert.equal(outline.length, 12);
  assert.match(outline[0], /^thought: Step 1: the next module to port\. It depends on the lexer\..*…$/);
  // The cut can fall between a thought and its call, which is then shown without it.
  const lastThought = Number(/^thought: Step (\d+): /.exec(outline[11])?.[1]);
  assert.ok(lastThought === 400 - shown || lastThought === 400 - shown + 1, outline[11]);
  assert.ok(transcript.length < 16_000, `${transcript.length} characters`);
});

test("the message that the model is writing is part of what happens right now", () => {
  const entries = [
    user("Why is the build slow?", 0),
    assistant([call("c1", "bash", { command: "cargo build --timings" })], 1, 1),
    result("c1", "bash", "Finished in 312s", 320, { durationMs: 318_000 }),
  ];
  const streaming = {
    role: "assistant",
    content: [thinking("Most of the time goes to one crate."), text("The slow part is"), call("c2", "read", { path: "/repo/Cargo.toml" })],
    timestamp: T0 + 321_000,
  };
  const lines = summaryTranscript({ session: "demo", cwd: "/repo", state: "working", entries, streaming, now: T0 + 330_000 }).split("\n");
  assert.deepEqual(lines.slice(4), [
    "call bash: cargo build --timings",
    "result bash, ok after 5m: Finished in 312s",
    "",
    "Right now:",
    "The model is writing its next message, for 9s so far.",
    "its thinking so far: Most of the time goes to one crate.",
    "its text so far: The slow part is",
    "it is about to call read: /repo/Cargo.toml",
  ]);
});

test("a call that has ended shows its result while another call of the same message still runs", () => {
  // Pi saves the results of the calls of one message together, so the session has neither yet.
  const entries = [
    user("Can the release go out?", 0),
    assistant([call("c1", "read", { path: "notes.txt" }), call("c2", "bash", { command: "./slow-tests.sh" })], 1, 1),
  ];
  const running = new Map<string, RunningCall>([
    ["c1", { tool: "read", args: { path: "notes.txt" }, since: T0 + 2_000, ended: T0 + 3_000, result: { content: [{ type: "text", text: "Release checklist\n- all 20 tests must pass" }] } }],
    ["c2", { tool: "bash", args: { command: "./slow-tests.sh" }, since: T0 + 2_000, partial: { content: [{ type: "text", text: "test 7/20 ... ok" }] } }],
  ]);
  const lines = summaryTranscript({ session: "demo", cwd: "/repo", state: "working", entries, running, now: T0 + 17_000 }).split("\n");
  assert.deepEqual(lines.slice(-5), [
    "Right now:",
    "read finished 14s ago: notes.txt",
    "its result: Release checklist - all 20 tests must pass",
    "bash has been running for 15s: ./slow-tests.sh",
    "its output so far: test 7/20 ... ok",
  ]);
});

test("a message that the user sends while the agent works is a step of the turn", () => {
  const entries = [
    user("Refactor the config loader.", 0),
    assistant([call("c1", "bash", { command: "rg loadConfig" })], 1, 1, { stopReason: "toolUse" }),
    result("c1", "bash", "src/config.ts:12", 3),
    user("Keep the old function name.", 4),
    assistant([call("c2", "read", { path: "/repo/src/config.ts" })], 5, 1, { stopReason: "toolUse" }),
  ];
  const lines = summaryTranscript({ session: "demo", cwd: "/repo", state: "working", entries, now: T0 + 30_000 }).split("\n");
  assert.deepEqual(lines.slice(2), [
    "The current turn, which started 30s ago:",
    "user: Refactor the config loader.",
    "call bash: rg loadConfig",
    "result bash, ok: src/config.ts:12",
    "user: Keep the old function name.",
    "call read: /repo/src/config.ts",
    "",
    "Right now:",
    "read has been running for 24s: /repo/src/config.ts",
  ]);
});

test("an idle session ends with the answer of its last turn, after the earlier turns in brief", () => {
  const entries = [
    user("Add a --json flag.", 0),
    assistant([text("I look at the CLI first."), call("c1", "read", { path: "/repo/cli.ts" })], 1, 1),
    result("c1", "read", "export function main() {}", 3),
    assistant([text("Added --json to cli.ts.")], 4, 2),
    user("Now document it.", 100),
    assistant([thinking("The README has a flags table."), call("c2", "edit", { path: "/repo/README.md", edits: [] })], 101, 1),
    result("c2", "edit", "Successfully replaced 1 block(s).", 103),
    assistant([thinking("Done."), text("The README now lists --json.\n\nNothing else changed.")], 104, 6),
  ];
  assert.equal(summaryTranscript({ session: "demo", cwd: "/repo", state: "idle", entries, now: T0 + 410_000 }), [
    "Session demo in /repo.",
    "",
    "Earlier turns, oldest first:",
    "user: Add a --json flag.",
    "assistant: Added --json to cli.ts.",
    "",
    "The last turn, which started 5m ago:",
    "user: Now document it.",
    "thinking: The README has a flags table.",
    "call edit: path=/repo/README.md, edits=[]",
    "result edit, ok: Successfully replaced 1 block(s).",
    "thinking: Done.",
    "",
    "Right now:",
    "The agent is idle. The last step ended 5m ago.",
    "It ended the turn with this answer:",
    "assistant: The README now lists --json. Nothing else changed.",
  ].join("\n"));
});
