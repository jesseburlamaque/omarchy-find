#!/usr/bin/env node
// Plain-Node unit tests for the pure logic in ai/AiConfig.js, ai/AiAdapters.js
// and ai/AiBackend.js.
//
// These files are QML "pragma library" JavaScript, not CommonJS/ESM, so they
// use two Qt-specific directives Node doesn't understand:
//   .pragma library
//   .import "Other.js" as Other
//
// loadQmlLibrary() below strips those two directive lines and runs the rest
// of the file's source in a fresh vm context. Because top-level `var`/
// `function` declarations in script-mode vm code become properties of the
// context object, the resulting context *is* the same member surface QML
// would see through the `as Other` import alias — so this loader is a
// faithful (if minimal) stand-in for Quickshell's JS import mechanics, and
// the modules under test are otherwise completely unmodified production
// source: no test-only fork, no logic duplicated into this file.
//
// Run with: node tests/ai_unit_test.js

const fs = require("fs")
const path = require("path")
const vm = require("vm")

const AI_DIR = path.join(__dirname, "..", "ai")

function loadQmlLibrary(fileName, deps) {
  const filePath = path.join(AI_DIR, fileName)
  const raw = fs.readFileSync(filePath, "utf8")
  const stripped = raw
    .split("\n")
    .filter(line => {
      const t = line.trim()
      return !(t === ".pragma library" || t.indexOf(".import ") === 0)
    })
    .join("\n")

  const sandbox = Object.assign({ console: console }, deps || {})
  vm.createContext(sandbox)
  vm.runInContext(stripped, sandbox, { filename: fileName })
  return sandbox
}

const AiConfig = loadQmlLibrary("AiConfig.js")
const AiAdapters = loadQmlLibrary("AiAdapters.js")
const AiBackend = loadQmlLibrary("AiBackend.js", { AiConfig: AiConfig, AiAdapters: AiAdapters })

// ---------------------------------------------------------------- harness --

let pass = 0
let fail = 0
const failures = []

function assert(cond, msg) {
  if (cond) {
    pass++
  } else {
    fail++
    failures.push(msg)
    console.error("FAIL: " + msg)
  }
}

function eq(actual, expected, msg) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  assert(ok, msg + " (expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual) + ")")
}

// Ticks the typewriter until Draining settles into a terminal state and
// returns the final snapshot. Since ALL text is paced now (no first-chunk
// immediate flush), even a tiny answer spends a few ticks in Draining after
// the process exits — lifecycle tests use this to reach Ready before
// asserting on handoff/state.
function drainToReady(maxTicks) {
  let snap = AiBackend.snapshot()
  let ticks = 0
  while (snap.state === "draining" && ticks < (maxTicks || 5000)) {
    const t = AiBackend.tick()
    if (t) snap = t
    ticks++
  }
  return snap
}

// ------------------------------------------------------------ AiConfig ----

{
  const r = AiConfig.mergeConfig(null)
  eq(r.config, AiConfig.DEFAULT_CONFIG, "mergeConfig(null) returns compiled defaults")
  assert(r.warning === null, "mergeConfig(null) has no warning")
}

{
  const r = AiConfig.mergeConfig("")
  eq(r.config, AiConfig.DEFAULT_CONFIG, "mergeConfig('') returns compiled defaults")
}

{
  const r = AiConfig.mergeConfig("{ not json")
  eq(r.config, AiConfig.DEFAULT_CONFIG, "invalid JSON falls back to defaults")
  assert(typeof r.warning === "string" && r.warning.length > 0, "invalid JSON produces a warning")
}

{
  const r = AiConfig.mergeConfig("[1,2,3]")
  eq(r.config, AiConfig.DEFAULT_CONFIG, "non-object JSON falls back to defaults")
  assert(typeof r.warning === "string", "non-object JSON produces a warning")
}

{
  const r = AiConfig.mergeConfig(JSON.stringify({ agent: "codex", model: "gpt-5-codex", maxAnswerRows: 10 }))
  eq(r.config.agent, "codex", "valid agent override applied")
  eq(r.config.model, "gpt-5-codex", "valid model override applied")
  eq(r.config.maxAnswerRows, 10, "valid maxAnswerRows override applied")
  eq(r.config.prefix, "ai ", "unset fields keep their default (prefix)")
  assert(r.warning === null, "fully valid overrides produce no warning")
}

{
  const r = AiConfig.mergeConfig(JSON.stringify({ maxAnswerRows: -50 }))
  eq(r.config.maxAnswerRows, AiConfig.DEFAULT_CONFIG.maxAnswerRows, "invalid maxAnswerRows falls back to default")
  assert(typeof r.warning === "string" && r.warning.indexOf("maxAnswerRows") !== -1, "invalid field named in warning")
}

{
  const r = AiConfig.mergeConfig(JSON.stringify({ agent: "chatgpt-plugin-xyz" }))
  eq(r.config.agent, "claude", "unsupported agent falls back to default agent")
}

{
  const r = AiConfig.mergeConfig(JSON.stringify({ totallyUnknownField: 123, agent: "agy" }))
  eq(r.config.agent, "agy", "known field still applied alongside unknown field")
  assert(r.config.totallyUnknownField === undefined, "unknown field is not copied into runtime config")
  assert(r.warning === null, "unknown fields alone produce no warning")
}

{
  const r = AiConfig.mergeConfig(JSON.stringify({ model: null }))
  eq(r.config.model, null, "explicit null model is accepted (means: no override)")
  assert(r.warning === null, "explicit null model produces no warning")
}

// --------------------------------------------------------- AiAdapters -----

{
  const id = AiAdapters.uuidv4()
  assert(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id),
    "uuidv4 produces a well-formed RFC4122 v4 id: " + id)
  assert(AiAdapters.uuidv4() !== AiAdapters.uuidv4(), "uuidv4 is not constant across calls")
}

// Prompt privacy: no adapter may ever place the user's prompt in argv
// (readable via /proc/<pid>/cmdline). Every buildRun() must return
// { argv: string[], stdin: string } with the prompt transported exclusively
// over stdin — both with default config and with an explicit model override.
for (const id of ["claude", "codex", "agy", "opencode", "pi"]) {
  const adapter = AiAdapters.get(id)
  assert(adapter !== null, "adapter registered: " + id)
  const sentinel = "PRIVATE_TOKEN_9f8e7d6c"
  const nasty = sentinel + " \"'; $(echo hi) `uname` | ; \n--flag 中文 🚀"
  const sessionRef = adapter.capabilities.continuity === "caller-id" ? adapter.createSessionRef() : null
  for (const cfg of [AiConfig.defaults(), Object.assign({}, AiConfig.defaults(), { model: "test/model-1" })]) {
    const spec = adapter.buildRun(nasty, sessionRef, cfg)
    assert(spec && typeof spec === "object", id + ".buildRun returns a { argv, stdin } spec")
    assert(Array.isArray(spec.argv), id + ".buildRun returns an argv array")
    assert(typeof spec.stdin === "string" && spec.stdin.length > 0, id + ".buildRun returns a non-empty stdin payload")
    for (const part of spec.argv) {
      assert(typeof part === "string", id + ".buildRun argv elements are all strings")
      assert(part.indexOf(sentinel) === -1 && part.indexOf(nasty) === -1,
        id + ".buildRun never exposes the prompt in child-process argv")
    }
    if (id === "agy") {
      assert(spec.stdin.endsWith("\n"), "agy.buildRun terminates NDJSON stdin frame with newline")
      eq(spec.stdin.trim().indexOf("\n"), -1, "agy.buildRun encodes prompt as a single NDJSON line")
      const frame = JSON.parse(spec.stdin)
      eq(frame, { event: "user", message: { content: nasty } }, "agy.buildRun encodes exact stream-json user frame on stdin")
    } else {
      eq(spec.stdin, nasty, id + ".buildRun delivers the exact unmodified prompt via stdin")
    }
  }
}

{
  // Claude: NDJSON captured from a real `claude -p ... --include-partial-messages` run.
  const adapter = AiAdapters.get("claude")
  const ps = {}
  const lines = [
    '{"type":"system","subtype":"init","cwd":"/tmp","session_id":"abc-123","tools":[]}',
    '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}}',
    '{"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}}',
    '{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hello"}}}',
    '{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":" world"}}}',
    '{"type":"result","is_error":false,"result":"Hello world","session_id":"abc-123"}'
  ]
  let text = ""
  let sawSession = null
  for (const line of lines) {
    for (const ev of adapter.parseLine(line, ps)) {
      if (ev.type === "text") text += ev.text
      if (ev.type === "session") sawSession = ev.sessionRef
    }
  }
  eq(text, "Hello world", "claude adapter reconstructs streamed text from real event shapes")
  eq(sawSession, "abc-123", "claude adapter captures session_id")
  eq(ps.finalText, "Hello world", "claude adapter stashes result text as a fallback")
}

