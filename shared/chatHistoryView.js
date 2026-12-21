// Only the expanded transcript crosses the panel boundary. Keep write models intact.
export function chatHistoryView(session, expandedId) {
  const { id, startedAt, lastActiveAt, title, messages } = session
  return {
    id, startedAt, lastActiveAt, title,
    messageCount: messages.length,
    preview: messages.at(-1)?.content ?? '',
    messages: id === expandedId
      ? messages.map(({ id, role, content, createdAt }) => ({ id, role, content, createdAt }))
      : [],
  }
}
