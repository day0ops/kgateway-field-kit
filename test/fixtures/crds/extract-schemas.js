// Regenerates the vendored CRD schema fixtures that test/lib/crd-schema.test.js validates this
// repo's rendered resources against. Run after bumping the pinned enterprise-kgateway version:
//
//   helm pull oci://us-docker.pkg.dev/solo-public/enterprise-kgateway/charts/enterprise-kgateway-crds \
//     --version <version> --untar --untardir /tmp/ekg-crds
//   bun test/fixtures/crds/extract-schemas.js /tmp/ekg-crds/enterprise-kgateway-crds <version>
//
// Descriptions are stripped (they are most of each CRD's size and carry no validation rules).
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import yaml from 'js-yaml';

const KINDS = [
  'EnterpriseKgatewayParameters',
  'EnterpriseKgatewayTrafficPolicy',
  'ListenerPolicy',
  'BackendConfigPolicy',
  'WAFPolicy',
];

function stripDescriptions(node) {
  if (Array.isArray(node)) return node.map(stripDescriptions);
  if (!node || typeof node !== 'object') return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key, value]) => !(key === 'description' && typeof value === 'string'))
      .map(([key, value]) => [key, stripDescriptions(value)]),
  );
}

const [chartDir, version] = process.argv.slice(2);
if (!chartDir || !version) {
  console.error('usage: bun test/fixtures/crds/extract-schemas.js <crds-chart-dir> <version>');
  process.exit(1);
}

const outDir = join(dirname(fileURLToPath(import.meta.url)), `enterprise-kgateway-${version}`);
mkdirSync(outDir, { recursive: true });

const templatesDir = join(chartDir, 'templates');
for (const file of readdirSync(templatesDir).filter(f => f.endsWith('.yaml'))) {
  // Helm conditionals wrap some CRDs; they're never inside a schema, so dropping them is safe.
  const content = readFileSync(join(templatesDir, file), 'utf8').replace(/^\{\{.*\}\}$/gm, '');
  for (const doc of yaml.loadAll(content)) {
    if (doc?.kind !== 'CustomResourceDefinition' || !KINDS.includes(doc.spec.names.kind)) continue;
    const fixture = {
      group: doc.spec.group,
      kind: doc.spec.names.kind,
      versions: Object.fromEntries(
        doc.spec.versions.map(v => [v.name, stripDescriptions(v.schema.openAPIV3Schema)]),
      ),
    };
    writeFileSync(join(outDir, `${fixture.kind}.json`), `${JSON.stringify(fixture)}\n`);
    console.log(`wrote ${fixture.kind}.json`);
  }
}
