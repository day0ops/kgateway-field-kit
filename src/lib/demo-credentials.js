/**
 * Shared password for the portal-api demo's Keycloak users (skygate-admin, skygate-joe,
 * skygate-mike) - one password for all three, since they only exist to show off different
 * team/role views, not to model real per-user credential isolation. AuthJwtRealmFeature
 * (which creates these users) and PortalDemoDataFeature (which logs in as them) each call
 * this independently - no password is ever passed through YAML config.
 */
export const DEMO_PASSWORD_ENV_VAR = 'SKYGATE_DEMO_PASSWORD';

/** @returns {string} the env var's value @throws {Error} naming the missing env var */
export function requireDemoPassword() {
  const value = process.env[DEMO_PASSWORD_ENV_VAR];
  if (!value) {
    throw new Error(`Missing required environment variable '${DEMO_PASSWORD_ENV_VAR}'`);
  }
  return value;
}