{
  // Claude: tool_use content block for WebSearch should raise the searching activity.
  const adapter = AiAdapters.get("claude")
  const ps = {}
  const events = adapter.parseLine(
    '{"type":"stream_event","event":{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","name":"WebSearch","input":{}}}}', ps)
  assert(events.some(e => e.type === "tool" && e.tool === "web_search"), "claude web_search tool_use recognized")
  assert(events.some(e => e.type === "activity" && e.activity === "searching"), "claude web_search sets searching activity")
}

{
  // Codex: NDJSON captured from a real `codex exec --json` run (quota-failure
  // path) plus a synthesized success path cross-checked against the
  // takopi.dev exec-json field reference.
  const adapter = AiAdapters.get("codex")
  const ps = {}
  let sawSession = null
  for (const ev of adapter.parseLine('{"type":"thread.started","thread_id":"01a04225-1069-7080-9804-727fdd326f7e"}', ps)) {
    if (ev.type === "session") sawSession = ev.sessionRef
  }
  eq(sawSession, "01a04225-1069-7080-9804-727fdd326f7e", "codex adapter captures thread_id as sessionRef")

  let text = ""
  const itemLines = [
    '{"type":"item.updated","item":{"id":"item_0","type":"agent_message","text":"Hel"}}',
    '{"type":"item.updated","item":{"id":"item_0","type":"agent_message","text":"Hello wor"}}',
    '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Hello world"}}'
  ]
  for (const line of itemLines) {
    for (const ev of adapter.parseLine(line, ps)) if (ev.type === "text") text += ev.text
  }
  eq(text, "Hello world", "codex adapter computes incremental deltas across item.updated/completed without duplication")

  const failEvents = adapter.parseLine(
    '{"type":"turn.failed","error":{"message":"You\'ve hit your usage limit."}}', ps)
  assert(failEvents.some(e => e.type === "error" && e.message.indexOf("usage limit") !== -1),
    "codex turn.failed surfaces the real error message (matches live probe)")
}

{
  const adapter = AiAdapters.get("codex")
  const cls = adapter.classifyFailure(1, "You've hit your usage limit. Upgrade to Pro")
  assert(cls && cls.kind === "quota", "codex classifyFailure recognizes the real quota-exhaustion stderr")
}

{
  // Antigravity: stream-json stdin/stdout protocol verified against a real
  // `agy --input-format stream-json --output-format stream-json` run.
  const adapter = AiAdapters.get("agy")

  const spec = adapter.buildRun("hello", null, AiConfig.defaults())
  eq(spec.argv[spec.argv.indexOf("--input-format") + 1], "stream-json", "agy buildRun enables stream-json stdin input")
  eq(spec.argv[spec.argv.indexOf("--output-format") + 1], "stream-json", "agy buildRun enables stream-json stdout output")
  assert(spec.argv.indexOf("--print") === -1 && spec.argv.indexOf("-p") === -1, "agy buildRun does not pass prompt via --print/-p argv")
  eq(JSON.parse(spec.stdin), { event: "user", message: { content: "hello" } }, "agy buildRun sends prompt as stream-json user event on stdin")

  const ps = {}
  let text = ""
  let sawSession = null
  const lines = [
    '{"event":"init","conversation_id":"real-id-456","init":{"cwd":"/tmp","tools":[]}}',
    '{"event":"step_update","step_update":{"conversation_id":"real-id-456","step_index":0,"state":"DONE","step_type":"user_input"}}',
    '{"event":"step_update","step_update":{"conversation_id":"real-id-456","step_index":1,"state":"DONE","step_type":"checkpoint","duration_seconds":1.64}}',
    '{"event":"step_update","step_update":{"conversation_id":"real-id-456","step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"OK"}}',
    '{"event":"step_update","step_update":{"conversation_id":"real-id-456","step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"\\n"}}',
    '{"event":"result","result":{"conversation_id":"real-id-456","status":"SUCCESS","response":"OK\\n"}}'
  ]
  for (const line of lines) {
    for (const ev of adapter.parseLine(line, ps)) {
      if (ev.type === "text") text += ev.text
      if (ev.type === "session") sawSession = ev.sessionRef
    }
  }
  eq(sawSession, "real-id-456", "agy adapter takes conversation_id from the init event as authoritative")
  eq(text, "OK\n", "agy adapter reconstructs streamed text from real step_update.agent_response.text_delta events")
  eq(ps.finalText, "OK\n", "agy adapter stashes the result.response text as a fallback")

  const cls = adapter.classifyFailure(0,
    'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.')
  assert(cls && cls.kind === "permission", "agy classifyFailure recognizes the real headless permission-wall stderr")
}

{
  // OpenCode adapter tests
  const adapter = AiAdapters.get("opencode")
  assert(adapter !== null, "opencode adapter registered")
  const spec = adapter.buildRun("hello", null, AiConfig.defaults())
  assert(Array.isArray(spec.argv) && spec.argv.indexOf("hello") === -1, "opencode buildRun keeps prompt out of argv")
  assert(spec.argv.join(" ").indexOf("</dev/null") !== -1, "opencode model lookup detaches sqlite3 from stdin so prompt pipe stays intact")
  eq(spec.stdin, "hello", "opencode buildRun passes prompt via stdin")
  const specExplicit = adapter.buildRun("hello", null, { model: "opencode/hy3-free" })
  assert(specExplicit.argv.indexOf("--model") !== -1 && specExplicit.argv.indexOf("opencode/hy3-free") !== -1, "opencode buildRun with explicit model includes --model")
  assert(specExplicit.argv.indexOf("hello") === -1 && specExplicit.stdin === "hello", "opencode buildRun with explicit model passes prompt via stdin only")

  const resumeArgv = adapter.buildResume("ses_12345", AiConfig.defaults())
  eq(resumeArgv[0], "opencode", "opencode buildResume calls opencode binary")
  assert(resumeArgv.indexOf("run") === -1, "opencode buildResume does NOT use batch 'run' subcommand")
  assert(resumeArgv.indexOf("--session") !== -1, "opencode buildResume passes --session")
  assert(resumeArgv.indexOf("ses_12345") !== -1, "opencode buildResume passes session ID")

  const resumeArgvModel = adapter.buildResume("ses_12345", { model: "opencode/hy3-free" })
  assert(resumeArgvModel.indexOf("--model") !== -1 && resumeArgvModel.indexOf("opencode/hy3-free") !== -1, "opencode buildResume with explicit model includes --model")

  const ps = {}
  let text = ""
  let sawSession = null
  let sawActivity = null
  const lines = [
    '{"type":"step_start","timestamp":1787950029880,"sessionID":"ses_12345"}',
    '{"type":"text","timestamp":1787950030080,"sessionID":"ses_12345","part":{"type":"text","text":"Hello"}}',
    '{"type":"text","timestamp":1787950030090,"sessionID":"ses_12345","part":{"type":"text","text":"Hello world"}}'
  ]
  for (const line of lines) {
    for (const ev of adapter.parseLine(line, ps)) {
      if (ev.type === "text") text += ev.text
      if (ev.type === "session") sawSession = ev.sessionRef
      if (ev.type === "activity") sawActivity = ev.activity
    }
  }
  eq(sawSession, "ses_12345", "opencode adapter captures sessionID")
  eq(sawActivity, "thinking", "opencode adapter handles step_start activity")
  eq(text, "Hello world", "opencode adapter computes incremental deltas correctly for part.text shape")

  const cls = adapter.classifyFailure(1, "Error: Insufficient balance. Manage your billing here")
  assert(cls && cls.kind === "quota", "opencode classifyFailure recognizes quota / balance error")
}

