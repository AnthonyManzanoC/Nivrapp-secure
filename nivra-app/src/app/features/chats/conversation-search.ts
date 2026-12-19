/** Local-only ranking. No message content or search terms leave the device. */
export function rankConversationTitles<T>(
  items: readonly T[], query: string, title: (item: T) => string,
  identifiers?: (item: T) => (string | null | undefined)[],
): T[] {
  const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase().trim();
  const term = normalize(query).slice(0, 256);
  if (!term) return [];
  const words = term.split(/\s+/);
  const rank = (label: string) => label === term ? 0 : label.startsWith(term) ? 1 : label.includes(term) ? 2
    : words.every(word => label.includes(word)) ? 3 : Infinity;
  return items.map((item, index) => {
    let score = rank(normalize(title(item)));
    if (score > 0 && identifiers && term !== '@') {
      for (const value of identifiers(item)) {
        if (value) score = Math.min(score, rank(normalize(value)));
      }
    }
    return { item, index, score };
  }).filter(result => Number.isFinite(result.score))
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map(result => result.item);
}
