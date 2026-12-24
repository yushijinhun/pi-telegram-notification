import type { SessionState } from "./remote/protocol.ts";

/**
 * What the summary model is told about a session, for the Summary button of /dashboard.
 *
 * A summary is asked for while the agent works, so the transcript has to show a turn that
 * is not finished. Models write little text while they call tools: what tells where the work
 * stands is what they thought, the tools they called with which arguments, what came back,
 * and the step that is still running. The newest steps come in full and the older ones are
 * counted, so the request stays small however long the turn is.
 */

type JsonRecord = Record<string, unknown>;

export const SUMMARY_PROMPT = [
  "You report on a coding agent's session to its owner, who is reading on a phone away from the computer.",
  "The transcript has the earlier turns in brief, then the current turn step by step: what the agent thought,",
  "the tools it called and what they returned. It ends with what is happening right now.",
  "Write at most four sentences of at most 25 words, each on its own line, about the agent in the third person.",
  "First what the agent is doing right now and for how long. Then what it has finished in this turn.",
  "Then what it is waiting for or stuck on, if anything.",
  "When the agent is idle, say what its answer reports and what it leaves to the owner.",
  "Be concrete: names, numbers, commands, file paths.",
  "Plain text: no Markdown, no backticks, no headings, no labels, no bullets, no preamble.",
  "If the transcript does not show something, do not guess.",
].join(" ");

/** How much of the prompt of the current turn the summary model sees, in characters. */
const PROMPT_CHARS = 1200;
/** How much of one thought, one text, one tool call and one tool result. A failed result says more. */
const THINKING_CHARS = 500;
const TEXT_CHARS = 600;
/** The answer that ended the turn is most of what an idle session has to tell. */
const ANSWER_CHARS = 2000;
const CALL_CHARS = 300;
const RESULT_CHARS = 300;
const FAILED_CHARS = 600;
/** Within a tool call: an argument this short is never cut, and one that is not text gets this much. */
const SHORT_CHARS = 60;
const NESTED_CHARS = 100;
/** How much of the output, the thinking and the text of the step that is still running. */
const LIVE_CHARS = 800;
/** The steps of the current turn, newest first, up to this many characters. */
const TURN_CHARS = 10_000;
/** Of the steps before those: this many of the agent's thoughts, spread over them, and this much of each. */
const OUTLINE_LINES = 12;
const OUTLINE_CHARS = 140;
/** The earlier turns, each as its prompt and final answer, newest first, up to this many characters. */
const EARLIER_CHARS = 2_500;
const EARLIER_PROMPT_CHARS = 300;
const EARLIER_ANSWER_CHARS = 500;

/**
 * A tool call whose result is not saved yet, as tool execution events tell it. It is running,
 * or it has ended while another call of the same message still runs: Pi saves the results of
 * the calls of one message together.
 */
export interface RunningCall {
  tool: string;
  args: unknown;
  /** Unix milliseconds. */
  since: number;
  /** The tool call that made this one, such as a codemode script. */
  parent?: string;
  /** The newest partial result, such as the output of a command so far. */
  partial?: unknown;
  /** Unix milliseconds, once the call has ended. */
  ended?: number;
  result?: unknown;
  failed?: boolean;
}

export interface SummaryInput {
  /** The session's name or short ID. */
  session: string;
  cwd: string;
  state: SessionState;
  /** The entries of the session's branch, oldest first. */
  entries: readonly unknown[];
  /** The assistant message that the model is writing, if any. Pi saves a message only when it ends. */
  streaming?: unknown;
  /** The tool calls whose results are not saved yet, by tool call ID. */
  running?: ReadonlyMap<string, RunningCall>;
  /** Unix milliseconds. */
  now: number;
}

/** A tool call of the turn that has no result. since is when the model finished asking for it. */
interface PendingCall {
  tool: string;
  args: unknown;
  since: number;
}