{
  // Pi: argv order, NDJSON event shapes, and session-continuity semantics
  // verified against real `pi -p ... --mode json` runs (the session event's
  // id is the ONLY authoritative sessionRef; text_delta events are already
  // incremental; thinking/toolcall deltas stay activity-only; turn_end and
  // agent_end both carry the full answer for the finalText fallback).
  const adapter = AiAdapters.get("pi")
  assert(adapter !== null, "pi adapter registered")

  const spec = adapter.buildRun("hello", null, AiConfig.defaults())
  const pIdx = spec.argv.indexOf("-p")
  assert(pIdx !== -1 && pIdx === spec.argv.length - 1, "pi buildRun enables non-interactive -p mode without a positional prompt in argv")
  assert(spec.argv.indexOf("hello") === -1, "pi buildRun keeps prompt out of argv")
  eq(spec.stdin, "hello", "pi buildRun passes prompt via stdin")
  assert(spec.argv.indexOf("--mode") !== -1 && spec.argv[spec.argv.indexOf("--mode") + 1] === "json", "pi buildRun streams NDJSON events")
  assert(spec.argv.indexOf("--no-tools") !== -1, "pi buildRun disables tools in headless overlay mode so shell/file-write tools cannot run without approval")
  assert(spec.argv.indexOf("--no-tools") < pIdx, "pi buildRun places --no-tools before -p")
  const specModel = adapter.buildRun("hello", null, { model: "opencode-go/qwen3.8-flash" })
  assert(specModel.argv.indexOf("--model") !== -1 && specModel.argv.indexOf("opencode-go/qwen3.8-flash") !== -1, "pi buildRun with explicit model includes --model")
  assert(specModel.argv.indexOf("--model") < specModel.argv.indexOf("-p"), "pi buildRun groups options before -p")
  assert(specModel.argv.indexOf("hello") === -1 && specModel.stdin === "hello", "pi buildRun with explicit model passes prompt via stdin only")

  const resumeArgv = adapter.buildResume("01a0736b-5551-7689-99ae-b04e08489f3a", AiConfig.defaults())
  eq(resumeArgv[0], "pi", "pi buildResume calls the pi binary")
  assert(resumeArgv.indexOf("--no-tools") === -1, "pi buildResume restores full interactive tools after terminal handoff")
  assert(resumeArgv.indexOf("--session-id") !== -1 && resumeArgv.indexOf("01a0736b-5551-7689-99ae-b04e08489f3a") !== -1, "pi buildResume resumes the exact session id")
  const resumeArgvModel = adapter.buildResume("sess-x", { model: "opencode/hy3-free" })
  assert(resumeArgvModel.indexOf("--model") !== -1 && resumeArgvModel.indexOf("opencode/hy3-free") !== -1, "pi buildResume with explicit model includes --model")

  const ps = {}
  let text = ""
  let sawSession = null
  const lines = [
    '{"type":"session","version":3,"id":"01a0736b-5551-7689-99ae-b04e08489f3a","timestamp":"2026-09-05T21:13:29.170Z","cwd":"/home/mark"}',
    '{"type":"turn_start"}',
    '{"type":"message_update","usage":{},"assistantMessageEvent":{"type":"thinking_start","contentIndex":0}}',
    '{"type":"message_update","usage":{},"assistantMessageEvent":{"type":"thinking_delta","contentIndex":0,"delta":"The user wants exactly"}}',
    '{"type":"message_update","usage":{},"assistantMessageEvent":{"type":"text_delta","contentIndex":1,"delta":"Hello"}}',
    '{"type":"message_update","usage":{},"assistantMessageEvent":{"type":"toolcall_delta","contentIndex":2,"delta":"{\"cmd\":\"echo\"}"}}',
    '{"type":"message_update","usage":{},"assistantMessageEvent":{"type":"text_delta","contentIndex":1,"delta":" world"}}',
    '{"type":"turn_end","message":{"role":"assistant","content":[{"type":"thinking","thinking":"..."},{"type":"text","text":"Hello world"}],"stopReason":"stop"},"toolResults":[]}',
    '{"type":"agent_end","messages":[{"role":"user","content":[{"type":"text","text":"hello"}]},{"role":"assistant","content":[{"type":"thinking","thinking":"..."},{"type":"text","text":"Hello world"}]}],"willRetry":false}'
  ]
  for (const line of lines) {
    for (const ev of adapter.parseLine(line, ps)) {
      if (ev.type === "text") text += ev.text
      if (ev.type === "session") sawSession = ev.sessionRef
    }
  }
  eq(sawSession, "01a0736b-5551-7689-99ae-b04e08489f3a", "pi adapter captures the session id from the session event")
  eq(text, "Hello world", "pi adapter reconstructs streamed text from text_delta events only — thinking and toolcall deltas are never answer text")
  eq(ps.finalText, "Hello world", "pi adapter stashes the agent_end full text as a fallback")

  const cls = adapter.classifyFailure(1, "error: API key not configured")
  assert(cls && cls.kind === "auth", "pi classifyFailure routes auth stderr through the generic classifier")
}

{
  // Malformed JSON / unknown event types must never throw for any adapter.
  for (const id of ["claude", "codex", "agy", "opencode", "pi"]) {
    const adapter = AiAdapters.get(id)
    let threw = false
    try {
      adapter.parseLine("not json at all {{{", {})
      adapter.parseLine('{"type":"some_totally_unknown_future_event","foo":"bar"}', {})
      adapter.parseLine("", {})
      adapter.parseLine(undefined, {})
    } catch (e) {
      threw = true
    }
    assert(!threw, id + ".parseLine never throws on malformed/unknown/empty input")
  }
}

// ---------------------------------------------------------- AiBackend -----

{
  eq(AiBackend.matchPrefix("ai explain io_uring", "ai "), "explain io_uring", "matchPrefix extracts the prompt after the default prefix")
  eq(AiBackend.matchPrefix("AI Explain X", "ai "), "Explain X", "matchPrefix is case-insensitive")
  eq(AiBackend.matchPrefix("  ai   explain X", "ai "), "explain X", "matchPrefix tolerates leading/extra whitespace")
  eq(AiBackend.matchPrefix("ai", "ai "), null, "matchPrefix requires text after the prefix (bare prefix isn't AI mode yet)")
  eq(AiBackend.matchPrefix("aiexplain", "ai "), null, "matchPrefix does not match a prefix glued to the next word")
  eq(AiBackend.matchPrefix("go something", "ai "), null, "matchPrefix does not match an unrelated prefix")
  eq(AiBackend.matchPrefix("ask something", "ask "), "something", "matchPrefix honors a configured custom prefix")
}

{
  AiBackend.loadConfig(JSON.stringify({ agent: "claude" }))
  const disp = AiBackend.agentDisplay()
  eq(disp, { agentId: "claude", agentLabel: "Claude", binary: "claude", modelLabel: null, supported: true },
    "agentDisplay reflects loaded config before any generation starts")
}

{
  AiBackend.loadConfig(null)
  const g1 = AiBackend.beginGeneration("first prompt")
  assert(g1.generation === 1 || g1.generation > 0, "beginGeneration returns a positive generation id")
  assert(Array.isArray(g1.argv) && g1.argv[0] === "setsid", "spawned argv is wrapped with setsid for group isolation")
  assert(g1.argv.indexOf("first prompt") === -1, "prompt is never placed in spawned argv")
  eq(g1.stdin, "first prompt", "prompt is returned on the private stdin channel")

  const genA = g1.generation
  let snap = AiBackend.handleLine(genA, '{"type":"system","subtype":"init","session_id":"sess-a","cwd":"/"}')
  eq(snap.state, "running", "state advances to running on first parsed event")
  eq(snap.sessionRef, "sess-a", "session ref captured mid-stream")

  // Cancel generation A, then immediately start generation B (race test,
  // plan §26.4): late events tagged with A's generation must never mutate
  // B's session.
  AiBackend.cancel()
  const g2 = AiBackend.beginGeneration("second prompt")
  const genB = g2.generation
  assert(genB > genA, "generation counter is monotonically increasing")

  const staleResult = AiBackend.handleLine(genA, '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"LEAKED FROM A"}}}')
  assert(staleResult === null, "late event tagged with the old generation is rejected outright")

  const bSnap = AiBackend.handleLine(genB, '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"real B text"}}}')
  assert(bSnap.rawText.indexOf("LEAKED FROM A") === -1, "B's rawText never contains A's leaked text")
  eq(bSnap.rawText, "real B text", "B's rawText only contains B's own text")

  const staleExit = AiBackend.handleExit(genA, 0)
  assert(staleExit === null, "late process-exit from the old generation cannot move B to Ready")
  eq(AiBackend.snapshot().state, "running", "B's state is unaffected by A's stale exit callback")
}

