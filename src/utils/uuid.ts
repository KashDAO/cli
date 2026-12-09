/**
 * The one UUID shape check the CLI applies to ids before a request.
 *
 * A canonical 8-4-4-4-12 hex UUID, any version, either case: the rule the
 * API and the SDK apply to resource ids and to `Kash-Account`. Checking it
 * here turns a typo, a partial paste or a quoted value into
 * `INVALID_INPUT` before a round trip, instead of the API's deliberately
 * uninformative `404`.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when `value` is a canonical UUID. */
export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}
