// shared-ui.js 为构建产物(不进 Git);保留极轻类型声明,让根 tsconfig 在冷检出下 0ms 完成 @ts-check。
export function mountMemory(
  el: HTMLElement,
  source: Record<string, unknown>,
  lang?: string,
): { refresh(): void; openTopic(id: string): void; unmount(): void }

export function mountHelpers(
  el: HTMLElement,
  open: (item: unknown) => void,
  lang?: string,
): { update(rows: readonly unknown[]): void; unmount(): void }

export function mountAssignments(
  el: HTMLElement,
  source: Record<string, unknown>,
  o?: { lang?: string; here?: boolean; focus?: unknown },
): { refresh(focus?: unknown): void; unmount(): void }

export function mountThread(
  el: HTMLElement,
  source: Record<string, unknown>,
  lang?: string,
): { update(rows: readonly unknown[]): void; rows(): HTMLElement[]; selecting(): boolean; unmount(): void }
