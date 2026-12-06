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

/** Optional private operator inputs. The driver must also enforce the resulting grants at runtime. */
export interface ChatInput {
  readonly hint: string
  readonly accepts: (value: string) => boolean
}

export interface ChatInventory {
  /** Add an exact individual peer when the platform cannot enumerate all direct dialogs. */
  readonly manualDirect?: ChatInput
  /** Some platforms require individual sender grants inside every selected group. */
  readonly groupAuthor?: ChatInput
  /** Stable authenticated account namespace, not a session secret. */
  readonly account?: string
  readonly chats: readonly ChatChoice[]
}

export interface ChatSelection {
  /** An account-bound driver must check this value again before admitting traffic. */
  readonly account?: string
  readonly chats: readonly ChatGrant[]
}
