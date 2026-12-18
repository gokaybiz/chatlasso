import { createHmac, randomBytes } from "node:crypto"
import type { RoutingTrace, RoutingTraceEvent } from "../core/ports/routing-trace.js"

const stages = new Set(["native-ingress", "native-connection", "normalized", "scope-guard", "core-received", "source", "parent", "quota", "intent", "history", "delivery-issued", "delivery-settled", "delivery-owned"])
const outcomes = new Set(["accepted", "filtered", "connected", "disconnected", "denied", "admitted", "no-route", "found", "missing", "limited", "quiet", "full", "invalid", "valid", "failed", "success", "confirmed", "current-drop"])
const kinds = new Set(["addressed", "continue", "help", "ask", "general", "clarify", "summary", "ordinary", "refuse", "remember", "weather", "calculate", "reply", "edit", "unknown"])
const historyPhases = new Set(["ambient", "window", "quoted-before", "quoted-after", "eligible"])
const prefix = "[chatlasso:trace] "

/** Creates one process-local pseudonymizer and bounded stderr sink. Raw identifiers never reach output. */
export function makeRoutingTrace(write: (line: string) => void = line => process.stderr.write(line)): RoutingTrace {
  const salt = randomBytes(32)
  let emitted = 0, capped = false
  const digest = (value: string) => createHmac("sha256", salt).update(value).digest("hex").slice(0, 20)
  const tag = (value: string | undefined) => typeof value === "string" && value.length <= 512 ? digest(value) : undefined
  const scopeTag = (event: RoutingTraceEvent, value: string | undefined) => {
    if (typeof value !== "string" || value.length > 512) return undefined
    return digest(JSON.stringify([event.driverKey ?? "", event.chatId ?? "", event.threadId ?? "", value]))
  }
  const trace: RoutingTrace = (event: RoutingTraceEvent) => {
    if (emitted >= 2000) {
      if (!capped) { capped = true; emitted++; try { write(prefix + JSON.stringify({ schema: 1, outcome: "capped" }) + "\n") } catch {} }
      return
    }
    const row: Record<string, unknown> = {
      stage: stages.has(event.stage) ? event.stage : "unknown",
      outcome: outcomes.has(event.outcome) ? event.outcome : "unknown"
    }
    if (event.kind !== undefined) row.kind = kinds.has(event.kind) ? event.kind : "unknown"
    for (const key of ["parentPresent", "confirmed", "complete"] as const)
      if (typeof event[key] === "boolean") row[key] = event[key]
    if (Number.isSafeInteger(event.count) && event.count! >= 0 && event.count! <= 20_001) row.count = event.count
    if (Number.isSafeInteger(event.limit) && event.limit! >= 0 && event.limit! <= 20_001) row.limit = event.limit
    if (event.historyPhase !== undefined && historyPhases.has(event.historyPhase)) row.historyPhase = event.historyPhase
    const driver = tag(event.driverKey)
    const chat = event.chatId === undefined ? undefined : tag(JSON.stringify([event.driverKey ?? "", event.chatId]))
    const thread = event.threadId === undefined ? undefined : tag(JSON.stringify([event.driverKey ?? "", event.chatId ?? "", event.threadId]))
    if (chat) row.chatId = chat
    if (thread) row.threadId = thread
    if (driver) row.driverKey = driver
    for (const key of ["sourceId", "parentId", "outgoingId"] as const) {
      const value = scopeTag(event, event[key]); if (value) row[key] = value
    }
    emitted++
    try { write(prefix + JSON.stringify(row) + "\n") } catch { /* diagnostic sink failures are isolated */ }
  }
  try { write(prefix + JSON.stringify({ schema: 1, session: tag(randomBytes(16).toString("hex")) }) + "\n") } catch {}
  return trace
}
