// Example values for the configuration variables a runbook leaves for the reader to set. Never the
// maintainer's real value: those belong to whoever owns the environment file.
const EXAMPLES = [
  [/^acme\.email$/, () => 'you@example.com'],
  [/^aws\.region$/, () => 'us-east-1'],
  [/^gitops\.repoURL$/, () => 'https://github.com/your-org/your-gitops-repo'],
  [/^dns\.parentZone\.domain$/, () => 'example.com'],
  [/^dns\.parentZone\.hostedZoneId$/, () => 'Z1EXAMPLEZONE'],
  [/^dns\.childZone$/, () => 'demo'],
  [/^dns\.txtOwnerId$/, () => 'kgw-demo'],
  [/^domains\./, value => `${value.split('.')[0]}.example.com`],
  [/^images\./, value => `registry.example.com/${value.split('/').pop()}`],
  [/^infra\.clusters\.[^.]+\.cluster$/, () => 'my-cluster'],
  [/^infra\.clusters\.[^.]+\.context$/, () => 'my-context'],
  [/^infra\.clusters\.[^.]+\.iam\.(\w+)$/, () => 'arn:aws:iam::111122223333:role/my-role'],
];

/**
 * Turns the genericized-environment mapping into the variables the reader exports, each with an
 * example value that keeps the shape of the original without revealing it.
 * @param {Array<{placeholder: string, value: string, path: string}>} mapping
 * @returns {Array<{name: string, path: string, example: string}>}
 */
export function readerVarsFrom(mapping) {
  return mapping.map(({ placeholder, value, path }) => {
    const match = EXAMPLES.find(([pattern]) => pattern.test(path));
    return {
      name: placeholder.slice(2, -1),
      path,
      example: match ? match[1](String(value)) : `<${path}>`,
    };
  });
}