// P0-1 regression test — QA finding: the test above only proves AiBackend's
// OWN generation guard (isStale) works when handed the correct old gen id
// directly. It can never catch the REAL bug, which lives one layer up: a
// naive Find.qml ping-pong that reassigns a Process's `.gen`/command/running
// while that Process's PREVIOUS OS incarnation is still alive. Verified
// Quickshell fact (quickshell/src/io/process.cpp): `running` stays true
// until the OS process genuinely exits, even after running=false requests
// termination — so blindly ping-ponging can silently overwrite `.gen` on a
// slot whose old process hasn't died yet; when it FINALLY does die, its
// last stdout flush and exit event read the ALREADY-OVERWRITTEN `.gen` and
// get misattributed to the new generation (spec §26.4 — worst case, Enter
// then resumes the WRONG conversation).
//
// This test simulates Find.qml's actual dispatch logic — using the real,
// exported AiBackend.pickFreeSlot oracle Find.qml calls before ever
// touching a Process — against a mock of the two slots that faithfully
// reproduces the verified Quickshell fact above (cancelling does NOT make
// `running` false; only a real "process exit" does). It reproduces the
// exact QA-specified trigger: submit(gen1->A) -> cancel -> submit(gen2->B)
// -> cancel -> submit(gen3) while gen1's CLI is still dying.
{
  function makeMockSlot() { return { running: false, gen: 0, command: null, stdinPayload: "" } }

  // Mirrors Find.qml's aiDispatchOrQueue(): the ONLY correct way to hand a
  // generation to a slot — must go through pickFreeSlot, must queue instead
  // of touching a busy slot.
  function mockDispatch(slots, pendingBox, generation, argv, stdinPayload) {
    var slot = AiBackend.pickFreeSlot(slots.A.running, slots.B.running)
    if (slot === null) { pendingBox.value = { generation: generation, argv: argv, stdin: stdinPayload || "" }; return }
    pendingBox.value = null
    var proc = slots[slot]
    proc.gen = generation
    proc.stdinPayload = stdinPayload || ""
    proc.command = argv
    proc.running = true
  }

  // Mirrors Find.qml's aiTryDispatchPending(), called once a slot is
  // verified free (a real exit just happened).
  function mockTryDispatchPending(slots, pendingBox) {
    if (!pendingBox.value) return
    var slot = AiBackend.pickFreeSlot(slots.A.running, slots.B.running)
    if (slot === null) return
    var pending = pendingBox.value
    pendingBox.value = null
    var proc = slots[slot]
    proc.gen = pending.generation
    proc.stdinPayload = pending.stdin || ""
    proc.command = pending.argv
    proc.running = true
  }

  AiBackend.loadConfig(JSON.stringify({ agent: "claude" }))
  AiBackend.cancel()

  var slots = { A: makeMockSlot(), B: makeMockSlot() }
  var pendingBox = { value: null }

  // submit gen1 -> dispatched onto A (both slots free, A wins ties)
  var g1 = AiBackend.beginGeneration("first")
  mockDispatch(slots, pendingBox, g1.generation, g1.argv, g1.stdin)
  eq(slots.A.gen, g1.generation, "gen1 dispatched onto slot A")
  eq(slots.A.stdinPayload, "first", "gen1 stdin payload attached to slot A")
  assert(slots.A.running === true, "slot A is running gen1")

  // cancel — per the verified Quickshell fact, this does NOT make A stop
  // running; the mock deliberately leaves slots.A.running === true, exactly
  // like the real Process would.
  AiBackend.cancel()

  // submit gen2 -> A is still busy (still "dying"), so gen2 must land on B.
  var g2 = AiBackend.beginGeneration("second")
  mockDispatch(slots, pendingBox, g2.generation, g2.argv, g2.stdin)
  eq(slots.B.gen, g2.generation, "gen2 dispatched onto slot B because A is still busy")
  eq(slots.B.stdinPayload, "second", "gen2 stdin payload attached to slot B")
  assert(pendingBox.value === null, "no queueing needed yet — B was free")

  // cancel again — B doesn't stop running either, for the same reason.
  AiBackend.cancel()

  // submit gen3 -> BOTH slots are still "dying". The critical assertion:
  // slot A's `.gen` must NOT be touched while A is still alive. A naive
  // ping-pong (A, B, A, B, ... with no busy-check) would overwrite
  // slots.A.gen to gen3 right here — this is exactly the bug.
  var g3 = AiBackend.beginGeneration("third")
  mockDispatch(slots, pendingBox, g3.generation, g3.argv, g3.stdin)
  assert(pendingBox.value !== null && pendingBox.value.generation === g3.generation,
    "gen3 is queued instead of dispatched, because both slots are still busy")
  eq(pendingBox.value.stdin, "third", "queued gen3 preserves its stdin payload until a slot frees up")
  eq(slots.A.gen, g1.generation,
    "slot A's .gen is untouched while A is still dying — this is the actual P0-1 fix; a naive ping-pong would fail this assertion")

  // Now gen1's real OS process actually dies. Its stdout parser flushes a
  // remainder line and `exited` fires — Find.qml would read slots.A.gen at
  // that moment, which is STILL g1 (never overwritten), so both correctly
  // resolve against gen1, not gen3.
  const leakedLine = AiBackend.handleLine(slots.A.gen,
    '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"LEAKED FROM GEN1"}}}')
  assert(leakedLine === null, "gen1's late stdout is rejected by AiBackend (gen1 was already cancelled) — never reaches gen3's session")

  const exitSnap = AiBackend.handleExit(slots.A.gen, 0)
  assert(exitSnap === null, "gen1's late exit is rejected by AiBackend — cannot wrongly promote gen3 to Ready using gen1's data")
  slots.A.running = false // the OS process is now genuinely gone
  mockTryDispatchPending(slots, pendingBox)

  // Slot A is now verified free, so the queued gen3 is dispatched onto it
  // as a genuinely FRESH start (not a latched deferred one).
  eq(slots.A.gen, g3.generation, "queued gen3 is dispatched onto slot A only once A is verified free (running === false)")
  eq(slots.A.stdinPayload, "third", "queued gen3 delivers its stdin payload once dispatched onto slot A")
  assert(slots.A.running === true, "slot A is now running gen3")
  assert(pendingBox.value === null, "the queue is drained")

  // Finally: gen3's own session must contain only its own text/identity —
  // no leakage from gen1 despite reusing the same Process slot.
  const g3Snap = AiBackend.handleLine(slots.A.gen,
    '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"real gen3 text"}}}')
  eq(g3Snap.rawText, "real gen3 text", "gen3's rawText contains only its own text — no leakage from gen1 despite slot reuse")
  eq(g3Snap.generation, g3.generation, "the session AiBackend is tracking is genuinely gen3, not a contaminated gen1/gen3 mix")

  // pickFreeSlot itself, directly: the decision oracle Find.qml relies on.
  eq(AiBackend.pickFreeSlot(true, true), null, "pickFreeSlot: both busy -> must queue, never pick a busy slot")
  eq(AiBackend.pickFreeSlot(true, false), "B", "pickFreeSlot: only B free -> B")
  eq(AiBackend.pickFreeSlot(false, true), "A", "pickFreeSlot: only A free -> A")
  eq(AiBackend.pickFreeSlot(false, false), "A", "pickFreeSlot: both free -> A (deterministic tie-break)")
}

{
  // Full run-to-Ready + drain behavior, including raw/displayed separation.
  AiBackend.loadConfig(JSON.stringify({ streamFlushMs: 16, drainBaseCps: 1 })) // near-zero starting rate so pendingText survives many ticks
  AiBackend.cancel()
  const g = AiBackend.beginGeneration("drain test")
  const gen = g.generation
  AiBackend.handleLine(gen, '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"AB"}}}')
  let snap = AiBackend.snapshot()
  eq(snap.displayedText, "", "NOTHING renders in the same callback text arrives in — even the first chunk is paced through the typewriter (no immediate-flush fast path)")
  eq(snap.pendingText, "AB", "the first chunk waits in pendingText for the display timer")

  const bigChunk = "C".repeat(500)
  AiBackend.handleLine(gen, JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: bigChunk } } }))
  snap = AiBackend.snapshot()
  assert(snap.rawText.length === 2 + 500, "rawText accumulates the full backlog immediately")
  assert(snap.displayedText.length < snap.rawText.length, "displayedText lags rawText while backlog is pending (raw/displayed separation, plan §16)")

  let ticks = 0
  while (AiBackend.snapshot().pendingText.length > 0 && ticks < 100000) {
    AiBackend.tick()
    ticks++
  }
  assert(ticks > 1, "draining a large backlog takes more than one tick (the ramped typewriter law, not an unbounded single-tick dump — plan §17)")
  eq(AiBackend.snapshot().displayedText, AiBackend.snapshot().rawText, "once fully drained, displayedText exactly equals rawText")

  // pendingText is already 0 here, so handleExit()'s own return already
  // reflects the settled state (finishDraining() runs synchronously inside
  // it) — tick() would now correctly return null on a no-op call, so use
  // handleExit()'s return directly rather than calling tick() again.
  const finalSnap = AiBackend.handleExit(gen, 0)
  eq(finalSnap.state, "ready", "state reaches ready once process exited and backlog fully drained")
  assert(finalSnap.canHandoff === false, "canHandoff stays false when no sessionRef was ever captured (no faked continuity)")
}

{
  // Agy returned-id continuity + stream-json stdin + handoff argv end to end.
  AiBackend.loadConfig(JSON.stringify({ agent: "agy" }))
  AiBackend.cancel()
  const g = AiBackend.beginGeneration("zebra test")
  const gen = g.generation
  assert(g.argv.indexOf("--input-format") !== -1 && g.argv[g.argv.indexOf("--input-format") + 1] === "stream-json",
    "agy generation uses --input-format stream-json")
  assert(g.argv.indexOf("zebra test") === -1, "agy generation keeps prompt out of argv")
  eq(JSON.parse(g.stdin), { event: "user", message: { content: "zebra test" } },
    "agy generation sends prompt as stream-json user frame on stdin")

  AiBackend.handleLine(gen, JSON.stringify({ event: "init", conversation_id: "server-assigned-id" }))
  AiBackend.handleLine(gen, JSON.stringify({ event: "step_update", step_update: { conversation_id: "server-assigned-id", step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "ZEBRA" } }))
  // Even a 5-char answer is paced through the typewriter now, so the exit
  // lands in Draining and a few ticks are needed to reach Ready.
  AiBackend.handleExit(gen, 0)
  const snap = drainToReady()
  eq(snap.state, "ready", "a tiny answer still settles to Ready after its typewriter ticks")
  eq(snap.sessionRef, "server-assigned-id", "server-reported conversation_id becomes sessionRef")

  const resumeArgv = AiBackend.buildHandoffArgv()
  assert(resumeArgv.indexOf("server-assigned-id") !== -1, "handoff argv resumes the server-confirmed id")
}

