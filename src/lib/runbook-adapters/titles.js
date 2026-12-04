// Words a lab title spells differently from plain capitalization.
const ACRONYMS = {
  api: 'API',
  dns: 'DNS',
  grpc: 'gRPC',
  http: 'HTTP',
  https: 'HTTPS',
  jwt: 'JWT',
  mcp: 'MCP',
  mtls: 'mTLS',
  oidc: 'OIDC',
  rbac: 'RBAC',
  sni: 'SNI',
  tls: 'TLS',
  waf: 'WAF',
};

/**
 * Title-cases a hyphenated use-case or walkthrough name for a lab heading, keeping acronyms in
 * their usual spelling, e.g. `auth-jwt` -> "Auth JWT", `routing-grpc` -> "Routing gRPC".
 * @param {string} name
 * @returns {string}
 */
export function titleCase(name) {
  return name
    .split('-')
    .map(word => ACRONYMS[word.toLowerCase()] ?? word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
