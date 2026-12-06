import { emitKeypressEvents, type Key } from "node:readline"
import { PassThrough } from "node:stream"

export interface Row { readonly label: string; readonly detail?: string; readonly checked?: boolean }
export interface PrivateTerminal {
  choose(title: string, rows: readonly Row[]): Promise<readonly number[]>
  input(title: string, initial?: string): Promise<string>
}

export const display = (s: string) => s.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").trim()
export const cancelled = () => new Error("Selection cancelled. Nothing saved.")
export function requirePrivateTerminal(): void {
  if (!process.stdin.isTTY || !process.stdout.isTTY || typeof process.stdin.setRawMode !== "function")
    throw new Error("Run chat selection or account setup in a private interactive terminal, not a redirected log.")
}

/** A local key decoder avoids leaving readline listeners on process.stdin. No private UI in piped output. */
export async function inPrivateTerminal<A>(stop: AbortController, work: (terminal: PrivateTerminal) => Promise<A>): Promise<A> {
  requirePrivateTerminal()
  const input = process.stdin, out = process.stdout, keys = new PassThrough()
  const raw = input.isRaw, paused = input.isPaused()
  const abort = () => stop.abort()
  const check = () => { if (stop.signal.aborted) throw cancelled() }
  let onKey: ((str: string | undefined, key: Key) => void) | undefined
  function keypress(str: string | undefined, key: Key = {}) {
    if (key.name === "escape" || (key.ctrl && (key.name === "c" || key.name === "d"))) abort()
    else onKey?.(str, key)
  }
  function prompt<T>(draw: () => void, handle: (s: string | undefined, key: Key, done: (value: T) => void) => void) {
    check()
    return new Promise<T>((resolve, reject) => {
      const cancel = () => { clear(); reject(cancelled()) }
      const clear = () => { onKey = undefined; stop.signal.removeEventListener("abort", cancel); out.off("resize", draw) }
      stop.signal.addEventListener("abort", cancel, { once: true })
      out.on("resize", draw)
      onKey = (s, key) => handle(s, key, value => { clear(); resolve(value) })
      draw()
    })
  }
  const screen = (lines: string[]) => out.write("\x1b[H\x1b[2J" + lines.map(display).join("\r\n") + "\r\n")
  const terminal: PrivateTerminal = {
    choose(title, rows) {
      let at = 0
      const checked = new Set(rows.flatMap((r, i) => r.checked ? [i] : []))
      const draw = () => {
        const height = Math.max(1, Math.min(20, (out.rows || 24) - 7)), start = Math.max(0, at - height + 1)
        screen([title, "↑/↓ move · Space select · Enter continue · Esc cancel", "",
          ...rows.slice(start, start + height).map((r, j) => {
            const i = start + j
            return `${i === at ? ">" : " "} [${checked.has(i) ? "x" : " "}] ${r.label}`
          }), "", rows[at]?.detail ?? "", `${checked.size} selected`])
      }
      return prompt<readonly number[]>(draw, (_s, key, done) => {
        if (key.name === "return" || key.name === "enter") { done([...checked].sort((a, b) => a - b)); return }
        if (key.name === "up") at = Math.max(0, at - 1)
        else if (key.name === "down") at = Math.min(Math.max(0, rows.length - 1), at + 1)
        else if (key.name === "space" && rows.length) { if (!checked.delete(at)) checked.add(at) }
        else return
        draw()
      })
    },
    input(title, initial = "") {
      let value = initial
      const draw = () => screen([title, "Enter confirm · Esc cancel", "", "> " + value])
      return prompt<string>(draw, (s, key, done) => {
        if (key.name === "return" || key.name === "enter") { done(value.trim()); return }
        if (key.name === "backspace") value = Array.from(value).slice(0, -1).join("")
        else if (!key.ctrl && !key.meta && s && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s) && value.length + s.length <= 8192) value += s
        else return
        draw()
      })
    }
  }
  check()
  try {
    emitKeypressEvents(keys)
    keys.on("keypress", keypress)
    input.once("end", abort).once("error", abort).once("close", abort)
    input.setRawMode(true)
    input.pipe(keys)
    out.write("\x1b[?1049h\x1b[?25l")
    return await work(terminal)
  } finally {
    onKey = undefined
    input.off("end", abort).off("error", abort).off("close", abort)
    input.unpipe(keys); keys.off("keypress", keypress); keys.destroy()
    if (!input.destroyed) { input.setRawMode(raw ?? false); if (paused || input.readableFlowing !== true) input.pause() }
    out.write("\x1b[?25h\x1b[?1049l")
  }
}
