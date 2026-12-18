import { Effect, Predicate, Schema } from "effect"
import type { SummaryProvider } from "../../core/bot.js"
import { DEFAULT_INPUT_CHARS, MAX_OUTPUT_BYTES, makeModelProvider, type ModelRequest } from "../../core/model.js"
import { validateTimeoutMs } from "./timeout-limits.js"

export interface OpenAIOptions {
  readonly apiKey: string
  readonly model: string
  readonly effort?: string
  readonly timeoutMs?: number
  readonly maxInputChars?: number
  readonly maxEnvelopeBytes?: number
  readonly fetch?: typeof globalThis.fetch
}
const ENDPOINT = "https://api.openai.com/v1/responses"
const OpenAIEffort = Schema.Literals(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
export const validateOpenAIEffort = (effort: unknown): string | undefined => {
  if (effort === undefined) return undefined
  if (Schema.is(OpenAIEffort)(effort)) return effort
  throw new Error("CHAT_MODEL_EFFORT must be one of none, minimal, low, medium, high, xhigh, or max for OpenAI.")
}
const MAX_ENVELOPE_BYTES = 1024 * 1024
class SafeOpenAIError extends Error {}
const ResponseEnvelope = Schema.Struct({
  status: Schema.Literal("completed"),
  output: Schema.Array(Schema.Struct({
    type: Schema.String,
    status: Schema.optionalKey(Schema.String),
    role: Schema.optionalKey(Schema.String),
    content: Schema.optionalKey(Schema.Array(Schema.Struct({
      type: Schema.String,
      text: Schema.optionalKey(Schema.String)
    })))
  }))
})

function strictSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(strictSchema)
  if (!Predicate.isObject(schema)) return schema
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema)) result[key] = strictSchema(value)
  if (result.type === "object" && Predicate.isObject(result.properties)) {
    result.required = Object.keys(result.properties)
    result.additionalProperties = false
  }
  return result
}

async function boundedBody(response: Response, limit: number, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) throw new SafeOpenAIError("OpenAI returned no response body")
  const chunks: Uint8Array[] = []
  let size = 0
  let rejectAbort!: () => void
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = () => reject(new Error("aborted")) })
  const abort = () => {
    rejectAbort()
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener("abort", abort, { once: true })
  try {
    if (signal.aborted) throw new Error("aborted")
    while (true) {
      const result = await Promise.race([reader.read(), aborted])
      if (signal.aborted) throw new Error("aborted")
      if (result.done) break
      size += result.value.byteLength
      if (size > limit) throw new Error("oversized")
      chunks.push(result.value)
    }
    if (signal.aborted) throw new Error("aborted")
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks.map(x => Buffer.from(x))))
  } finally {
    signal.removeEventListener("abort", abort)
    void reader.cancel().catch(() => {})
    try { reader.releaseLock() } catch { /* A nonconforming stream may retain a pending read. */ }
  }
}

const generate = (options: OpenAIOptions) => Effect.fn("OpenAI.generateText")(function*(request: Omit<ModelRequest, "operation">) {
  if (typeof options.apiKey !== "string" || !options.apiKey.trim()) return yield* Effect.fail(new Error("OpenAI API key is required"))
  if (typeof options.model !== "string" || !options.model.trim()) return yield* Effect.fail(new Error("OpenAI model is required"))
  let effort: string | undefined
  try { effort = validateOpenAIEffort(options.effort) } catch (error) { return yield* Effect.fail(error instanceof Error ? error : new Error("Invalid OpenAI effort")) }
  const inputLimit = options.maxInputChars ?? DEFAULT_INPUT_CHARS
  let timeoutMs: number
  try { timeoutMs = validateTimeoutMs(options.timeoutMs === undefined ? 120_000 : options.timeoutMs) }
  catch (error) { return yield* Effect.fail(error instanceof Error ? error : new Error("Invalid OpenAI timeout")) }
  const envelopeLimit = options.maxEnvelopeBytes ?? MAX_ENVELOPE_BYTES
  if (![inputLimit, envelopeLimit].every(n => Number.isSafeInteger(n) && n > 0)) return yield* Effect.fail(new Error("OpenAI limits must be positive safe integers"))
  if (request.input.length > inputLimit) return yield* Effect.fail(new Error("Transcript exceeds safe limit"))
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const controller = new AbortController()
      const abort = () => controller.abort(signal.reason)
      signal.addEventListener("abort", abort, { once: true })
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await (options.fetch ?? globalThis.fetch)(ENDPOINT, {
          method: "POST", redirect: "error", signal: controller.signal,
          headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model: options.model, instructions: request.instructions, input: request.input,
            ...(effort === undefined ? {} : { reasoning: { effort } }),
            tools: [], tool_choice: "none", store: false,
            text: { format: { type: "json_schema", name: "chat_lasso", strict: true, schema: strictSchema(request.schema) } } })
        })
        if (controller.signal.aborted) throw new Error("aborted")
        if (!response.ok) {
          void response.body?.cancel().catch(() => {})
          throw new SafeOpenAIError(`OpenAI request failed (HTTP ${response.status})`)
        }
        const body = await boundedBody(response, envelopeLimit, controller.signal)
        if (controller.signal.aborted) throw new Error("aborted")
        let raw: unknown
        try { raw = JSON.parse(body) } catch { throw new SafeOpenAIError("OpenAI returned an invalid response envelope") }
        const envelope = Schema.decodeUnknownSync(ResponseEnvelope)(raw)
        if (controller.signal.aborted) throw new Error("aborted")
        if (envelope.output.some(item => item.type !== "reasoning" && item.type !== "message"))
          throw new SafeOpenAIError("OpenAI response contained an unsupported output item")
        const messages = envelope.output.filter(item => item.type === "message")
        if (messages.length !== 1 || messages[0]!.role !== "assistant")
          throw new SafeOpenAIError("OpenAI response did not contain one assistant message")
        if (messages[0]!.status !== "completed") throw new SafeOpenAIError("OpenAI assistant message was not completed")
        const content = messages[0]!.content ?? []
        if (content.some(item => item.type === "refusal")) throw new SafeOpenAIError("OpenAI refused the request")
        const texts = content.filter(item => item.type === "output_text" && typeof item.text === "string")
        if (texts.length !== 1 || content.length !== 1) throw new SafeOpenAIError("OpenAI response did not contain one text answer")
        const text = texts[0]!.text!
        if (Buffer.byteLength(text, "utf8") > MAX_OUTPUT_BYTES) throw new SafeOpenAIError("OpenAI output exceeded safe limit")
        if (controller.signal.aborted) throw new Error("aborted")
        return text
      } finally {
        clearTimeout(timer)
        signal.removeEventListener("abort", abort)
      }
    },
    catch: error => error instanceof SafeOpenAIError ? error : new Error("OpenAI request failed or returned an invalid response")
  })
})

export function makeOpenAIProvider(options: OpenAIOptions): SummaryProvider {
  const transport = generate(options)
  return makeModelProvider(transport, {
    maxInputBytes: (options.maxInputChars ?? DEFAULT_INPUT_CHARS) * 4,
    reportDiscussionAbsence: true,
    generateGeneralText: transport, generateTopicText: transport,
    generateFollowUpText: transport, generateAnswerReviewText: transport,
    generateWindowText: transport, generateIntentText: transport, generateQuotedTaskText: transport, generateWeatherText: transport, generateCalculationText: transport
  })
}
