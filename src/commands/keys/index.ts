/**
 * `kash keys`: the agent account's API keys.
 *
 * `list` reads the account's keys with the profile's API key. `create` and
 * `revoke <keyId>` act with the account secret the profile holds since
 * `kash signup`; `revoke --self` revokes the profile's own key with that key.
 * A person's account makes its keys in the webapp.
 */

import { Command } from 'commander';

import { createKeyCommand } from './create.js';
import { listKeysCommand } from './list.js';
import { revokeKeyCommand } from './revoke.js';

export const keysCommand = new Command('keys')
  .description("List, create and revoke the agent account's API keys.")
  .addCommand(listKeysCommand)
  .addCommand(createKeyCommand)
  .addCommand(revokeKeyCommand);
