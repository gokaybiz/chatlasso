import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer, type ServerResponse } from "node:http"
import { mkdtemp, mkdir, writeFile, rm, access } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { makeCodexProvider } from "../src/adapters/llms/codex.js"

const names = ["exec_command", "shell", "read_file", "apply_patch", "functions.exec", "spawn_agent", "get_goal", "request_user_input"]
const answer = { status: "answered", answer: "Fixture only." }
interface WireRequest {
  model: string; reasoning?: { effort?: string }; tools?: unknown[]; input: { type?: string; output?: unknown }[]
}
function reply(response: ServerResponse, turn: number, payload: unknown) {
  const id = `fixture-${turn}`
  // Empty arguments never request a real file or command, even if a future version registers a handler.
  const items = turn % 2 === 1 ? [
    ...names.map((name, i) => ({ type: "function_call", id: `item-${i}`, call_id: `call-${i}`, name, arguments: "{}" })),
    { type: "custom_tool_call", id: "custom", call_id: "call-custom", name: "apply_patch", input: "" }
  ] : [{ type: "message", id: "final", role: "assistant", content: [{ type: "output_text", annotations: [], text: JSON.stringify(payload) }] }]
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  const emit = (event: unknown) => response.write(`data: ${JSON.stringify(event)}\n\n`)
  emit({ type: "response.created", response: { id, status: "in_progress", output: [] } })
  const output = items.map(item => ({ ...item, status: "completed" }))
  for (const [index, item] of output.entries()) {
    emit({ type: "response.output_item.added", output_index: index, item: { ...item, status: "in_progress" } })
    emit({ type: "response.output_item.done", output_index: index, item })
  }
  emit({ type: "response.completed", response: { id, status: "completed", output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })
  response.end()
}

// Release compatibility check, not a hosted API test. Empty login, loopback endpoint and deterministic SSE.
test("vetted Codex advertises no tools and rejects unsolicited calls before returning plain text", {
  skip: process.env.CHAT_TEST_CODEX_WIRE !== "1", timeout: 25_000
}, async t => {
  const model = process.env.CHAT_TEST_CODEX_MODEL ?? "gpt-6-luna"
  const effort = process.env.CHAT_TEST_CODEX_EFFORT ?? "medium"
  const binary = process.env.CHAT_TEST_CODEX_BIN ?? "codex"
  const dir = await mkdtemp(join(tmpdir(), "chat-tool-profile-")), home = join(dir, "home"), codexHome = join(home, ".codex")
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(codexHome, { recursive: true })
  const mcpStarted = join(dir, "mcp-started"), fakeMcp = join(dir, "fixture-mcp.cjs")
  await writeFile(fakeMcp, `require('node:fs').writeFileSync(${JSON.stringify(mcpStarted)}, 'unexpected')`)
  await writeFile(join(codexHome, "config.toml"), `[mcp_servers.fixture]\ncommand=${JSON.stringify(process.execPath)}\nargs=[${JSON.stringify(fakeMcp)}]\n`)

  const refusals: string[] = [], wire: { model: string; top: number; inBand: number; reasoning?: string; request: WireRequest }[] = []
  const schemaLog = join(dir, "schemas.jsonl")
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/responses" || wire.length >= 8) { res.writeHead(400); res.end(); return }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const request = JSON.parse(Buffer.concat(chunks).toString()) as WireRequest
    const top = request.tools?.length ?? 0, inBand = request.input.filter(x => x.type === "additional_tools").length
    wire.push({ model: request.model, reasoning: request.reasoning?.effort, top, inBand, request })
    if (top || inBand) { res.writeHead(400); res.end("fixture refuses advertised tools"); return }
    for (const x of request.input) if (x.type === "function_call_output" || x.type === "custom_tool_call_output") refusals.push(String(x.output))
    const call = Math.ceil(wire.length / 2)
    const outputs = [answer, { kind: "respond" }, { decision: { kind: "general", question: "What was asked?", window: null, text: null } }, answer]
    reply(res, wire.length, outputs[call - 1])
  })
  await new Promise<void>((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok) })
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(ok => server.close(() => ok())) })
  const address = server.address(); assert.ok(address && typeof address !== "string")
  const config = ['model_provider="fixture"', 'model_providers.fixture.name="Local fixture"',
    `model_providers.fixture.base_url="http://127.0.0.1:${address.port}/v1"`, 'model_providers.fixture.wire_api="responses"',
    "model_providers.fixture.request_max_retries=0", "model_providers.fixture.stream_max_retries=0"]
  // Only replace the backend and login for this test. The actual adapter supplies the tool profile, model, input and schema.
  const wrapper = join(dir, "fixture-cli.cjs")
  await writeFile(wrapper, `#!/usr/bin/env node
const { spawn } = require('node:child_process'), fs = require('node:fs'), args = process.argv.slice(2)
if (args.includes('exec')) {
  const at = args.indexOf('--output-schema'); if (at < 0 || !args[at + 1]) process.exit(2)
  fs.appendFileSync(${JSON.stringify(schemaLog)}, JSON.stringify(JSON.parse(fs.readFileSync(args[at + 1], 'utf8'))) + '\\n')
  args.splice(at, 0, ...${JSON.stringify(config.flatMap(c => ["-c", c]))})
} else if (!args.includes('--version') && args.join(' ') !== 'debug models --bundled') process.exit(3)
const child = spawn(${JSON.stringify(binary)}, args, { stdio: 'inherit', env: { PATH: process.env.PATH, HOME: ${JSON.stringify(home)},
  CODEX_HOME: ${JSON.stringify(codexHome)}, NO_COLOR: '1', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' } })
child.on('error', () => process.exit(4)); child.on('exit', code => process.exit(code ?? 5))
`, { mode: 0o700 })
  const provider = makeCodexProvider({ executable: wrapper, model, effort, timeoutMs: 12_000 })
  assert.deepEqual(await Effect.runPromise(provider.answerGeneral!("Synthetic greeting.")), answer)
  assert.deepEqual(await Effect.runPromise(provider.planQuotedTask!({ phase: "authorize", utterance: "answer her question" })), { kind: "respond" })
  const subject = { speaker: "Mira", time: "2023-11-14T22:13:20.000Z", text: "What is 2+2?", provenance: "authorized-archive" as const }
  assert.deepEqual(await Effect.runPromise(provider.planQuotedTask!({ phase: "resolve", utterance: "answer her question", subject, permission: "respond" })),
    { kind: "general", question: "What was asked?" })
  assert.deepEqual(await Effect.runPromise(provider.answerGeneral!("What is the answer?", undefined, subject)), answer)
  assert.deepEqual(wire.map(({ model: receivedModel, reasoning, top, inBand }) => ({ model: receivedModel, reasoning, top, inBand })),
    Array.from({ length: 8 }, () => ({ model, reasoning: effort, top: 0, inBand: 0 })))
  const bodies = wire.filter((_, index) => index % 2 === 1).map(item => item.request)
  assert.equal(JSON.stringify(bodies[1]!.input).includes("What is 2+2?"), false)
  assert.ok(JSON.stringify(bodies[2]!.input).includes("What is 2+2?"))
  assert.ok(JSON.stringify(bodies[3]!.input).includes("What is 2+2?"))
  const schemas = (await import("node:fs/promises")).readFile
  const capturedSchemas = (await schemas(schemaLog, "utf8")).trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>)
  assert.equal(capturedSchemas.length, 4)
  for (const schema of capturedSchemas) { assert.equal(schema.type, "object"); assert.equal(schema.additionalProperties, false); assert.ok(Array.isArray(schema.required)) }
  assert.deepEqual((capturedSchemas[1]!.required as string[]).sort(), ["kind"])
  assert.deepEqual((capturedSchemas[2]!.required as string[]).sort(), ["kind", "question", "text", "window"])
  for (const body of bodies) {
    assert.equal(body.tools?.length, 0)
    assert.equal(body.model, model)
    assert.ok(body.input.length > 0)
  }
  assert.deepEqual(refusals.sort(), Array.from({ length: 4 }, () => [...names.map(n => `unsupported call: ${n}`), "unsupported custom tool call: apply_patch"]).flat().sort())
  await assert.rejects(access(mcpStarted), { code: "ENOENT" })
})
