import { Effect, Schema } from "effect"
import type { SummaryProvider } from "./core.js"
import type { LanguageContext } from "./language.js"
import { DEFAULT_INPUT_CHARS, DEFAULT_MODEL, MAX_OUTPUT_BYTES, makeStructuredProvider, targetLanguage, type ModelOperation } from "./model-policy.js"

export interface ResponsesOptions {
  /** Explicit API billing credential; never discovered from a Codex login. */
  readonly apiKey: string
  readonly model?: string
  readonly timeoutMs?: number
  readonly maxInputChars?: number
  /** A trusted fetch implementation, e.g. for offline tests. The destination is fixed. */
  readonly fetch?: typeof globalThis.fetch
}

const ENDPOINT = "https://api.openai.com/v1/responses"
const MAX_RESPONSE_BYTES = 192_000 // Envelope, escaping and reasoning metadata in addition to the final message.
const MAX_OUTPUT_TOKENS = 8_192 // Caps generation at the server, not just the subsequent local read.
const finalMessage = Schema.Struct({ type: Schema.Literal("message"), role: Schema.Literal("assistant"), status: Schema.Literal("completed"),
  phase: Schema.optionalKey(Schema.NullOr(Schema.Literal("final_answer"))),
  content: Schema.Tuple([Schema.Struct({ type: Schema.Literal("output_text"), text: Schema.String })]) })
const decodeEnvelope = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("completed"), error: Schema.optionalKey(Schema.Null),
  output: Schema.Array(Schema.Union([finalMessage, Schema.Struct({ type: Schema.Literal("reasoning") })])) }))

async function readBounded(response: Response): Promise<string> {
  const length = response.headers.get("content-length")
  if (!response.ok || response.redirected || !response.body || (length !== null && Number(length) > MAX_RESPONSE_BYTES)) {
    void response.body?.cancel().catch(() => {})
    throw new Error("Unavailable or oversized response")
  }
  const reader = response.body.getReader(), chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {})
        throw new Error("Response too large")
      }
      if (value.byteLength) chunks.push(value)
    }
  } finally { reader.releaseLock() }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))
}

/** No tool dispatcher, follow-up, file input or continuation exists on this transport. */
export function makeResponsesProvider(options: ResponsesOptions): SummaryProvider {
  if (typeof options?.apiKey !== "string" || !options.apiKey.trim() || /[\r\n]/.test(options.apiKey)) {
    throw new Error("CHAT_MODEL_TRANSPORT=responses requires OPENAI_API_KEY.")
  }
  const key = options.apiKey.trim(), fetch = options.fetch ?? globalThis.fetch
  const request = <A>(op: ModelOperation<A>) => Effect.fn(`Responses.${op.name}`)(function*(input: string, language?: LanguageContext) {
    if (input.length > (options.maxInputChars ?? DEFAULT_INPUT_CHARS)) return yield* Effect.fail(new Error("Transcript exceeds safe limit"))
    return yield* Effect.tryPromise({
      try: async signal => {
        const response = await fetch(ENDPOINT, {
          method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? 120_000)]),
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({ model: options.model ?? DEFAULT_MODEL, reasoning: { effort: "medium" }, max_output_tokens: MAX_OUTPUT_TOKENS,
            store: false, stream: false, tools: [], tool_choice: "none", instructions: targetLanguage(language) + op.instruction,
            input: [{ role: "user", content: [{ type: "input_text", text: input }] }],
            text: { format: { type: "json_schema", name: op.name, strict: true, schema: op.jsonSchema } } })
        })
        const { output } = decodeEnvelope(JSON.parse(await readBounded(response)))
        const replies = output.filter(item => item.type === "message")
        if (replies.length !== 1) throw new Error("Expected one final message")
        const text = replies[0]!.content[0].text
        if (Buffer.byteLength(text, "utf8") > MAX_OUTPUT_BYTES) throw new Error("Output too large")
        return op.decode(JSON.parse(text))
      }, catch: () => new Error(`Responses did not return a valid ${op.resultName}`)
    })
  })
  return makeStructuredProvider(request)
}
