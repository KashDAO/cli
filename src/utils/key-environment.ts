/**
 * Keep an API key inside its environment: a live key never goes to the
 * staging API, and a test key never goes to production. The API would refuse
 * it, but by then the other environment has received it.
 *
 * Only the two Kash hosts are judged. Any other host (a mirror, a proxy, a
 * local mock) is the caller's choice.
 */

import { inferBaseUrlFromApiKey, PRODUCTION_BASE_URL, STAGING_BASE_URL } from '@kashdao/sdk';

import { CliConfigurationError } from '../errors.js';

const hostOf = (url: string): string =>
  URL.canParse(url) ? new URL(url).hostname.replace(/\.$/u, '') : '';

const KASH_HOSTS: ReadonlyMap<string, string> = new Map([
  [hostOf(PRODUCTION_BASE_URL), 'production'],
  [hostOf(STAGING_BASE_URL), 'staging'],
]);

/** Whether `apiKey` belongs to one Kash environment and `baseUrl` is the other. */
export function isKeyForOtherEnvironment(apiKey: string, baseUrl: string): boolean {
  const own = inferBaseUrlFromApiKey(apiKey);
  const host = hostOf(baseUrl);
  return own !== undefined && KASH_HOSTS.has(host) && host !== hostOf(own);
}

/** Refuse to send `apiKey` to `baseUrl` when it belongs to the other Kash environment. */
export function assertKeyMatchesHost(apiKey: string, baseUrl: string): void {
  if (!isKeyForOtherEnvironment(apiKey, baseUrl)) return;
  const host = KASH_HOSTS.get(hostOf(baseUrl)) ?? '';
  const [kind, other] = host === 'staging' ? ['live', 'test'] : ['test', 'live'];
  throw new CliConfigurationError(
    `The API key is a ${kind} key, and ${baseUrl} is the ${host} API. The key was not sent.`,
    `Use a ${other} key for ${host}, in a --profile of its own. Or take the address out of --base-url, KASH_BASE_URL or the profile's baseUrl, whichever sets it: a ${kind} key then goes to its own API.`
  );
}
