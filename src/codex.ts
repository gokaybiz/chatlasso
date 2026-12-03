import { Effect } from "effect"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { SummaryProvider } from "./core.js"
import { DEFAULT_INPUT_CHARS, MAX_OUTPUT_BYTES, makeModelProvider, type ModelRequest } from "./model.js"

export interface CodexOptions {
  readonly executable?: string
  readonly model?: string
  readonly timeoutMs?: number
  readonly maxInputChars?: number
}

const DEFAULT_MODEL = "gpt-6-luna"
const capabilities = ["shell_tool", "apps", "plugins", "hooks", "multi_agent", "computer_use", "browser_use", "view_image", "js_repl", "code_mode"]
const argsFor = (dir: string, model: string) => [
  "-a", "never", "exec", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--ephemeral",
  "--sandbox", "read-only", "--model", model, "-c", 'model_reasoning_effort="medium"', "-c", 'web_search="disabled"',
  "-c", `model_instructions_file=${JSON.stringify(join(dir, "instructions.txt"))}`, "-c", "project_doc_max_bytes=0",
  ...capabilities.flatMap((name) => ["--disable", name]),
  "--output-schema", join(dir, "schema.json"), "--output-last-message", join(dir, "result.json"), "-"
]

const invoke = (dir: string, executable: string, model: string, input: string, timeoutMs: number) =>
  Effect.callback<void, Error>((resume) => {
    const group = process.platform !== "win32"
    // Keep login discovery, not the bot's environment or its working directory.
    const child = spawn(executable, argsFor(dir, model), {
      cwd: dir, shell: false, detached: group, stdio: ["pipe", "ignore", "ignore"],
      env: { PATH: process.env.PATH, HOME: homedir(), CODEX_HOME: process.env.CODEX_HOME ?? join(homedir(), ".codex"), NO_COLOR: "1" }
    })
    const stop = () => {
      if (!child.pid) return
      try {
        if (group) process.kill(-child.pid, "SIGKILL") // includes the CLI launcher's native child
        else child.kill("SIGKILL")
      } catch { /* Already exited. */ }
    }
    let failure: string | undefined
    const timer = setTimeout(() => { failure = "Codex CLI timed out"; stop() }, timeoutMs)
    child.once("error", () => { failure = "Could not start Codex CLI" })
    child.stdin.on("error", () => { failure ??= "Could not send transcript to Codex CLI" })
    const closed = new Promise<void>((resolve) => child.once("close", (code) => {
      clearTimeout(timer)
      resolve()
      resume(!failure && code === 0 ? Effect.void : Effect.fail(new Error(failure ?? "Codex CLI failed")))
    }))
    child.stdin.end(input, "utf8")
    return Effect.promise(async () => { stop(); await closed })
  })

const generateText = (options: CodexOptions) => Effect.fn("Codex.generateText")(function*(request: Omit<ModelRequest, "operation">) {
  if (request.input.length > (options.maxInputChars ?? DEFAULT_INPUT_CHARS)) return yield* Effect.fail(new Error("Transcript exceeds safe limit"))
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise(() => mkdtemp(join(tmpdir(), "chat-summary-"))), // mkdtemp creates mode 0700
    Effect.fnUntraced(function*(dir) {
      yield* Effect.tryPromise(() => writeFile(join(dir, "schema.json"), JSON.stringify(request.schema), { mode: 0o600 }))
      yield* Effect.tryPromise(() => writeFile(join(dir, "instructions.txt"), request.instructions, { mode: 0o600 }))
      yield* invoke(dir, options.executable ?? process.env.CODEX_BIN ?? "codex", options.model ?? DEFAULT_MODEL, request.input, options.timeoutMs ?? 120_000)
      return yield* Effect.tryPromise({
        try: async () => {
          const result = join(dir, "result.json")
          if ((await stat(result)).size > MAX_OUTPUT_BYTES) throw new Error("Output too large")
          return readFile(result, "utf8")
        }, catch: () => new Error("Codex did not return a valid model response")
      })
    }),
    (dir) => Effect.tryPromise(() => rm(dir, { recursive: true, force: true }))
  )
})

export function makeCodexProvider(options: CodexOptions = {}): SummaryProvider {
  const transport = generateText(options)
  return makeModelProvider(transport, {
    maxInputBytes: (options.maxInputChars ?? DEFAULT_INPUT_CHARS) * 4, reportDiscussionAbsence: true,
    generateGeneralText: transport, generateTopicText: transport, generateFollowUpText: transport, generateAnswerReviewText: transport
  })
}
