/**
 * Backslash-escapes every `<` outside inline code spans so author-supplied text (step labels,
 * screen titles, narration) can never open a raw HTML tag in the rendered runbook.
 * @param {string} text
 * @returns {string}
 */
export function escapeMarkdownHtml(text) {
  if (typeof text !== 'string') return text;
  return text
    .split(/(`[^`\n]*`)/)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/(?<!\\)</g, '\\<')))
    .join('');
}
