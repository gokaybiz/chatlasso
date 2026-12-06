/** An operator-visible choice from a trusted driver; names are for display only. */
export interface ChatChoice {
  readonly kind: "group" | "direct"
  readonly id: string
  readonly name: string
}

/** Native drivers may require an explicit set of authenticated group senders. */
export interface ChatGrant {
  readonly kind: "group" | "direct"
  readonly id: string
  readonly authors?: readonly string[]
}

export interface ChatInventory {
  /** Stable authenticated account namespace, not a session secret. */
  readonly account?: string
  readonly chats: readonly ChatChoice[]
}

export interface ChatSelection {
  /** An account-bound driver must check this value again before admitting traffic. */
  readonly account?: string
  readonly chats: readonly ChatGrant[]
}
