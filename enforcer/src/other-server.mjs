// A server other than the hosted service (a local Graph Watch Lite, a self-hosted graph API) serves the graph API and may
// serve nothing else: no accounts, no workspaces, no file storage, no browser sign-in. What the commands that use those
// say there, so that a person is not sent to /enforcer:login for something no sign-in would give them.
import { BASE_URL_VAR, DEFAULT_BASE_URL, originOf } from './config.mjs';
import { homeUrl, readCredentials } from './credentials.mjs';

export const sameServer = (a, b) => originOf(a) !== null && originOf(a) === originOf(b);
export const isHosted = (base) => sameServer(base, DEFAULT_BASE_URL);

/** A server other than the hosted one does not serve this route: it answered 404 (route_not_supported, or no code at all) or 405. */
export const notServed = (status, base) => !isHosted(base) && (status === 404 || status === 405);

/**
 * What to tell a person who has no credential for `base`. On the hosted service: `hostedLine` (sign in). Elsewhere a
 * browser sign-in is not how one gets in, and a saved sign-in for another server is never sent there: name the key.
 */
export function noCredentialFor(base, hostedLine) {
  if (isHosted(base)) return hostedLine;
  const server = originOf(base) || base;
  const saved = readCredentials()?.enforcer ? homeUrl() : null;
  const elsewhere = saved && !sameServer(saved, base) ? ` (the saved sign-in is for ${saved} and is only sent there)` : '';
  return `no key for ${server}${elsewhere}: set ENFORCER_API_KEY to a key of that server`;
}

/** The line for a server that has no workspaces, and where the saved sign-in's are when that is another server. */
export function noWorkspacesLine(base, { home = null, verb = 'list' } = {}) {
  const what = verb === 'switch' ? 'there is no workspace to switch to' : 'there is nothing to list or switch';
  const other =
    home && !sameServer(home, base) ? ` Your saved sign-in is for ${home}: run this again with ${BASE_URL_VAR} unset to see or switch its workspaces.` : '';
  return `${base} has no workspaces: it serves one person's graphs, so ${what}.${other}`;
}

/** A line from above, starting a sentence. */
export const capitalized = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
