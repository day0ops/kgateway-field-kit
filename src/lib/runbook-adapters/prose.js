import { codifyProse } from './codify.js';

/**
 * Applies `codifyProse` to every prose line outside fenced code: headings, step labels, tables,
 * HTML and quoted blocks are left as written.
 * @param {string} markdown
 * @returns {string}
 */
export function codifyDocument(markdown) {
  let inFence = false;
  return markdown
    .split('\n')
    .map(line => {
      if (line.startsWith('```')) {
        inFence = !inFence;
        return line;
      }
      // A bold-only line is a step label, which is already escaped and never code.
      return inFence || /^(#|\||>|<|\s{4}|\*\*.*\*\*$)/.test(line) ? line : codifyProse(line);
    })
    .join('\n');
}
