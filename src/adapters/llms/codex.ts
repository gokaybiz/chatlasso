import { Effect, Schema } from "effect"
import { spawn } from "node:child_process"
import { constants } from "node:fs"
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { SummaryProvider } from "../../core/bot.js"
import { MODEL_OPERATION_NAMES, DEFAULT_INPUT_CHARS, MAX_OUTPUT_BYTES, makeModelProvider, type ModelRequest, type OperationName } from "../../core/model.js"
import { validateTimeoutMs } from "./timeout-limits.js"

export const CODEX_FAILURE_REASONS = ["authentication_failed", "rate_limited", "cli_failed", "timeout", "spawn_failed", "invalid_output",
  "unsupported_version", "model_unavailable", "unsupported_effort", "metadata_failed", "adapter_failed"] as const
export type CodexFailureReason = typeof CODEX_FAILURE_REASONS[number]
export type CodexDiagnosticOperation = OperationName
export type CodexFailureObserver = (operation: CodexDiagnosticOperation, reason: CodexFailureReason) => void

export interface CodexOptions {
  readonly executable?: string
  readonly model?: string
  readonly effort?: string
  readonly timeoutMs?: number
  readonly maxInputChars?: number
  /** Optional privacy-safe failure hook; omitted for silent library use. */
  readonly onFailure?: CodexFailureObserver
}

const DEFAULT_MODEL = "gpt-6-luna"
const SUPPORTED_RELEASES = new Set(["codex-cli 0.169.0", "codex-cli 0.174.0"])
const MAX_DIAGNOSTIC_BYTES = 16_384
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

class CodexFailure extends Error {
  constructor(readonly reason: CodexFailureReason, message: string) { super(message) }
}

// Ignore ordinary prompt echoes and warnings. Contradictory records are not a diagnosis.
function classifyCliFailure(stderr: string): CodexFailureReason {
  let auth = false, quota = false
  for (const line of stderr.split(/\r?\n/u)) {
    if (!/^(?:ERROR|Error):\s*/u.test(line)) continue
    auth ||= /\btoken_expired\b|refresh_token_(?:reused|expired|invalidated)|(?:access|refresh|authentication)[ _-]?token.{0,100}(?:expired|could not be refreshed)|(?:expired|invalid).{0,80}(?:access|refresh)[ _-]?token|\b(?:unauthorized|http\s*401)\b/iu.test(line)
    quota ||= /\b(?:rate[ _-]?limit(?:ed| exceeded)?|usage limit|quota exceeded|too many requests|http\s*429)\b/iu.test(line)
  }
  return auth === quota ? "cli_failed" : auth ? "authentication_failed" : "rate_limited"
}

