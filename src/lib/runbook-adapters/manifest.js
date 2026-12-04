const SHELL_REF = /\$\{([A-Z][A-Z0-9_]*)\}/g;
const YAML_FENCE = /```yaml\n([\s\S]*?)\n```/g;
// `key:` or `- key:` prefix of a YAML line, then the scalar after it (the whole line when keyless).
const YAML_LINE = /^(\s*(?:-\s+)*)((?:"[^"]*"|'[^']*'|[^\s:#'"][^:]*?):(?:\s+|$))?(.*)$/;
const BLOCK_SCALAR = /^[|>][-+0-9]*\s*(?:#.*)?$/;

/**
 * Rewrites a one-line YAML scalar that references reader variables as a double-quoted string, so
 * whatever the reader's shell substitutes (`:`, `#`, spaces, single quotes) stays inside one
 * scalar. A value holding a double quote or backslash is the one thing that still breaks it.
 */
function quoteScalar(value) {
  if (value.startsWith('"') && value.endsWith('"') && value.length > 1) return value;
  const text =
    value.startsWith("'") && value.endsWith("'") && value.length > 1
      ? value.slice(1, -1).replace(/''/g, "'")
      : value;
  return `"${text.replace(/[\\"]/g, '\\$&')}"`;
}

/**
 * Double-quotes every one-line YAML scalar that contains a known `${VAR}` reference. Block
 * scalars, flow collections and scalars with a trailing comment are left as written.
 * @param {string} doc
 * @param {Set<string>} known - reader variable names
 * @returns {string}
 */
export function quoteYamlReferences(doc, known) {
  const hasKnownRef = text => [...text.matchAll(SHELL_REF)].some(m => known.has(m[1]));
  let blockIndent = null;
  return doc
    .split('\n')
    .map(line => {
      if (blockIndent !== null) {
        if (line.trim() === '' || line.length - line.trimStart().length > blockIndent) return line;
        blockIndent = null;
      }
      const [, prefix, key = '', rest] = line.match(YAML_LINE);
      if (key && BLOCK_SCALAR.test(rest)) blockIndent = prefix.length;
      if (!rest || !hasKnownRef(rest)) return line;
      if (/^[{[|>&*!]/.test(rest) || /\s#/.test(rest.replace(/^(["']).*\1$/, ''))) return line;
      return `${prefix}${key}${quoteScalar(rest)}`;
    })
    .join('\n');
}

/**
 * Escapes manifest text for an unquoted heredoc: the shell expands only the known `${VAR}`
 * references, and every other `$`, backtick and backslash stays literal.
 * @param {string} text
 * @param {Set<string>} known - reader variable names
 * @returns {string}
 */
export function heredocBody(text, known) {
  const refs = [];
  return text
    .replace(SHELL_REF, ref =>
      known.has(ref.slice(2, -1)) ? `\uE000${refs.push(ref) - 1}\uE000` : ref,
    )
    .replace(/[\\$`]/g, '\\$&')
    .replace(/\uE000(\d+)\uE000/g, (_, i) => refs[Number(i)]);
}

/**
 * Renders YAML manifests as a `kubectl apply` heredoc a reader can paste. A document with no
 * `${VAR}` reference stays in a quoted heredoc so its content applies verbatim.
 * @param {string} doc - the YAML document(s)
 * @param {Set<string>} known - reader variable names
 * @returns {string} the fenced bash block
 */
export function manifestBlock(doc, known) {
  const body = doc.trim();
  const referenced = [...body.matchAll(SHELL_REF)].some(m => known.has(m[1]));
  if (!referenced) return ['```bash', "kubectl apply -f - <<'EOF'", body, 'EOF', '```'].join('\n');
  const expanded = heredocBody(quoteYamlReferences(body, known), known);
  return ['```bash', 'kubectl apply -f - <<EOF', expanded, 'EOF', '```'].join('\n');
}

/**
 * Rewrites every ```yaml fence in a rendered runbook into a runnable manifest heredoc.
 * @param {string} markdown
 * @param {Set<string>} known - reader variable names the document defines
 * @returns {string}
 */
export function runnableManifests(markdown, known) {
  // Only Kubernetes manifests apply; anything else (e.g. a Helm values file) is the author's to place.
  return markdown.replace(YAML_FENCE, (fence, doc) =>
    /^kind:/m.test(doc) ? manifestBlock(doc, known) : fence,
  );
}

const BASH_FENCE = /```bash\n([\s\S]*?)\n```/g;
const HEREDOC_START = /<<-?\s*(['"]?)(\w+)\1\s*$/;
// Anything that makes a word more than a plain argument: quoting, substitution, operators.
const COMPLEX_WORD = /['"`\\()|;&<>]|\$\(/;

/** Double-quotes the `${VAR}` references in one shell word, keeping a leading `name=` outside the quotes. */
function quoteWord(word) {
  if (!word.includes('${') || COMPLEX_WORD.test(word)) return word;
  const [, assignment = '', value] = word.match(/^([^$=]+=)?(.*)$/);
  return `${assignment}"${value}"`;
}

function quoteLine(line) {
  return line.replace(/\S+/g, quoteWord);
}

/**
 * Double-quotes every unquoted `${VAR}` argument in the runbook's bash blocks, so a value with
 * spaces or glob characters (a password, a license key) reaches the command as one argument.
 * Heredoc bodies and words that already carry quoting or shell operators are left as written.
 * @param {string} markdown
 * @returns {string}
 */
export function quoteShellReferences(markdown) {
  return markdown.replace(BASH_FENCE, (_, block) => {
    let terminator = null;
    const lines = block.split('\n').map(line => {
      if (terminator !== null) {
        if (line === terminator) terminator = null;
        return line;
      }
      terminator = line.match(HEREDOC_START)?.[2] ?? null;
      return quoteLine(line);
    });
    return ['```bash', ...lines, '```'].join('\n');
  });
}
