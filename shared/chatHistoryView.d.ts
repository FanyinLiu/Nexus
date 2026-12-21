type HistorySession = {
  id: string
  startedAt: number
  lastActiveAt: number
  title?: string
  messages: { id: string; role: string; content: string; createdAt: string }[]
}

export type ChatHistoryView = HistorySession & { messageCount: number; preview: string }
export function chatHistoryView(session: HistorySession, expandedId: string | null): ChatHistoryView
