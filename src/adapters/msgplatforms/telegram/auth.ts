import { stdin, stdout } from "node:process"
import { StringDecoder } from "node:string_decoder"
import type { UserAuthParams } from "teleproto/client/methods/auth.js"

/** A tiny raw-mode prompt: phone codes, passwords and email credentials are never echoed. */
export function privateAuthPrompts(signal?: AbortSignal, input: typeof stdin = stdin, output: typeof stdout = stdout): UserAuthParams {
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== "function") throw new Error("Telegram setup requires a private interactive terminal.")
  const ask = (label: string) => new Promise<string>((resolve, reject) => {
    const priorRaw = input.isRaw
    const priorPaused = input.isPaused()
    const decoder = new StringDecoder("utf8")
    let value = ""
    let settled = false
    const cleanup = () => {
      if (settled) return
      settled = true
      input.off("data", onData)
      input.off("end", onEnd)
      input.off("error", onError)
      signal?.removeEventListener("abort", onAbort)
      try { input.setRawMode(priorRaw ?? false) } finally {
        if (priorPaused) input.pause()
        else input.resume()
      }
    }
    const cancel = () => { cleanup(); output.write("\n"); reject(new Error("Telegram setup cancelled.")) }
    const onAbort = () => cancel()
    const onEnd = () => cancel()
    const onError = () => cancel()
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk)
      for (const char of text) {
        if (char === "\u0003" || char === "\u0004") { cancel(); return }
        if (char === "\r" || char === "\n") { cleanup(); output.write("\n"); resolve(value); return }
        if (char === "\b" || char === "\u007f") value = Array.from(value).slice(0, -1).join("")
        else if (char >= " ") value += char
      }
    }
    output.write(label)
    input.setRawMode(true)
    input.resume()
    input.on("data", onData)
    input.once("end", onEnd)
    input.once("error", onError)
    if (signal?.aborted) onAbort()
    else signal?.addEventListener("abort", onAbort, { once: true })
  })
  return {
    phoneNumber: () => ask("Telegram phone number (international format): "),
    phoneCode: () => ask("Telegram login code: "),
    password: () => ask("Telegram two-step verification password: "),
    emailAddress: () => ask("Telegram email address: "),
    emailVerification: () => ask("Telegram email verification code: "),
    onError: async () => true
  }
}
