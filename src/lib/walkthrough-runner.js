import { render } from 'ink';
import React from 'react';
import { WalkthroughManager } from './walkthroughs.js';
import { WalkthroughEngine } from './walkthrough-engine.js';
import { FeatureManager } from './feature.js';
import { WalkthroughApp } from '../tui/WalkthroughApp.js';
import { KgatewayManager } from './kgateway.js';
import { ProfileManager } from './profiles.js';

async function loadEngine(name) {
  const walkthroughs = await WalkthroughManager.list();
  const match = walkthroughs.find(w => w.name === name);
  if (!match) {
    throw new Error(`Walkthrough '${name}' not found. Run: kgwfk walkthrough list`);
  }
  const walkthrough = await WalkthroughManager.load(match.file);
  return new WalkthroughEngine(walkthrough);
}

/**
 * Resolves the kgateway version from the profile recorded by the last successful `base install`,
 * for display in the walkthrough header - returns null (header omits itself) on any failure,
 * e.g. an unreachable cluster or no recorded install state.
 * @returns {Promise<?string>}
 */
async function resolveInstalledKgatewayVersion() {
  try {
    const profileName = await KgatewayManager.getInstalledProfile();
    if (!profileName) return null;

    const profiles = await ProfileManager.list();
    const match = profiles.find(profile => profile.name === profileName);
    if (!match) return null;

    const profile = await ProfileManager.load(match.file);
    return profile.kgateway?.version || null;
  } catch {
    return null;
  }
}

/** Pre-provisions the walkthrough's dependencies, then renders it full-screen. */
export async function runWalkthrough(name) {
  const engine = await loadEngine(name);

  // The walkthrough's own 'skygate' preProvision entry (the first one) provisions its own
  // dedicated Gateway and sets FeatureManager's gateway ref to it - nothing else needs to set
  // a ref here, so every screen's setup attaches to that dedicated Gateway, not a shared one.
  for (const featureRef of engine.walkthrough.preProvision) {
    await FeatureManager.deploy(featureRef.name, featureRef.config || {}, {});
  }
  const kgatewayVersion = await resolveInstalledKgatewayVersion();
  const { waitUntilExit } = render(
    React.createElement(WalkthroughApp, { engine, kgatewayVersion }),
    { alternateScreen: true },
  );
  try {
    await waitUntilExit();
  } catch (error) {
    // Ink's alternate-screen teardown restores the primary buffer before this runs, which
    // discards whatever was drawn in the alt-screen - printing the full stack here (not just
    // error.message) is the only way a crash during rendering stays visible instead of
    // silently reverting to a blank prompt.
    console.error(error.stack || error.message);
    throw error;
  }
}

/**
 * Cleans up every feature a walkthrough's screens and pre-provisioning applied, in reverse
 * order. `force: false` (the default) leaves resources that are costly/slow to re-provision
 * in place - e.g. a dedicated Gateway's real ACME-issued Certificate, which a feature's own
 * cleanupTargets() skips unless `force` is set; `force: true` removes everything.
 */
export async function cleanWalkthrough(name, { force = false } = {}) {
  const engine = await loadEngine(name);
  const allFeatureRefs = [
    ...engine.walkthrough.preProvision,
    ...engine.walkthrough.screens.flatMap(screen => screen.setup || []),
  ];
  for (const featureRef of [...allFeatureRefs].reverse()) {
    await FeatureManager.cleanup(featureRef.name, { ...(featureRef.config || {}), force });
  }
}
