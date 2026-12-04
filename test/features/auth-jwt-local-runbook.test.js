import { test, expect, describe } from 'bun:test';
import crypto from 'crypto';
import { execaSync } from 'execa';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import yaml from 'js-yaml';
import { generate, cleanup } from '../../features/auth-jwt-local/runbook.js';
import { AuthJwtLocalFeature } from '../../features/auth-jwt-local/index.js';

/** The policy YAML inside the rendered `kubectl apply -f - <<EOF` heredoc. */
function heredocPolicy(md) {
  return yaml.load(md.match(/<<EOF\n([\s\S]*?)\nEOF/)[1]);
}

// A stand-in kubectl that keeps Secrets as files, so the rendered commands run for real.
const FAKE_KUBECTL = `#!/usr/bin/env bash
store="$FAKE_KUBECTL_DIR"
case "$1" in
  get)
    [ -f "$store/$3" ] || exit 1
    if [[ "$*" == *jsonpath* ]]; then base64 < "$store/$3" | tr -d '\\n'; fi ;;
  create)
    for arg in "$@"; do
      case "$arg" in --from-file=privateKey=*) cp "\${arg#--from-file=privateKey=}" "$store/$4" ;; esac
    done ;;
  apply) cat > "$store/applied.yaml" ;;
esac
`;

function hasCommand(name) {
  return execaSync('sh', ['-c', `command -v ${name}`], { reject: false }).exitCode === 0;
}

describe('features/auth-jwt-local/runbook.js', () => {
  test('generate renders the same EnterpriseKgatewayTrafficPolicy shape deploy() applies', () => {
    const md = generate({ namespace: 'tour', targetRouteName: 'routing-basic' });
    const policy = heredocPolicy(md);

    expect(policy).toEqual(
      AuthJwtLocalFeature.buildTrafficPolicy({
        name: 'auth-jwt-local',
        namespace: 'tour',
        targetRouteName: 'routing-basic',
        jwksKey: '${JWKS}',
      }),
    );
  });

  test.skipIf(!['openssl', 'xxd', 'bash'].every(hasCommand))(
    'the rendered commands, run in order, create the key, apply a JWK Set matching it, and mint a token that verifies against it',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'auth-jwt-local-doc-'));
      try {
        writeFileSync(join(dir, 'kubectl'), FAKE_KUBECTL);
        chmodSync(join(dir, 'kubectl'), 0o755);
        const md = generate({ namespace: 'tour', targetRouteName: 'routing-basic' });
        const script = [...md.matchAll(/```bash\n([\s\S]*?)\n```/g)].map(m => m[1]).join('\n');

        const { stdout } = execaSync(
          'bash',
          ['-euo', 'pipefail', '-c', `${script}\necho "$TOKEN"`],
          {
            env: { PATH: `${dir}:${process.env.PATH}`, FAKE_KUBECTL_DIR: dir },
          },
        );

        const jwks = JSON.parse(
          yaml.load(readFileSync(join(dir, 'applied.yaml'), 'utf8')).spec.entJWT.beforeExtAuth
            .providers.tour.jwks.local.key,
        );
        const storedKey = crypto.createPrivateKey(
          readFileSync(join(dir, 'auth-jwt-local-signing-key'), 'utf8'),
        );
        expect(jwks.keys[0].n).toBe(crypto.createPublicKey(storedKey).export({ format: 'jwk' }).n);

        const [header, payload, signature] = stdout.trim().split('.');
        const publicKey = crypto.createPublicKey({ key: jwks.keys[0], format: 'jwk' });
        expect(
          crypto.verify(
            'sha256',
            Buffer.from(`${header}.${payload}`),
            publicKey,
            Buffer.from(signature, 'base64url'),
          ),
        ).toBe(true);
        expect(JSON.parse(Buffer.from(payload, 'base64url').toString()).iss).toBe(
          AuthJwtLocalFeature.ISSUER,
        );
        expect(JSON.parse(Buffer.from(header, 'base64url').toString()).kid).toBe(jwks.keys[0].kid);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test('generate documents a self-contained command to mint a test JWT from the cluster-side key', () => {
    const md = generate({ namespace: 'tour', targetRouteName: 'routing-basic' });

    expect(md).toContain('kubectl get secret auth-jwt-local-signing-key -n tour');
    expect(md).toContain('openssl dgst -sha256 -sign');
  });

  test('generate never contains literal private key material, only the minting command', () => {
    const md = generate({ namespace: 'tour', targetRouteName: 'routing-basic' });

    expect(md).not.toContain('BEGIN PRIVATE KEY');
    expect(md).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(md).not.toMatch(/"d":"/); // JWK's private exponent field - never present even as a placeholder
  });

  test("generate never references a script that lives only in this repo's own checkout", () => {
    const md = generate({ namespace: 'tour', targetRouteName: 'routing-basic' });

    expect(md).not.toMatch(/\.\/(features|src|scripts)\//);
    expect(md).not.toContain('node features/');
  });

  test('cleanup deletes the TrafficPolicy and the signing-key Secret', () => {
    const md = cleanup({ namespace: 'tour', targetRouteName: 'routing-basic' });

    expect(md).toContain('kubectl delete EnterpriseKgatewayTrafficPolicy auth-jwt-local -n tour');
    expect(md).toContain('kubectl delete secret auth-jwt-local-signing-key -n tour');
  });

  test('generate defaults to the kgateway-system namespace when config omits one, never rendering the literal word "undefined"', () => {
    const md = generate({ targetRouteName: 'routing-basic' });

    expect(md).toContain('kubectl get secret auth-jwt-local-signing-key -n kgateway-system');
    expect(md).not.toContain('undefined');
  });

  test('cleanup defaults to the kgateway-system namespace when config omits one, never rendering the literal word "undefined"', () => {
    const md = cleanup({ targetRouteName: 'routing-basic' });

    expect(md).toContain(
      'kubectl delete EnterpriseKgatewayTrafficPolicy auth-jwt-local -n kgateway-system',
    );
    expect(md).not.toContain('undefined');
  });

  test('generate emits no markdown heading and no internal implementation names in its prose', () => {
    const md = generate({ namespace: 'tour', targetRouteName: 'routing-basic' });
    const outsideFences = md.replace(/```[\s\S]*?```/g, '');
    expect(outsideFences).not.toMatch(/^#/m);
    expect(outsideFences).not.toContain('deploy()');
    expect(outsideFences).not.toContain('auth-jwt-local');
  });
});
