import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { makeCodexProvider } from "../src/codex.js"
import { runBot, type ChatDriver, type ChatMessage } from "../src/core.js"

const fakeCli = async (result: string) => {
  const dir = await mkdtemp(join(tmpdir(), "fake-codex-"))
  const script = join(dir, "codex")
  await writeFile(script, `#!/usr/bin/env node\nconst fs=require('node:fs');const a=process.argv;const i=a.indexOf('--output-last-message');if(i<0)process.exit(4);fs.writeFileSync(a[i+1],${JSON.stringify(result)});process.stdout.write('diagnostic chatter\\n')\n`)
  await chmod(script, 0o700)
  return { dir, script }
}
test("Codex boundary takes only validated output-last-message JSON", async () => {
  const fixture = await fakeCli(JSON.stringify({ participants: [{ speaker: "A", contributions: ["said x"] }], events: ["event"], discussions: [{ topic: "plan", points: ["x"], agreement: "yes", disagreementOrUncertainty: "none" }] }))
  try {
    const result = await Effect.runPromise(makeCodexProvider({ executable: fixture.script }).summarize("transcript"))
    assert.equal(result.participants[0]?.speaker, "A")
    assert.deepEqual(result.events, ["event"])
  } finally { await rm(fixture.dir, { recursive: true, force: true }) }
})
test("offline feed-to-Codex-to-quoted-reply path completes with structured JSON", async () => {
  const value = { participants: [{ speaker: "Alice", contributions: ["shared plan"] }], events: ["plan shared"], discussions: [{ topic: "plan", points: ["ship Friday"], agreement: "agreed", disagreementOrUncertainty: "none" }] }
  const fixture = await fakeCli(JSON.stringify(value))
  let notify!: (message: ChatMessage) => void
  let reply = ""
  const command: ChatMessage = { chatId: "chat", threadId: "chat", id: "command-1", timestamp: 10_000, speaker: "Alice", text: "/summarize 1", fromSelf: false, isDirect: true, mentionsSelf: false, historical: false }
  const history: ChatMessage = { ...command, id: "message-1", timestamp: 1_000, text: "We should ship Friday" }
  const driver: ChatDriver = {
    run: (cb) => Effect.sync(() => { notify = cb }),
    history: () => Effect.succeed({ messages: [history], complete: true }),
    reply: ({ id: quoted }, text) => Effect.sync(() => { reply = `${quoted}:${text}` })
  }
  try {
    await Effect.runPromise(runBot(driver, makeCodexProvider({ executable: fixture.script })))
    notify(command)
    for (let attempt = 0; attempt < 100 && reply.length === 0; attempt++) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.ok(reply.startsWith("command-1:"))
    const output = JSON.parse(reply.slice("command-1:".length)) as { summary: { participants: Array<{ speaker: string; contributions: string[] }>; events: string[] } }
    assert.equal(output.summary.participants[0]?.speaker, "Alice")
    assert.deepEqual(output.summary.participants[0]?.contributions, ["shared plan"])
    assert.deepEqual(output.summary.events, ["plan shared"])
  } finally { await rm(fixture.dir, { recursive: true, force: true }) }
})

test("Codex boundary rejects invalid final result", async () => {
  const fixture = await fakeCli("{\\\"oops\\\":true}")
  try {
    await assert.rejects(Effect.runPromise(makeCodexProvider({ executable: fixture.script }).summarize("transcript")))
  } finally { await rm(fixture.dir, { recursive: true, force: true }) }
})
