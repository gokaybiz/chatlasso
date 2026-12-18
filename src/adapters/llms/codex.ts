import { Effect, Schema } from "effect"
import { spawn } from "node:child_process"
import { constants } from "node:fs"
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { SummaryProvider } from "../../core/bot.js"
import { DEFAULT_INPUT_CHARS, MAX_OUTPUT_BYTES, makeModelProvider, type ModelRequest } from "../../core/model.js"
import { validateTimeoutMs } from "./timeout-limits.js"

export interface CodexOptions {
  readonly executable?: string
  readonly model?: string
  readonly effort?: string
  readonly timeoutMs?: number
  readonly maxInputChars?: number
}

const DEFAULT_MODEL = "gpt-6-luna"
const SUPPORTED_RELEASES = new Set(["codex-cli 0.169.0", "codex-cli 0.174.0"])
const MAX_METADATA_BYTES = 4 * 1024 * 1024
// This complete profile is tied to the exact supported releases and checked by real-CLI loopback tests.
const disabledFeatures = [
  "shell_tool", "apps", "plugins", "hooks", "multi_agent", "computer_use", "browser_use", "view_image", "js_repl", "code_mode",
  "goals", "unified_exec", "multi_agent_v2", "sleep_tool", "tool_suggest", "skill_search", "incremental_tools"
]
const restrictedSettings = {
  tool_mode: "direct", shell_type: "disabled", apply_patch_tool_type: null, node_repl_disabled: true,
  experimental_supported_tools: [], supports_search_tool: false, use_responses_lite: false, multi_agent_version: null,
  include_skills_usage_instructions: false, include_plugin_usage_instructions: false, include_apps_usage_instructions: false
}
const argsFor = (dir: string, model: string, effort: string) => [
  "-a", "never", "exec", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--ephemeral",
  "--sandbox", "read-only", "--model", model, "-c", `model_reasoning_effort=${JSON.stringify(effort)}`, "-c", 'web_search="disabled"',
  "-c", `model_catalog_json=${JSON.stringify(join(dir, "model-catalog.json"))}`,
  "-c", 'tools.experimental_request_user_input.enabled=false', "-c", "mcp_servers={}",
  "-c", `model_instructions_file=${JSON.stringify(join(dir, "instructions.txt"))}`, "-c", "project_doc_max_bytes=0",
  ...disabledFeatures.flatMap((name) => ["--disable", name]),
  "--output-schema", join(dir, "schema.json"), "--output-last-message", join(dir, "result.json"), "-"
]

// Metadata cannot read the prompt, login or bot environment. Generation gets its JSON on stdin,
// keeps normal CLI login discovery, and takes its answer only from --output-last-message.
const runCli = (executable: string, args: string[], cwd: string, deadline: number, input?: string) =>
  Effect.callback<string, Error>((resume) => {
    const inspect = input === undefined
    const timeoutError = inspect ? "Codex CLI metadata timed out" : "Codex CLI timed out"
    const remaining = Math.ceil(deadline - performance.now())
    if (!(remaining > 0)) return resume(Effect.fail(new Error(timeoutError)))
    const home = inspect ? join(cwd, "home") : homedir()
    const group = process.platform !== "win32"
    const child = spawn(executable, args, {
      cwd, shell: false, detached: group, stdio: [inspect ? "ignore" : "pipe", inspect ? "pipe" : "ignore", "ignore"],
      env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: (!inspect && process.env.CODEX_HOME) || join(home, ".codex"), NO_COLOR: "1" }
    })
    let settled = false, size = 0, failure: string | undefined
    const chunks: Buffer[] = []
    const stop = () => {
      if (settled || !child.pid) return
      try {
        if (group) process.kill(-child.pid, "SIGKILL") // includes a CLI launcher's native child
        else child.kill("SIGKILL")
      } catch { /* Already exited. */ }
    }
    const timer = setTimeout(() => { failure ??= timeoutError; stop() }, remaining)
    child.stdout?.on("data", (chunk: Buffer) => {
      if (failure) return
      size += chunk.length
      if (size > MAX_METADATA_BYTES) { failure = "Codex CLI metadata exceeded safe limit"; stop() }
      else chunks.push(chunk)
    })
    child.once("error", () => { failure = "Could not start Codex CLI" })
    child.stdin?.on("error", () => { failure ??= "Could not send transcript to Codex CLI" })
    const closed = new Promise<void>((resolve) => child.once("close", (code) => {
      clearTimeout(timer); settled = true; resolve()
      if (failure || code !== 0) resume(Effect.fail(new Error(failure ?? (inspect ? "Codex CLI metadata unavailable" : "Codex CLI failed"))))
      else resume(Effect.succeed(inspect ? Buffer.concat(chunks).toString("utf8") : ""))
    }))
    if (input !== undefined) child.stdin!.end(input, "utf8")
    return Effect.promise(async () => { stop(); await closed })
  })

