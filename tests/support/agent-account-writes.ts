/**
 * Test seeding of a profile's agent account through the store's one write
 * path: a compare-and-swap that expects the account as it is now on disk.
 */

import { type AgentAccountField } from '../../src/utils/agent-account-store.js';
import {
  readProfileState,
  updateAgentAccount,
  type AgentAccountWrite,
  type AgentAccountWriteResult,
} from '../../src/utils/config-store.js';

/** Write `write` to `profile`'s account, expecting what the file holds now. */
export async function seedAgentAccount(
  configPath: string,
  write: Omit<AgentAccountWrite, 'expect'>,
  profile = 'default'
): Promise<AgentAccountWriteResult> {
  const { account } = await readProfileState({ configPath, profile });
  return await updateAgentAccount({ expect: account, ...write }, { configPath, profile });
}

/** Remove `fields` from `profile`'s account, expecting what the file holds now. */
export async function unsetAgentAccountFields(
  configPath: string,
  fields: readonly AgentAccountField[],
  profile = 'default'
): Promise<AgentAccountWriteResult> {
  return await seedAgentAccount(configPath, { unset: fields }, profile);
}