/** The transcript for the summary model. */
export function summaryTranscript(input: SummaryInput): string {
  const { now } = input;
  const messages = input.entries.flatMap((entry) =>
    isRecord(entry) && entry.type === "message" && isRecord(entry.message) ? [entry.message] : []);
  const start = turnStart(messages);
  const prompt = start < 0 ? undefined : messages[start];
  const idle = input.state === "idle";
  // The text of the message that ended the turn is the answer. It goes last, with what happens now.
  const last = messages.length - 1 > start ? messages[messages.length - 1] : undefined;
  const answer = idle && last?.role === "assistant" ? textOf(last.content).trim() : "";
  const turn = turnSteps(messages, start, now, answer ? messages.length - 1 : -1);

  const lines = [`Session ${input.session} in ${input.cwd}.`];
  const earlier = earlierTurns(messages, start);
  if (earlier.length) lines.push("", "Earlier turns, oldest first:", ...earlier);

  const started = number(prompt?.timestamp);
  lines.push("", `${idle ? "The last turn" : "The current turn"}${started === undefined ? "" : `, which started ${duration(now - started)} ago`}:`);
  if (prompt) lines.push(`user: ${cut(textOf(prompt.content), PROMPT_CHARS, 0.3)}`);
  lines.push(...turn.lines);

  lines.push("", "Right now:");
  const ended = endOf(last ?? prompt);
  const since = ended === undefined ? "" : `. The last step ended ${duration(now - ended)} ago`;
  if (idle) {
    lines.push(`The agent is idle${since}.`);
    if (answer) lines.push("It ended the turn with this answer:", `assistant: ${cut(answer, ANSWER_CHARS, 0.35)}`);
    return lines.join("\n");
  }
  const live = [...writing(input.streaming, now), ...runningCalls(turn.pending, input.running, now)];
  if (input.state === "waiting") lines.push("The agent is waiting for an answer in a dialog on the computer.");
  else if (!live.length) lines.push(`The agent is working, and the model has not started its next message${since}.`);
  return [...lines, ...live].join("\n");
}

/**
 * Where the current turn starts: at its prompt. A message that the user sent while the agent
 * worked is a step of the turn. Pi gives the agent such a message after the results of a step.
 */
function turnStart(messages: JsonRecord[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "user" || !textOf(message.content).trim()) continue;
    let before = index - 1;
    while (before >= 0 && !["user", "assistant", "toolResult"].includes(String(messages[before].role))) before -= 1;
    const previous = before < 0 ? undefined : messages[before];
    const working = previous?.role === "toolResult" || (previous?.role === "assistant" && previous.stopReason === "toolUse");
    if (!working) return index;
  }
  return -1;
}

/**
 * The steps of the turn after messages[start], oldest first: the newest ones that fit, after a
 * line that counts the tool calls before them. It reads from the newest message back and only
 * counts what does not fit, so a turn of thousands of steps costs little more than a short one.
 * The text of messages[answer] is left out: it is shown as the answer of the turn.
 */
function turnSteps(
  messages: JsonRecord[],
  start: number,
  now: number,
  answer: number,
): { lines: string[]; pending: Map<string, PendingCall> } {
  /** Newest first. */
  const lines: string[] = [];
  const pending: Array<[string, PendingCall]> = [];
  const answered = new Set<string>();
  const left = new Map<string, number>();
  /** The start of each thought that is left out, newest first. */
  const thoughts: string[] = [];
  let size = 0;
  let full = false;
  const add = (line: string): boolean => {
    if (size + line.length > TURN_CHARS && lines.length) full = true;
    if (full) return false;
    lines.push(line);
    size += line.length;
    return true;
  };

  for (let index = messages.length - 1; index > start; index--) {
    const message = messages[index];
    if (message.role === "user") {
      if (!full && textOf(message.content).trim()) add(`user: ${cut(textOf(message.content), TEXT_CHARS, 0.3)}`);
    } else if (message.role === "toolResult") {
      const id = string(message.toolCallId);
      if (id) answered.add(id);
      if (full) continue;
      const nested = nestedCalls(message.nestedCalls);
      if (nested) add(`  it called: ${cut(nested, CALL_CHARS, 0)}`);
      add(resultLine(message));
    } else if (message.role === "assistant") {
      if (!full && message.stopReason === "aborted") add("(the user stopped the agent here)");
      if (!full && message.stopReason === "error") add(`error: ${cut(string(message.errorMessage) ?? "the model request failed", FAILED_CHARS, 0.5)}`);
      const parts = blocks(message.content);
      for (let part = parts.length - 1; part >= 0; part--) {
        const block = parts[part];
        if (block.type === "toolCall") {
          const tool = string(block.name) ?? "tool";
          const id = string(block.id);
          if (id && !answered.has(id)) pending.unshift([id, { tool, args: block.arguments, since: endOf(message) ?? now }]);
          if (full || !add(`call ${tool}: ${describeArguments(block.arguments, CALL_CHARS)}`)) left.set(tool, (left.get(tool) ?? 0) + 1);
        } else if (block.type === "thinking" && string(block.thinking)?.trim()) {
          const thought = string(block.thinking)!;
          if (full || !add(`thinking: ${cut(thought, THINKING_CHARS, 0.6)}`)) thoughts.push(thought.slice(0, 4 * OUTLINE_CHARS));
        } else if (!full && block.type === "text" && index !== answer && string(block.text)?.trim()) {
          add(`assistant: ${cut(string(block.text)!, TEXT_CHARS, 0.35)}`);
        }
      }
    }
  }

  lines.reverse();
  if (full) {
    const calls = [...left].sort((a, b) => b[1] - a[1]);
    const total = calls.reduce((sum, [, count]) => sum + count, 0);
    // What the agent thought along the way tells what the steps that are left out were for.
    const outline = spread(thoughts.reverse(), OUTLINE_LINES).map((thought) => `thought: ${cut(thought, OUTLINE_CHARS, 0)}`);
    lines.unshift(
      total
        ? `(the first ${total} tool calls of this turn are left out: ${calls.map(([tool, count]) => `${tool} ×${count}`).join(", ")})`
        : "(the start of this turn is left out)",
      ...(outline.length ? ["(some of what the agent thought during them, oldest first:)", ...outline, "(the steps after them, in full:)"] : []),
    );
  }
  return { lines, pending: new Map(pending) };
}