{
  // Pi end-to-end: the real NDJSON shape (session event first, incremental
  // text_delta events, thinking/toolcall deltas never surfaced as text,
  // agent_end carrying the authoritative full answer) through the whole
  // AiBackend pipeline to a handoff that resumes the captured session id.
  AiBackend.loadConfig(JSON.stringify({ agent: "pi" }))
  AiBackend.cancel()
  const g = AiBackend.beginGeneration("pi e2e test")
  assert(Array.isArray(g.argv), "pi generation produces an argv")
  assert(g.argv[0] === "setsid", "pi argv is process-group wrapped like every adapter")
  const pIdx = g.argv.indexOf("-p")
  assert(pIdx !== -1 && g.argv.indexOf("pi e2e test") === -1, "pi buildRun passes -p without placing the prompt in argv")
  eq(g.stdin, "pi e2e test", "pi generation passes prompt via stdin")
  eq(g.argv[g.argv.indexOf("--mode") + 1], "json", "pi buildRun streams NDJSON events")
  assert(g.argv.indexOf("--session-id") === -1, "pi buildRun never passes a caller session id (pi assigns its own)")

  const gen = g.generation
  AiBackend.handleLine(gen, '{"type":"session","version":3,"id":"01a0736b-5551-7689-99ae-b04e08489f3a","cwd":"/home/mark"}')
  AiBackend.handleLine(gen, '{"type":"message_update","usage":{},"assistantMessageEvent":{"type":"thinking_delta","contentIndex":0,"delta":"hmm"}}')
  AiBackend.handleLine(gen, '{"type":"message_update","usage":{},"assistantMessageEvent":{"type":"text_delta","contentIndex":1,"delta":"Hello"}}')
  AiBackend.handleLine(gen, '{"type":"message_update","usage":{},"assistantMessageEvent":{"type":"text_delta","contentIndex":1,"delta":" world"}}')
  AiBackend.handleExit(gen, 0)
  const snap = drainToReady()
  eq(snap.state, "ready", "pi session reaches Ready after its typewriter drain")
  eq(snap.sessionRef, "01a0736b-5551-7689-99ae-b04e08489f3a", "pi sessionRef comes from the NDJSON session event")
  eq(snap.rawText, "Hello world", "pi text_delta events accumulate into rawText (thinking deltas excluded)")

  const resumeArgv = AiBackend.buildHandoffArgv()
  assert(Array.isArray(resumeArgv), "pi handoff argv builds from Ready")
  assert(resumeArgv.indexOf("--session-id") !== -1, "pi handoff resumes via --session-id")
  assert(resumeArgv.indexOf("01a0736b-5551-7689-99ae-b04e08489f3a") !== -1, "pi handoff carries the captured session id")
  assert(resumeArgv.indexOf("pi e2e test") === -1, "pi handoff argv never carries the prompt")
}

{
  // Unsupported agent in config must produce a clear, non-crashing error and
  // never a fake/guessed handoff.
  AiBackend.loadConfig(JSON.stringify({ model: null }))
  // Bypass validation to simulate a config file that predates a removed
  // agent, or a future config with a still-unknown id after validation.
  AiBackend.getConfig().agent = "some-future-cli"
  AiBackend.cancel()
  const g = AiBackend.beginGeneration("test")
  assert(g.argv === null, "unsupported agent never produces a spawn argv")
  assert(g.stdin === null, "unsupported agent never produces a stdin payload")
  const snap = AiBackend.snapshot()
  eq(snap.state, "error", "unsupported agent lands directly in error state")
  assert(snap.canHandoff === false, "unsupported agent never allows handoff")
}

{
  // Antigravity's real observed failure mode: exit code 0, zero stdout
  // lines, permission-wall stderr. Must still land in Error, not silently
  // look like an empty success.
  AiBackend.loadConfig(JSON.stringify({ agent: "agy" }))
  AiBackend.cancel()
  const g = AiBackend.beginGeneration("zero output test")
  const gen = g.generation
  AiBackend.handleStderrChunk(gen,
    'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.\n')
  const snap = AiBackend.handleExit(gen, 0)
  eq(snap.state, "error", "zero-stdout + exit-0 is still classified as a failure, never a silent empty success")
  eq(snap.errorKind, "permission", "the real agy permission-wall stderr is classified correctly end to end")
}

{
  // P0-3: Handoff state prevents a second Enter (or key auto-repeat) from
  // dispatching a second terminal onto the same session.
  AiBackend.loadConfig(JSON.stringify({ agent: "claude" }))
  AiBackend.cancel()
  const g = AiBackend.beginGeneration("handoff test")
  AiBackend.handleLine(g.generation, '{"type":"system","subtype":"init","session_id":"handoff-sess","cwd":"/"}')
  AiBackend.handleLine(g.generation, '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}}')
  AiBackend.handleExit(g.generation, 0)
  let snap = drainToReady() // "hello" types out over a few Draining ticks
  eq(snap.state, "ready", "reaches ready before testing handoff")

  const resumeArgv1 = AiBackend.buildHandoffArgv()
  assert(Array.isArray(resumeArgv1), "buildHandoffArgv works from Ready")

  const handoffSnap = AiBackend.beginHandoff()
  assert(handoffSnap !== null, "beginHandoff succeeds from Ready")
  eq(handoffSnap.state, "handoff", "state transitions to handoff")

  const secondHandoff = AiBackend.beginHandoff()
  assert(secondHandoff === null, "a second beginHandoff() call while already in Handoff state is rejected — this is what stops a duplicate terminal spawn (QA P0-3)")
  eq(AiBackend.snapshot().state, "handoff", "state is unchanged by the rejected second call")

  // A failed launch should let the user retry via Enter again.
  const backToReady = AiBackend.cancelHandoff()
  assert(backToReady !== null, "cancelHandoff succeeds from Handoff")
  eq(backToReady.state, "ready", "cancelHandoff returns the session to Ready so Enter can be tried again")

  const cancelWhenNotHandoff = AiBackend.cancelHandoff()
  assert(cancelWhenNotHandoff === null, "cancelHandoff is a no-op (returns null) when not actually in Handoff state")
}

{
  // Post-exit drain law (rewritten AGAIN after live-overlay feedback: the
  // previous ~300ms hard deadline flooded the whole remaining answer onto
  // the screen the moment the process exited — with fast CLIs that deliver
  // most of the text right before exit, that WAS the "bursting text"
  // complaint). Draining now runs the same exponential ramp-over-time
  // typewriter as Running, just with an accelerated ramp clock: it must
  // (1) never reveal more than the maxCps ceiling allows in one frame,
  // (2) only ever speed up (the "exponential increase in speed" ask), and
  // (3) still complete — a big backlog takes seconds of typewriter, never
  // an instant dump and never an unbounded tail (rate keeps doubling, so
  // total time grows only logarithmically with answer length).
  const streamFlushMs = 16 // real default (60Hz)
  AiBackend.loadConfig(JSON.stringify({ streamFlushMs: streamFlushMs, drainBaseCps: 60 }))
  const cfg = AiBackend.getConfig()
  AiBackend.cancel()
  const g = AiBackend.beginGeneration("big drain test")
  const bigChunk = "X".repeat(8000)
  AiBackend.handleLine(g.generation, JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: bigChunk } } }))
  AiBackend.handleExit(g.generation, 0) // -> Draining, full 8000-char backlog pending (no immediate-flush prefix)

  // floor(maxCps*dt/1000 + carry<1) can land at most 1 char over the exact
  // per-frame rate ceiling — that's the rounding carry, not a burst.
  const perTickCeiling = Math.floor((cfg.maxCps * streamFlushMs) / 1000) + 1
  let ticks = 0
  let lastRevealed = 0
  let state = "draining"
  while (state === "draining" && ticks < 2000) {
    const before = AiBackend.snapshot().displayedText.length
    const snap = AiBackend.tick() // null on a sub-character carry tick — read state via snapshot()
    const after = AiBackend.snapshot()
    const revealed = after.displayedText.length - before
    assert(revealed <= perTickCeiling, "draining tick " + ticks + " revealed " + revealed + " chars (> " + perTickCeiling + " = above the maxCps frame ceiling — a dump)")
    // The very last tick legitimately reveals only whatever is left, so the
    // only-ever-speeds-up check applies while a backlog still remains.
    if (revealed > 0 && after.pendingText.length > 0) {
      assert(revealed >= lastRevealed - 1, "draining tick " + ticks + " revealed LESS than the previous tick (" + revealed + " < " + lastRevealed + " - 1) — the typewriter must only ever speed up")
      lastRevealed = revealed
    }
    state = snap ? snap.state : after.state
    ticks++
  }

  const finalSnap = AiBackend.snapshot()
  eq(finalSnap.state, "ready", "an 8000-char backlog still reaches Ready (drain always completes)")
  eq(finalSnap.displayedText, finalSnap.rawText, "fully drained: displayedText exactly equals rawText")
  // Loose analytic sanity bound (not an exact count): defaults + 2x drain
  // acceleration put an 8000-char worst case around ~4s of simulated time;
  // 6s of ticks is comfortable headroom without ever tolerating a stall.
  assert(ticks <= Math.ceil(6000 / streamFlushMs), "an 8000-char backlog completes within ~6s of accelerated typewriter (" + ticks + " ticks at " + streamFlushMs + "ms/tick)")
  assert(ticks > 50, "an 8000-char backlog takes MANY ticks — a typewriter, never the old ~300ms flood (" + ticks + " ticks)")
}

