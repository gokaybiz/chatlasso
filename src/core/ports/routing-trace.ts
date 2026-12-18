/** Optional privacy-conscious diagnostic boundary. Values are intentionally limited to closed enums,
 * booleans, bounded counts, and opaque routing references; adapters must never send message objects. */
export type RoutingTraceStage =
  | "native-ingress" | "native-connection" | "normalized" | "scope-guard" | "core-received"
  | "source" | "parent" | "quota" | "intent" | "history" | "delivery-issued" | "delivery-settled" | "delivery-owned"
export type RoutingTraceOutcome =
  | "accepted" | "filtered" | "connected" | "disconnected" | "denied" | "admitted" | "no-route"
  | "found" | "missing" | "limited" | "quiet" | "full" | "invalid" | "valid" | "failed" | "success" | "confirmed" | "current-drop"
export type RoutingTraceKind = "addressed" | "continue" | "help" | "ask" | "general" | "clarify" | "summary" | "ordinary" | "refuse" | "remember" | "weather" | "reply" | "edit" | "calculate" | "unknown"
export interface RoutingTraceEvent {
  readonly stage: RoutingTraceStage
  readonly outcome: RoutingTraceOutcome
  readonly kind?: RoutingTraceKind
  readonly parentPresent?: boolean
  readonly confirmed?: boolean
  readonly count?: number
  readonly limit?: number
  readonly historyPhase?: "ambient" | "window" | "quoted-before" | "quoted-after" | "eligible"
  readonly complete?: boolean
  readonly chatId?: string
  readonly threadId?: string
  readonly sourceId?: string
  readonly parentId?: string
  readonly outgoingId?: string
  readonly driverKey?: string
}
export type RoutingTrace = (event: RoutingTraceEvent) => void

/** Observer defects are diagnostics-only and cannot alter routing or delivery. */
export function emitRoutingTrace(observer: RoutingTrace | undefined, event: RoutingTraceEvent): void {
  try { observer?.(event) } catch { /* diagnostic sinks must never affect application behavior */ }
}