/** At most count of the items, spread evenly over them, with the first and the last. */
function spread<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  return Array.from({ length: count }, (_, index) => items[Math.round(index * (items.length - 1) / (count - 1))]);
}

function resultLine(message: JsonRecord): string {
  const failed = message.isError === true;
  const took = number(message.durationMs);
  const output = textOf(message.content).trim()
    || (blocks(message.content).some((block) => block.type === "image") ? "(an image)" : "(no output)");
  return `result ${string(message.toolName) ?? "tool"}, ${failed ? "failed" : "ok"}${took !== undefined && took >= 2_000 ? ` after ${duration(took)}` : ""}: `
    + cut(output, failed ? FAILED_CHARS : RESULT_CHARS, 0.65);
}

/** The prompt and the final answer of each turn before messages[start], as many of the newest as fit. */
function earlierTurns(messages: JsonRecord[], start: number): string[] {
  const turns: string[][] = [];
  let answer: string | undefined;
  let size = 0;
  for (let index = start - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "assistant" && answer === undefined) {
      // Read from the end, the first text of a turn is its answer.
      const text = textOf(message.content);
      if (text.trim()) answer = `assistant: ${cut(text, EARLIER_ANSWER_CHARS, 0.35)}`;
    } else if (message.role === "user" && textOf(message.content).trim()) {
      const turn = [`user: ${cut(textOf(message.content), EARLIER_PROMPT_CHARS, 0.3)}`, ...(answer ? [answer] : [])];
      answer = undefined;
      size += turn.join("\n").length;
      if (size > EARLIER_CHARS && turns.length) break;
      turns.unshift(turn);
    }
  }
  return turns.flat();
}

/** The message that the model is writing: what it has thought and written so far. */
function writing(streaming: unknown, now: number): string[] {
  if (!isRecord(streaming) || streaming.role !== "assistant") return [];
  const at = number(streaming.timestamp);
  const lines = [`The model is writing its next message${at === undefined ? "" : `, for ${duration(now - at)} so far`}.`];
  const parts = blocks(streaming.content);
  const thought = parts.filter((block) => block.type === "thinking").map((block) => string(block.thinking) ?? "").join(" ");
  if (thought.trim()) lines.push(`its thinking so far: ${cut(thought, LIVE_CHARS, 0.8)}`);
  const text = textOf(streaming.content);
  if (text.trim()) lines.push(`its text so far: ${cut(text, LIVE_CHARS, 0.8)}`);
  for (const block of parts) {
    if (block.type === "toolCall") lines.push(`it is about to call ${string(block.name) ?? "a tool"}: ${describeArguments(block.arguments, CALL_CHARS)}`);
  }
  return lines;
}