// Validate the vendor fields we depend on, but retain the *original* entry (tier, limits, etc.).
const isCatalog = Schema.is(Schema.Struct({ models: Schema.Array(Schema.Struct({
  slug: Schema.NonEmptyString,
  supported_reasoning_levels: Schema.optionalKey(Schema.Array(Schema.Struct({ effort: Schema.String })))
})) }))
const parseEffort = (effort: unknown): string => {
  if (effort === undefined) return "medium"
  if (typeof effort !== "string" || !/^[a-z][a-z0-9_-]*$/u.test(effort)) throw new Error("CHAT_MODEL_EFFORT must be a nonblank Codex effort identifier.")
  return effort
}

export const validateCodexEffort = (effort: unknown): string | undefined => effort === undefined ? undefined : parseEffort(effort)

const restrictedCatalog = (text: string, model: string, effort: string) => {
  let catalog: unknown
  try { catalog = JSON.parse(text) } catch { throw new Error("Codex CLI model catalog is invalid") }
  if (!isCatalog(catalog)) throw new Error("Codex CLI model catalog is invalid")
  if (new Set(catalog.models.map(entry => entry.slug)).size !== catalog.models.length) throw new Error("Codex CLI model catalog is ambiguous")
  const selected = catalog.models.find(entry => entry.slug === model)
  if (!selected) throw new Error("Requested Codex model is unavailable")
  if (!selected.supported_reasoning_levels?.some(level => level.effort === effort)) throw new Error(`Requested Codex model does not support ${effort} reasoning`)
  return JSON.stringify({ models: [{ ...selected, ...restrictedSettings }] })
}

const preflight = Effect.fnUntraced(function*(executable: string, model: string, effort: string, dir: string, deadline: number) {
  const cwd = join(dir, "metadata")
  yield* Effect.tryPromise(() => mkdir(join(cwd, "home", ".codex"), { recursive: true, mode: 0o700 }))
  const version = yield* runCli(executable, ["--version"], cwd, deadline)
  if (!SUPPORTED_RELEASES.has(version.replace(/\r?\n$/, ""))) return yield* Effect.fail(new Error("Unsupported Codex CLI release"))
  const catalog = yield* runCli(executable, ["debug", "models", "--bundled"], cwd, deadline)
  const restricted = yield* Effect.try({ try: () => restrictedCatalog(catalog, model, effort), catch: e => e instanceof Error ? e : new Error("Codex CLI model catalog is invalid") })
  yield* Effect.tryPromise(() => writeFile(join(dir, "model-catalog.json"), restricted, { mode: 0o600 }))
})

/** Accept only a bounded regular output from this private invocation, through one descriptor. */
async function readResult(dir: string) {
  const file = await open(join(dir, "result.json"), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const s = await file.stat(), uid = process.getuid?.()
    if (!s.isFile() || s.nlink !== 1 || (uid !== undefined && s.uid !== uid) || s.size > MAX_OUTPUT_BYTES) throw new Error("Invalid output file")
    const bytes = Buffer.alloc(s.size + 1)
    let used = 0
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, bytes.length - used)
      if (!bytesRead) break
      used += bytesRead
    }
    if (used !== s.size) throw new Error("Output changed during read")
    return bytes.toString("utf8", 0, used)
  } finally { await file.close() }
}

const generateText = (options: CodexOptions) => Effect.fn("Codex.generateText")(function*(request: Omit<ModelRequest, "operation">) {
  let effort: string, timeoutMs: number
  try {
    effort = parseEffort(options.effort)
    timeoutMs = validateTimeoutMs(options.timeoutMs === undefined ? 120_000 : options.timeoutMs)
  } catch (error) { return yield* Effect.fail(error instanceof Error ? error : new Error("Invalid Codex options")) }
  if (request.input.length > (options.maxInputChars ?? DEFAULT_INPUT_CHARS)) return yield* Effect.fail(new Error("Transcript exceeds safe limit"))
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise(() => mkdtemp(join(tmpdir(), "chat-summary-"))), // mkdtemp creates mode 0700
    Effect.fnUntraced(function*(dir) {
      const executable = options.executable ?? process.env.CODEX_BIN ?? "codex"
      const model = options.model ?? DEFAULT_MODEL
      const deadline = performance.now() + timeoutMs
      yield* preflight(executable, model, effort, dir, deadline)
      yield* Effect.tryPromise(() => writeFile(join(dir, "schema.json"), JSON.stringify(request.schema), { mode: 0o600 }))
      yield* Effect.tryPromise(() => writeFile(join(dir, "instructions.txt"), request.instructions, { mode: 0o600 }))
      yield* runCli(executable, argsFor(dir, model, effort), dir, deadline, request.input)
      return yield* Effect.tryPromise({
        try: () => readResult(dir), catch: () => new Error("Codex did not return a valid model response")
      })
    }),
    (dir) => Effect.tryPromise(() => rm(dir, { recursive: true, force: true }))
  )
})

export function makeCodexProvider(options: CodexOptions = {}): SummaryProvider {
  const transport = generateText(options)
  return makeModelProvider(transport, {
    maxInputBytes: (options.maxInputChars ?? DEFAULT_INPUT_CHARS) * 4, reportDiscussionAbsence: true,
    generateGeneralText: transport, generateTopicText: transport, generateFollowUpText: transport, generateAnswerReviewText: transport,
    generateWindowText: transport, generateIntentText: transport, generateQuotedTaskText: transport, generateWeatherText: transport, generateCalculationText: transport
  })
}
