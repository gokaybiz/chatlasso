import { stdin, stdout } from "node:process"
import type { UserAuthParams } from "teleproto/client/methods/auth.js"

/** A tiny raw-mode prompt: phone codes, passwords and email credentials are never echoed. */
export function privateAuthPrompts(signal?: AbortSignal): UserAuthParams {
  if (!stdin.isTTY || !stdout.isTTY || typeof stdin.setRawMode !== "function") throw new Error("Telegram setup requires a private interactive terminal.")
  const ask = (label: string) => new Promise<string>((resolve, reject) => {
    const priorRaw = stdin.isRaw
    let value = ""
    let settled = false
    const cleanup = () => {
      if (settled) return
      settled = true
      stdin.off("data", onData)
      signal?.removeEventListener("abort", onAbort)
      stdin.setRawMode(priorRaw ?? false)
      stdin.pause()
    }
    const onAbort = () => { cleanup(); reject(new Error("Telegram setup cancelled.")) }
    const onData = (chunk: Buffer) => {
      for (const byte of chunk) {
        if (byte === 3) { cleanup(); stdout.write("\n"); reject(new Error("Telegram setup cancelled.")); return }
        if (byte === 13 || byte === 10) { cleanup(); stdout.write("\n"); resolve(value); return }
        if (byte === 8 || byte === 127) value = value.slice(0, -1)
        else if (byte >= 32) value += String.fromCharCode(byte)
      }
    }
    stdout.write(label)
    stdin.setRawMode(true)
    stdin.resume()
    stdin.on("data", onData)
    if (signal?.aborted) onAbort()
    else signal?.addEventListener("abort", onAbort, { once: true })
  })
  return {
    phoneNumber: () => ask("Telegram phone number (international format): "),
    phoneCode: () => ask("Telegram login code: "),
    password: () => ask("Telegram two-step verification password: "),
    emailAddress: () => ask("Telegram email address: "),
    emailVerification: () => ask("Telegram email verification code: "),
    onError: async () => false
  }
}