/** The tool calls without a saved result: how long they have run and their output so far, or how they ended. */
function runningCalls(pending: ReadonlyMap<string, PendingCall>, running: ReadonlyMap<string, RunningCall> | undefined, now: number): string[] {
  const lines: string[] = [];
  for (const [id, call] of pending) {
    const run = running?.get(id);
    const args = describeArguments(call.args, CALL_CHARS);
    if (run?.ended !== undefined) {
      lines.push(`${call.tool} ${run.failed ? "failed" : "finished"} ${duration(now - run.ended)} ago: ${args}`);
      const output = isRecord(run.result) ? textOf(run.result.content) : "";
      if (output.trim()) lines.push(`its result: ${cut(output, run.failed ? FAILED_CHARS : RESULT_CHARS, 0.65)}`);
      continue;
    }
    lines.push(`${call.tool} has been running for ${duration(now - (run?.since ?? call.since))}: ${args}`);
    lines.push(...outputSoFar(run));
    // A tool such as a codemode script calls other tools.
    for (const inner of running?.values() ?? []) {
      if (inner.parent !== id) continue;
      lines.push(`inside it, ${inner.tool} has been running for ${duration(now - inner.since)}: ${describeArguments(inner.args, CALL_CHARS)}`);
      lines.push(...outputSoFar(inner));
    }
  }
  return lines;
}

/** What a running tool call has put out, such as the output of a command. Its end says how far it is. */
function outputSoFar(run: RunningCall | undefined): string[] {
  const output = isRecord(run?.partial) ? textOf(run.partial.content) : "";
  return output.trim() ? [`its output so far: ${cut(output, LIVE_CHARS, 0.8)}`] : [];
}

/** The tool calls that a tool made while it ran, as Pi records them with its result. */
function nestedCalls(nested: unknown): string {
  if (!isRecord(nested) || !Array.isArray(nested.calls)) return "";
  return nested.calls.filter(isRecord).map((call) => {
    const args = describeArguments(call.arguments, NESTED_CHARS);
    return `${string(call.name) ?? "tool"}${args ? `: ${args}` : ""}${call.status === "error" ? " (failed)" : ""}`;
  }).join("; ");
}

/** The arguments of a tool call on one line: the command, the path, the query. */
function describeArguments(args: unknown, max: number): string {
  if (typeof args === "string") return cut(args, max, 0);
  if (!isRecord(args)) return "";
  const given = Object.entries(args)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    // Text says more than a structure of the same length, such as the list of edits of a file.
    .map(([name, value]) => [name, typeof value === "string" ? cut(value, max, 0) : cut(JSON.stringify(value) ?? "", NESTED_CHARS, 0)] as const);
  // A lone argument needs no name: the command of bash, the path of read.
  if (given.length === 1) return given[0][1];
  // Short values stay whole, and the long ones share the rest.
  const long = given.filter(([, value]) => value.length > SHORT_CHARS).length;
  const fixed = given.reduce((sum, [name, value]) => sum + name.length + 3 + (value.length > SHORT_CHARS ? 0 : value.length), 0);
  const share = Math.max(SHORT_CHARS, Math.floor((max - fixed) / Math.max(1, long)));
  return cut(given.map(([name, value]) => `${name}=${cut(value, share, 0)}`).join(", "), max, 0);
}

/**
 * Text on one line, cut to max characters. tail is the share of them taken from the end:
 * the end of an output or of a thought says more than its middle.
 */
function cut(text: string, max: number, tail: number): string {
  // Of a long text, only the two ends are looked at: an output can be megabytes.
  const long = text.length > 8 * max;
  const head = oneLine(long ? text.slice(0, 4 * max) : text);
  if (!long && head.length <= max) return head;
  const end = Math.floor((max - 3) * tail);
  const first = Array.from(head).slice(0, max - 3 - end).join("").trimEnd();
  if (!end) return `${first}…`;
  const last = Array.from(long ? oneLine(text.slice(-4 * max)) : head).slice(-end).join("").trimStart();
  return `${first} … ${last}`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The text of a message or of content blocks, without thinking, tool calls and images. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return blocks(content).filter((block) => block.type === "text").map((block) => string(block.text) ?? "").join("\n");
}

function blocks(content: unknown): JsonRecord[] {
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

/** When a message ended. The timestamp of an assistant message is when its request started. */
function endOf(message: JsonRecord | undefined): number | undefined {
  const at = number(message?.timestamp);
  return at === undefined ? undefined : at + (message?.role === "assistant" ? number(message.durationMs) ?? 0 : 0);
}

function duration(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