// Metadata cannot read the prompt, login or bot environment. Generation gets its JSON on stdin.
const runCli = (executable: string, args: string[], cwd: string, deadline: number, input?: string, diagnose = false) =>
  Effect.callback<string, Error>((resume) => {
    const inspect = input === undefined
    const timeoutError = inspect ? "Codex CLI metadata timed out" : "Codex CLI timed out"
    const remaining = Math.ceil(deadline - performance.now())
    if (!(remaining > 0)) return resume(Effect.fail(new CodexFailure("timeout", timeoutError)))
    const home = inspect ? join(cwd, "home") : homedir()
    const group = process.platform !== "win32"
    const child = spawn(executable, args, {
      cwd, shell: false, detached: group, stdio: [inspect ? "ignore" : "pipe", inspect ? "pipe" : "ignore", diagnose && !inspect ? "pipe" : "ignore"],
      env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: (!inspect && process.env.CODEX_HOME) || join(home, ".codex"), NO_COLOR: "1" }
    })
    let settled = false, size = 0, failure: CodexFailure | undefined
    const chunks: Buffer[] = []
    let tail = Buffer.alloc(0), truncated = false
    const stop = () => {
      if (settled || !child.pid) return
      try {
        if (group) process.kill(-child.pid, "SIGKILL") // includes a CLI launcher's native child
        else child.kill("SIGKILL")
      } catch { /* Already exited. */ }
    }
    const timer = setTimeout(() => { failure ??= new CodexFailure("timeout", timeoutError); stop() }, remaining)
    child.stderr?.on("data", (chunk: Buffer) => {
      // Keep draining even when the CLI prints more than the retained diagnostic window.
      const bytes = Buffer.concat([tail, chunk])
      truncated ||= bytes.length > MAX_DIAGNOSTIC_BYTES
      tail = Buffer.from(bytes.subarray(-MAX_DIAGNOSTIC_BYTES))
    })
    child.stdout?.on("data", (chunk: Buffer) => {
      if (failure) return
      size += chunk.length
      if (size > MAX_METADATA_BYTES) { failure = new CodexFailure("metadata_failed", "Codex CLI metadata exceeded safe limit"); stop() }
      else chunks.push(chunk)
    })
    child.once("error", () => { failure = new CodexFailure("spawn_failed", "Could not start Codex CLI") })
    child.stdin?.on("error", () => { failure ??= new CodexFailure("cli_failed", "Could not send transcript to Codex CLI") })
    const closed = new Promise<void>((resolve) => child.once("close", (code) => {
      clearTimeout(timer); settled = true; resolve()
      if (failure || code !== 0) {
        // Never treat a partial first line as an error record.
        const stderr = truncated ? tail.toString("utf8").replace(/^[^\n]*/, "") : tail.toString("utf8")
        resume(Effect.fail(failure ?? (inspect
          ? new CodexFailure("metadata_failed", "Codex CLI metadata unavailable")
          : new CodexFailure(classifyCliFailure(stderr), "Codex CLI failed"))))
      } else resume(Effect.succeed(inspect ? Buffer.concat(chunks).toString("utf8") : ""))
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
  if (!selected) throw new CodexFailure("model_unavailable", "Requested Codex model is unavailable")
  if (!selected.supported_reasoning_levels?.some(level => level.effort === effort)) throw new CodexFailure("unsupported_effort", `Requested Codex model does not support ${effort} reasoning`)
  return JSON.stringify({ models: [{ ...selected, ...restrictedSettings }] })
}

const preflight = Effect.fnUntraced(function*(executable: string, model: string, effort: string, dir: string, deadline: number) {
  const cwd = join(dir, "metadata")
  yield* Effect.tryPromise(() => mkdir(join(cwd, "home", ".codex"), { recursive: true, mode: 0o700 }))
  const version = yield* runCli(executable, ["--version"], cwd, deadline)
  if (!SUPPORTED_RELEASES.has(version.replace(/\r?\n$/, ""))) return yield* Effect.fail(new CodexFailure("unsupported_version", "Unsupported Codex CLI release"))
  const catalog = yield* runCli(executable, ["debug", "models", "--bundled"], cwd, deadline)
  const restricted = yield* Effect.try({ try: () => restrictedCatalog(catalog, model, effort), catch: e => e instanceof CodexFailure ? e : new CodexFailure("metadata_failed", e instanceof Error ? e.message : "Codex CLI model catalog is invalid") })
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

const generateText = (options: CodexOptions) => Effect.fn("Codex.generateText")(function*(request: ModelRequest<OperationName>) {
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
      yield* runCli(executable, argsFor(dir, model, effort), dir, deadline, request.input, !!options.onFailure)
      return yield* Effect.tryPromise({
        try: () => readResult(dir), catch: () => new CodexFailure("invalid_output", "Codex did not return a valid model response")
      })
    }),
    (dir) => Effect.tryPromise(() => rm(dir, { recursive: true, force: true }))
  )
})

export function makeCodexProvider(options: CodexOptions = {}): SummaryProvider {
  const generate = generateText(options)
  const transport = (request: ModelRequest<OperationName>) => generate(request).pipe(
    Effect.tapError(error => Effect.sync(() => {
      const reason = error instanceof CodexFailure ? error.reason : "adapter_failed"
      if (!MODEL_OPERATION_NAMES.includes(request.operation) || !CODEX_FAILURE_REASONS.includes(reason)) return
      try { options.onFailure?.(request.operation, reason) } catch { /* Diagnostics cannot replace provider failures. */ }
    }))
  )
  return makeModelProvider(transport, {
    maxInputBytes: (options.maxInputChars ?? DEFAULT_INPUT_CHARS) * 4, reportDiscussionAbsence: true,
    generateGeneralText: transport, generateTopicText: transport, generateFollowUpText: transport, generateAnswerReviewText: transport,
    generateWindowText: transport, generateIntentText: transport, generateQuotedTaskText: transport, generateWeatherText: transport, generateCalculationText: transport
  })
}
