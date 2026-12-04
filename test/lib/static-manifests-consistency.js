/** @returns {?string} a real resource's `kind/name` lookup key, or null for an `external: true` marker (no `metadata`). */
function ownedKey(entry) {
  if (!entry?.metadata?.name) return null;
  return `${entry.kind}/${entry.metadata.name}`;
}

/** @returns {boolean} whether every `matchLabels` key/value is present on `candidateLabels` */
function labelsSatisfy(candidateLabels = {}, matchLabels = {}) {
  return Object.entries(matchLabels).every(([key, value]) => candidateLabels[key] === value);
}

/** Checks one resource's `spec.targetRefs` against `resources`, appending any unresolved reference to `violations`. */
function checkTargetRefs(resource, resources, owned, violations) {
  for (const ref of resource.spec?.targetRefs || []) {
    const key = `${ref.kind}/${ref.name}`;
    if (owned.has(key)) continue;

    const external = resources.find(
      entry => entry.external === true && entry.kind === ref.kind && entry.name === ref.name,
    );
    if (!external) {
      violations.push(
        `${resource.kind}/${resource.metadata.name} targetRefs -> ${key}: not created or labeled by this config, and not flagged external`,
      );
    } else if (!external.reason) {
      violations.push(
        `${resource.kind}/${resource.metadata.name} targetRefs -> ${key}: flagged external but missing a documented reason`,
      );
    }
  }
}

/** Checks one resource's `spec.targetSelectors` against `resources`, appending any unresolved selector to `violations`. */
function checkTargetSelectors(resource, resources, violations) {
  for (const sel of resource.spec?.targetSelectors || []) {
    const descriptor = `${sel.kind} matchLabels=${JSON.stringify(sel.matchLabels || {})}`;
    const matchesOwned = resources.some(
      entry =>
        entry.kind === sel.kind &&
        entry.metadata &&
        labelsSatisfy(entry.metadata.labels, sel.matchLabels),
    );
    if (matchesOwned) continue;

    const external = resources.find(
      entry =>
        entry.external === true &&
        entry.kind === sel.kind &&
        labelsSatisfy(entry.matchLabels, sel.matchLabels),
    );
    if (!external) {
      violations.push(
        `${resource.kind}/${resource.metadata.name} targetSelectors -> ${descriptor}: not created or labeled by this config, and not flagged external`,
      );
    } else if (!external.reason) {
      violations.push(
        `${resource.kind}/${resource.metadata.name} targetSelectors -> ${descriptor}: flagged external but missing a documented reason`,
      );
    }
  }
}

/**
 * Asserts every `targetRefs`/`targetSelectors` reference among `resources` names (or label-
 * selects) a resource this same array also creates - or an `{ external: true, kind, name|
 * matchLabels, reason }` entry documenting why it's intentionally outside this config (e.g.
 * created by an earlier screen, or labeled by this screen's own `labelPatches`). Used by
 * static-manifests feature tests and by the walkthrough-level test (Task 11) to sanity-check
 * each screen's config.resources.
 * @param {Array<object>} resources - raw k8s resource objects, plus optional `external: true` exemption markers
 * @throws {Error} listing every unresolved reference, if any
 */
export function assertResourcesSelfConsistent(resources) {
  const owned = new Set(resources.map(ownedKey).filter(Boolean));
  const violations = [];

  for (const resource of resources) {
    if (resource.external === true) continue;
    checkTargetRefs(resource, resources, owned, violations);
    checkTargetSelectors(resource, resources, violations);
  }

  if (violations.length > 0) {
    throw new Error(
      `static-manifests resources are not self-consistent:\n${violations.join('\n')}`,
    );
  }
}
