/** In-process account binding. Session credentials stay with the account feature. */
export interface JoinedBinding {
  accountId: string
  accountOrigin: string
  generation: number
}

export interface JoinedAccount {
  joinedBinding(): JoinedBinding | null
  onJoinedBindingChange(listener: (binding: JoinedBinding | null) => void): () => void
  /** Use for synchronous decisions that share the account's logout commit boundary. */
  withJoinedBinding<T>(commit: (binding: JoinedBinding | null) => T): Promise<T>
}