{
  // Typewriter regression test (third rewrite, after live-overlay feedback
  // that the backlog-proportional catch-up law STILL burst — a large chunk
  // arriving meant a proportionally large reveal that same frame). Replays
  // the REAL chunk boundaries captured from a live `claude -p ...
  // --include-partial-messages` run (fixtures/claude_zebra_qa2_1.out from
  // the QA scratchpad — genuine model output, split at the actual
  // text_delta event boundaries the CLI emitted) through a full simulated
  // 16ms-tick timeline of handleLine()+tick(), with a deterministic
  // synthetic arrival schedule including one deliberately injected burst
  // (three real chunks landing on the same tick). Under the ramp-over-time
  // law, that burst must have ZERO effect on the per-tick reveal — the
  // typewriter's speed is a function of elapsed reveal time only, and only
  // ever increases.
  AiBackend.loadConfig(null) // real defaults: 60cps start, x2 per 500ms, 2400cps cap, 16ms ticks
  const cfg = AiBackend.getConfig()
  AiBackend.cancel()
  const TICK_MS = cfg.streamFlushMs
  const perTickCeiling = Math.floor((cfg.maxCps * TICK_MS) / 1000) + 1 // +1 = fractional carry, not a burst

  const realChunks = [
    "I'll update the existing memory with the new codename.",
    "Done — I've updated the existing memory: your project codename is now **",
    "ZEBRA-QA-ROUND-2", "** (noting it was previously ZEBRA). ",
    "This will persist across future sessions."
  ]
  // Chunk 0 lands at tick 0 and is paced like everything else (there is no
  // immediate-flush fast path — the typewriter starts on the first tick).
  // Chunks 2,3,4 all land on tick 5 together — the injected burst.
  const arrivalTick = [0, 2, 5, 5, 5]

  const g = AiBackend.beginGeneration("zebra")
  var deliveredIdx = 0
  var displayedLenPrev = 0
  var lastRevealed = 0
  var currentTick = 0
  const MAX_TICKS = 500

  function deliverDueChunks(tick) {
    while (deliveredIdx < realChunks.length && arrivalTick[deliveredIdx] <= tick) {
      AiBackend.handleLine(g.generation, JSON.stringify({
        type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: realChunks[deliveredIdx] } }
      }))
      deliveredIdx++
    }
  }

  function checkTick() {
    AiBackend.tick() // may return null on a sub-character carry tick — always re-snapshot
    const after = AiBackend.snapshot()
    const revealed = after.displayedText.length - displayedLenPrev
    // (a) no single tick may reveal more than the maxCps frame ceiling —
    // even on the tick where three chunks landed at once. Backlog size
    // must have no influence on reveal size (the previous two laws' bug).
    if (currentTick > 0) {
      assert(revealed <= perTickCeiling, "tick " + currentTick + " revealed " + revealed + " chars in one step (>" + perTickCeiling + " = a burst dump, exactly the reported bug)")
    }
    // (b) among ticks that reveal text (and aren't the final clamped-to-
    // whatever-is-left tick), the reveal count only ever grows (±1 for the
    // fractional carry): the requested "exponential increase in speed".
    if (currentTick > 0 && revealed > 0 && after.pendingText.length > 0) {
      assert(revealed >= lastRevealed - 1, "tick " + currentTick + " revealed LESS than an earlier tick (" + revealed + " < " + lastRevealed + " - 1) — the typewriter slowed down")
      lastRevealed = revealed
    }
    displayedLenPrev = after.displayedText.length
    currentTick++
  }

  while (deliveredIdx < realChunks.length && currentTick < MAX_TICKS) {
    deliverDueChunks(currentTick)
    checkTick()
  }
  // Type out whatever is still pending after the last real chunk arrives,
  // same pacing checks, before the process "exits" below.
  while (AiBackend.snapshot().pendingText.length > 0 && currentTick < MAX_TICKS) {
    checkTick()
  }

  assert(currentTick < MAX_TICKS, "streaming converges within the simulated tick budget (sanity)")
  assert(currentTick > 20, "a ~210-char answer takes a meaningful number of ticks to type out — a typewriter, not a dump (" + currentTick + " ticks)")

  // (c) The process "exits" with the paced backlog already typed out, so
  // Draining settles synchronously inside handleExit(); if any residue
  // remained, the accelerated ramp would finish it — either way Ready must
  // arrive with displayedText === rawText, byte-exact.
  const exitSnap = AiBackend.handleExit(g.generation, 0)
  var drainTicks = 0
  var finalState = exitSnap
  while (finalState.state === "draining" && drainTicks < 200) {
    const t = AiBackend.tick()
    if (t) finalState = t
    drainTicks++
  }
  eq(finalState.state, "ready", "reaches Ready once fully drained — item 7(c)")
  eq(finalState.displayedText, finalState.rawText, "displayedText === rawText at Ready — item 7(c)")
  eq(finalState.rawText, realChunks.join(""), "the full real answer is reproduced byte-exact, in order")
}

{
  // Supplementary stress sanity (not fixture-based, synthetic): a large
  // sudden RUNNING-state burst (mimicking an adapter like Codex handing
  // back a big non-incremental chunk) must have NO effect on the per-tick
  // reveal — under the ramp-over-time law the typewriter's speed depends
  // only on elapsed reveal time, so the 4000 queued chars type out at the
  // same accelerating pace a 40-char answer would start at: the reveal per
  // tick only ever grows (±1 fractional carry), stays under the maxCps
  // frame ceiling, and never jumps discontinuously when the burst lands.
  AiBackend.loadConfig(null)
  const cfg = AiBackend.getConfig()
  const perTickCeiling = Math.floor((cfg.maxCps * cfg.streamFlushMs) / 1000) + 1
  AiBackend.cancel()
  const g = AiBackend.beginGeneration("large burst test")
  AiBackend.handleLine(g.generation, '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"AB"}}}') // tiny first chunk, paced like everything else
  const burst = "Z".repeat(4000)
  AiBackend.handleLine(g.generation, JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: burst } } }))

  var lastRevealed = 0
  var ticks = 0
  var pending = AiBackend.snapshot().pendingText.length
  while (pending > 0 && ticks < 1000) {
    const before = AiBackend.snapshot().displayedText.length
    AiBackend.tick() // null on a sub-character carry tick — always re-snapshot
    const snap = AiBackend.snapshot()
    const revealed = snap.displayedText.length - before
    assert(revealed <= perTickCeiling, "tick " + ticks + " revealed " + revealed + " chars (>" + perTickCeiling + " = above the maxCps frame ceiling — the burst leaked into the reveal size)")
    // Only ever accelerates (the final clamped-to-remainder tick exempt).
    if (revealed > 0 && snap.pendingText.length > 0) {
      assert(revealed >= lastRevealed - 1, "tick " + ticks + " revealed LESS than the previous tick (" + revealed + " < " + lastRevealed + " - 1) — the typewriter slowed down")
      lastRevealed = revealed
    }
    pending = snap.pendingText.length
    ticks++
  }
  eq(AiBackend.snapshot().displayedText.length, 2 + 4000, "the full burst is eventually revealed, nothing lost")
  assert(ticks > 50, "a 4000-char sudden burst takes MANY ticks to type out — time-paced, never backlog-proportional (" + ticks + " ticks)")
}

{
  // An adapter that hands back its whole answer as a single first "delta"
  // (Codex's item.updated/completed can) must not bypass pacing. There is
  // no first-chunk immediate-flush fast path at all anymore (removed after
  // live feedback that even an 80-char first-sentence flash reads as a
  // burst): the ENTIRE delta waits in pendingText and the first character
  // only appears via tick(), i.e. within one display frame, never zero.
  AiBackend.loadConfig(JSON.stringify({ streamFlushMs: 50, drainBaseCps: 60 }))
  AiBackend.cancel()
  const g = AiBackend.beginGeneration("oversized first chunk test")
  const wholeAnswerAsOneDelta = "Y".repeat(500)
  const snap = AiBackend.handleLine(g.generation, JSON.stringify({
    type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: wholeAnswerAsOneDelta } }
  }))
  eq(snap.displayedText.length, 0, "an oversized single first delta renders NOTHING synchronously — every character is paced")
  eq(snap.pendingText.length, snap.rawText.length, "the whole delta waits in pendingText; no characters are lost")
  AiBackend.tick() // first display frame (50ms at 60cps = 3 chars)
  const afterFirstTick = AiBackend.snapshot()
  assert(afterFirstTick.displayedText.length > 0, "the typewriter starts within ONE display frame — fast TTFC without a flash")
  assert(afterFirstTick.displayedText.length < 20, "and it STARTS at the base typewriter pace, not with a burst")
}

{
  // P1-8: the config used to build the resume argv (and shown as the chip's
  // modelLabel) must be the one frozen at submit time, not whatever ai.json
  // says by the time Enter/handoff happens.
  AiBackend.loadConfig(JSON.stringify({ agent: "claude", model: "opus" }))
  AiBackend.cancel()
  const g = AiBackend.beginGeneration("config snapshot test")
  AiBackend.handleLine(g.generation, '{"type":"system","subtype":"init","session_id":"snap-sess","cwd":"/"}')
  AiBackend.handleLine(g.generation, '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}}')
  AiBackend.handleExit(g.generation, 0)
  let snap = drainToReady() // "hi" types out over a couple of Draining ticks
  eq(snap.modelLabel, "opus", "chip modelLabel reflects the config the session actually ran with")

  // ai.json changes mid-run (or between runs, before resume is clicked).
  AiBackend.loadConfig(JSON.stringify({ agent: "claude", model: "haiku" }))

  snap = AiBackend.snapshot()
  eq(snap.modelLabel, "opus", "modelLabel does NOT flicker to the newly-loaded config's model — still reflects what this session actually used")

  const resumeArgv = AiBackend.buildHandoffArgv()
  assert(resumeArgv.indexOf("opus") !== -1, "resume argv uses the frozen (opus) model, not the live-reloaded (haiku) one")
  assert(resumeArgv.indexOf("haiku") === -1, "resume argv never leaks the post-submit config change")
}

{
  // P1-10: mid-stream error must not strand undrained text in pendingText —
  // this test covers the AiBackend-only INTERNAL invariant
  // (displayedText === rawText once errored), which is what makes Ctrl+C's
  // rawText copy and the answer panel both complete and consistent. This
  // alone does NOT prove the text is user-visible: whether it's actually
  // rendered on screen depends on Find.qml's aiAnswerText binding also
  // showing displayedText alongside errorMessage on Error (not errorMessage
  // alone) — that half lives in QML and isn't exercised by this Node suite.
  AiBackend.loadConfig(JSON.stringify({ streamFlushMs: 50, drainBaseCps: 1 })) // slow drain so pendingText survives
  AiBackend.cancel()
  const g = AiBackend.beginGeneration("error strands pending test")
  AiBackend.handleLine(g.generation, '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"AB"}}}')
  AiBackend.handleLine(g.generation, '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"long tail that will not have drained yet"}}}')
  let snap = AiBackend.snapshot()
  assert(snap.pendingText.length > 0, "there is undrained pendingText right before the error (test setup sanity check)")

  const errored = AiBackend.handleLine(g.generation, '{"type":"result","is_error":true,"result":"boom"}')
  eq(errored.state, "error", "adapter error transitions to Error")
  eq(errored.pendingText, "", "pendingText is flushed into displayedText on error, not stranded forever")
  eq(errored.displayedText, errored.rawText, "displayedText equals rawText once errored — the internal invariant this test actually covers")
}

{
  // P1-12: an unsupported `agent` value in ai.json gets a dedicated, clear
  // message distinct from the generic per-field warning (§26.12).
  const r = AiConfig.mergeConfig(JSON.stringify({ agent: "not-a-real-cli" }))
  eq(r.config.agent, "claude", "invalid agent still falls back to the default agent")
  assert(r.warning && r.warning.indexOf("unsupported agent") !== -1, "warning uses the dedicated unsupported-agent wording")
  assert(r.warning.indexOf("not-a-real-cli") !== -1, "warning names the actual invalid value for diagnosability")

  const r2 = AiConfig.mergeConfig(JSON.stringify({ agent: "not-a-real-cli", maxAnswerRows: -1 }))
  assert(r2.warning.indexOf("unsupported agent") !== -1, "dedicated agent wording still wins when other fields are also invalid")
  assert(r2.warning.indexOf("maxAnswerRows") !== -1, "other invalid fields are still mentioned alongside the dedicated agent message")
}

{
  // P0-6 round 2 (QA re-verification): the notify-send late-failure
  // fallback was unreachable dead code. Mechanism: the grace timer's own
  // dismiss() called the generic aiCancel(), which unconditionally bumped
  // aiHandoffAttempt — so by the time the actually-failing terminal's
  // onExited ran, `superseded` was always true and the notify-send branch
  // could never be reached. Fix: dismiss()/aiCancel() gained a
  // preserve/invalidate parameter so ONLY a genuine user-initiated cancel
  // invalidates the attempt token; the grace timer's own "assume success"
  // dismissal does not.
  //
  // This is pure control-flow/token logic with no QML dependency, so it's
  // mirrored here exactly (same shape as the P0-1 mock harness above) to
  // get a real, JS-layer regression test rather than leaving it QML-only.
  function makeHandoffHarness() {
    var state = {
      aiHandoffAttempt: 0,
      handoffProcess: { handled: true, attempt: 0, resumeArgv: null, running: false },
      dismissed: 0,
      dismissedWithPreserve: [],
      notified: [],
      handoffErrorSet: [],
      cancelHandoffCalls: 0
    }

    function aiCancel(invalidateHandoff) {
      if (invalidateHandoff !== false) state.aiHandoffAttempt++
    }

    function dismiss(preserveHandoffAttempt) {
      state.dismissed++
      state.dismissedWithPreserve.push(!!preserveHandoffAttempt)
      aiCancel(!preserveHandoffAttempt)
    }

    function startHandoff(resumeArgv) {
      state.aiHandoffAttempt++
      state.handoffProcess.attempt = state.aiHandoffAttempt
      state.handoffProcess.resumeArgv = resumeArgv
      state.handoffProcess.handled = false
      state.handoffProcess.running = true
    }

    // Mirrors aiHandoffGrace.onTriggered exactly.
    function graceFires() {
      if (state.handoffProcess.handled) return
      state.handoffProcess.handled = true
      if (state.handoffProcess.attempt !== state.aiHandoffAttempt) return
      dismiss(true) // preserveHandoffAttempt — the actual fix
    }

    // Mirrors aiHandoffProcess.onExited exactly.
    function processExits(exitCode) {
      var alreadyHandled = state.handoffProcess.handled
      state.handoffProcess.handled = true
      state.handoffProcess.running = false
      var superseded = state.handoffProcess.attempt !== state.aiHandoffAttempt
      if (exitCode === 0) {
        if (!alreadyHandled && !superseded) dismiss()
        return
      }
      if (superseded) return
      if (!alreadyHandled) {
        state.handoffErrorSet.push(true)
        state.cancelHandoffCalls++
      } else if (state.handoffProcess.resumeArgv) {
        state.notified.push(state.handoffProcess.resumeArgv)
      }
    }

    return { state: state, startHandoff: startHandoff, graceFires: graceFires, processExits: processExits, dismiss: dismiss }
  }

  // Scenario: terminal takes >400ms (grace fires first, optimistic
  // dismiss), THEN actually fails.
  {
    var h = makeHandoffHarness()
    h.startHandoff(["claude", "--resume", "sess-late-fail"])
    h.graceFires() // grace concludes "success" and dismisses
    eq(h.state.dismissed, 1, "grace timeout dismisses the overlay exactly once")
    eq(h.state.dismissedWithPreserve, [true], "the grace-triggered dismiss preserves the handoff attempt token")

    h.processExits(1) // the real process finally fails, after grace already gave up watching
    eq(h.state.notified.length, 1, "the late failure IS surfaced via notify-send — this is the actual P0-6-round-2 fix")
    eq(h.state.notified[0], ["claude", "--resume", "sess-late-fail"], "the notification carries the real resume argv so the user can act on it")
    eq(h.state.handoffErrorSet.length, 0, "no UI error write happens post-dismissal — there is no overlay left to show it in")
  }

  // Control: prove this WOULD have been dead code under the old
  // (unconditional-invalidate) behavior, so the regression test is
  // meaningful and not just restating the new design.
  {
    var h2 = makeHandoffHarness()
    function oldDismiss() { // old behavior: always invalidates, no preserve param
      h2.state.dismissed++
      h2.state.aiHandoffAttempt++
    }
    h2.startHandoff(["claude", "--resume", "sess-old-behavior"])
    // old graceFires() called oldDismiss() unconditionally:
    h2.state.handoffProcess.handled = true
    oldDismiss()
    h2.processExits(1)
    eq(h2.state.notified.length, 0, "under the OLD unconditional-invalidate behavior, the late failure is silently dropped — confirms this is a real regression test, not a restatement")
  }

  // Sanity: a genuine user cancel (Esc/prompt-edit) BEFORE the terminal
  // resolves must still fully invalidate the attempt — notify-send should
  // NOT fire for a handoff the user explicitly walked away from.
  {
    var h3 = makeHandoffHarness()
    h3.startHandoff(["claude", "--resume", "sess-user-cancelled"])
    h3.dismiss() // e.g. Esc — default invalidateHandoff=true, NOT the grace path
    h3.processExits(1) // the abandoned terminal eventually fails anyway
    eq(h3.state.notified.length, 0, "a genuinely user-cancelled handoff attempt does not fire a stale notification")
  }

  // Sanity: fast success (exits 0 before grace ever fires) still dismisses
  // normally and needs no preserve/notify machinery.
  {
    var h4 = makeHandoffHarness()
    h4.startHandoff(["claude", "--resume", "sess-fast-success"])
    h4.processExits(0)
    eq(h4.state.dismissed, 1, "a fast successful exit still dismisses immediately, without waiting for grace")
    eq(h4.state.notified.length, 0, "no notification on a clean success")
  }
}

// ----------------------------------------- marketplace hardening tests ----

{
  // 1. Streaming answer size cap (AiBackend): multi-chunk overflow must stop
  // growing rawText/pendingText past MAX_ANSWER_CHARS + TRUNCATED_NOTICE,
  // append TRUNCATED_NOTICE exactly once, keep rawText === displayedText +
  // pendingText through full draining, and ignore further chunks.
  AiBackend.loadConfig(JSON.stringify({ agent: "claude" }))
  const cap = AiBackend.MAX_ANSWER_CHARS
  const notice = AiBackend.TRUNCATED_NOTICE
  const { generation } = AiBackend.beginGeneration("huge answer")

  const chunk = "A".repeat(20000)
  let snap = null
  for (let i = 0; i < 10; i++) {
    snap = AiBackend.handleLine(generation, JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: chunk } }
    }))
  }
  assert(snap && snap.truncated === true, "streaming answer exceeding MAX_ANSWER_CHARS sets truncated=true")
  eq(snap.rawText.length, cap + notice.length, "rawText is capped strictly at MAX_ANSWER_CHARS + TRUNCATED_NOTICE")
  assert(snap.rawText.endsWith(notice), "truncated answer ends with TRUNCATED_NOTICE")
  eq(snap.rawText.split(notice).length - 1, 1, "TRUNCATED_NOTICE is appended exactly once across subsequent chunks")
  eq(snap.rawText, snap.displayedText + snap.pendingText, "rawText === displayedText + pendingText holds after truncation")

  AiBackend.handleExit(generation, 0)
  for (let i = 0; i < 5000 && AiBackend.snapshot().state !== AiBackend.State.Ready; i++) {
    AiBackend.tick()
  }
  const done = AiBackend.snapshot()
  eq(done.state, AiBackend.State.Ready, "truncated session still drains cleanly to Ready")
  eq(done.displayedText, done.rawText, "draining a truncated answer reveals the exact capped text + notice")
  eq(done.pendingText, "", "pendingText is empty once drained")

  // Exact-boundary case: chunk 1 fills MAX_ANSWER_CHARS exactly (not yet
  // truncated), chunk 2 adds 1 char -> triggers truncation notice once.
  const b2 = AiBackend.beginGeneration("exact boundary")
  const exact = "B".repeat(cap)
  let s1 = AiBackend.handleLine(b2.generation, JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text: exact } }
  }))
  assert(s1.truncated === false, "filling exactly MAX_ANSWER_CHARS does not mark truncated yet")
  eq(s1.rawText.length, cap, "exact-cap chunk retains full MAX_ANSWER_CHARS")
  let s2 = AiBackend.handleLine(b2.generation, JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text: "X" } }
  }))
  assert(s2.truncated === true, "one char past MAX_ANSWER_CHARS triggers truncation")
  eq(s2.rawText.length, cap + notice.length, "exact-boundary overflow appends TRUNCATED_NOTICE once")
  let s3 = AiBackend.handleLine(b2.generation, JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text: "Y".repeat(1000) } }
  }))
  eq(s3.rawText.length, cap + notice.length, "subsequent chunks after boundary truncation are ignored")

  // 2. Stderr buffer cap: noisy stderr cannot grow unbounded in memory.
  const b3 = AiBackend.beginGeneration("noisy stderr")
  for (let i = 0; i < 20; i++) {
    AiBackend.handleStderrChunk(b3.generation, "E".repeat(4000))
  }
  eq(AiBackend.session.stderrText.length, AiBackend.MAX_STDERR_CHARS, "stderrText is strictly capped at MAX_STDERR_CHARS")

  // 3. Adapter fallback buffer cap (agyAdapter accumulates text_delta into ps.finalText).
  const agy = AiAdapters.get("agy")
  const agyPs = {}
  const agyChunk = "D".repeat(20000)
  for (let i = 0; i < 10; i++) {
    agy.parseLine(JSON.stringify({
      event: "step_update",
      step_update: { step_type: "agent_response", text_delta: agyChunk }
    }), agyPs)
  }
  assert(agyPs.finalText.length <= AiAdapters.MAX_FINAL_TEXT_CHARS, "agyAdapter ps.finalText stays bounded at MAX_FINAL_TEXT_CHARS")

  AiBackend.cancel()
}

{
  // 4. QML UI safety & Qt 6.12 compatibility regression checks on Find.qml and Widget.qml.
  const rootDir = path.join(__dirname, "..")
  const findQml = fs.readFileSync(path.join(rootDir, "Find.qml"), "utf8")
  const widgetQml = fs.readFileSync(path.join(rootDir, "Widget.qml"), "utf8")

  assert(findQml.indexOf("Text.MarkdownText") === -1, "Find.qml does not render untrusted text with Text.MarkdownText")
  assert(findQml.indexOf("Text.RichText") === -1, "Find.qml does not render text with Text.RichText")
  assert(findQml.indexOf("Text.AutoText") === -1, "Find.qml does not use Text.AutoText")
  assert(findQml.indexOf("onLinkActivated") === -1, "Find.qml does not attach onLinkActivated to untrusted text")

  const textBlocks = findQml.match(/\bText\s*\{/g) || []
  const plainTextFormats = findQml.match(/textFormat:\s*Text\.PlainText/g) || []
  assert(textBlocks.length > 0, "Find.qml contains Text elements")
  eq(plainTextFormats.length, textBlocks.length, "every Text element in Find.qml explicitly sets textFormat: Text.PlainText")

  // Strip comments and check for unqualified Color.* (Qt 6.12 compatibility).
  const stripComments = src => src.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "")
  const findCode = stripComments(findQml)
  const widgetCode = stripComments(widgetQml)
  assert(findCode.indexOf("import qs.Commons as Commons") !== -1, "Find.qml imports qs.Commons as Commons for Qt 6.12")
  assert(!/(^|[^A-Za-z0-9_.])Color\./m.test(findCode), "Find.qml has no unqualified Color.* references")
  assert(!/(^|[^A-Za-z0-9_.])Color\./m.test(widgetCode), "Widget.qml has no unqualified Color.* references")

  // 5. Private stdin transport regression checks on Find.qml.
  assert(findCode.indexOf("root.aiDispatchOrQueue(result.generation, result.argv, result.stdin)") !== -1,
    "Find.qml passes result.stdin to aiDispatchOrQueue")
  assert(findCode.indexOf("aiProcA.write(aiProcA.stdinPayload)") !== -1,
    "Find.qml writes prompt over aiProcA stdin")
  assert(findCode.indexOf("aiProcB.write(aiProcB.stdinPayload)") !== -1,
    "Find.qml writes prompt over aiProcB stdin")
  assert(findCode.indexOf('Quickshell.execDetached(["wl-copy", root.aiSession.rawText])') === -1,
    "Find.qml does not pass AI answer text to wl-copy via argv")
  assert(findCode.indexOf("aiCopyProc.write(aiCopyProc.stdinPayload)") !== -1,
    "Find.qml copies AI answers to wl-copy over stdin")
}

// ------------------------------------------------------------- summary ----

console.log("")
console.log(pass + " passed, " + fail + " failed")
if (fail > 0) process.exit(1)
