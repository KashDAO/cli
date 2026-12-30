/**
 * `kash auth status` — report the locally-stored credentials.
 *
 * Does NOT call the API. There is no `whoami` endpoint on the public
 * API today (the only auth-flavoured route is webhook-secret rotation,
 * which is a write). Reporting purely-local state keeps the command
 * cheap and side-effect-free; the moment the user issues a real call
 * (e.g. `kash markets list`) the SDK raises `KashAuthenticationError`
 * if the key is invalid.
 */

import { Command } from 'commander';

import { firstKeyAdvice } from '../../errors.js';
import { noteRunIdentity } from '../../utils/client.js';
import { agentAccountView, readConfig, type AgentAccountView } from '../../utils/config-store.js';
import { agentAccountLines, redact } from '../../utils/formatting.js';
import { readGlobals } from '../../utils/global-options.js';
import { nextCommand } from '../../utils/next-command.js';
import { log, print, printJson, style } from '../../utils/output.js';

export const statusCommand = new Command('status')
  .description('Show locally-configured credentials. Does not call the API.')
  .addHelpText(
    'after',
    `
Examples:
  $ kash auth status
  $ kash auth status --profile prod
  $ kash auth status --json --quiet | jq -r '.apiKey'
`
  )
  .action(async (_opts, cmd: Command) => {
    const globals = readGlobals(cmd);
    const config = await readConfig({
      ...(globals.profile === undefined ? {} : { profile: globals.profile }),
      ...(globals.configPath === undefined ? {} : { configPath: globals.configPath }),
      keyFrom: globals.keyFrom,
    });
    noteRunIdentity(globals, config);
    // The secret never leaves this view: an id, whether one is stored, and its file.
    const agentAccount = agentAccountView(config);

    if (globals.json) {
      printJson({
        // Pure local-state field. `true` means "an API key is in
        // scope for this profile" (file or env), NOT "this key is
        // accepted by the server" — `kash auth status` is offline by
        // design. Use `kash health --json --quiet | jq .ok` for a
        // server-side check.
        configured: Boolean(config.apiKey),
        // Backward-compat alias. Same value as `configured`. Kept
        // for downstream scripts that pin to the old field name —
        // will be removed in a major bump after the rename has
        // burned in.
        authenticated: Boolean(config.apiKey),
        apiKey: config.apiKey ? redact(config.apiKey) : null,
        profile: config.profile,
        baseUrl: config.baseUrl,
        apiVersion: config.apiVersion,
        agentAccount,
        sources: config.sources,
      });
      return;
    }

    if (!config.apiKey) {
      log.warn(`No API key configured for profile "${config.profile}".`);
      log.detail('Hint', firstKeyAdvice());
      if (agentAccount.secretStored) printAgentAccount(agentAccount);
      return;
    }

    print(`${style.success('✓')} API key configured (profile: ${config.profile})`);
    print(
      `  ${style.dim('Note      ')} not verified against the server — run \`${nextCommand('health')}\` to probe`
    );
    print(`  ${style.dim('API key   ')} ${redact(config.apiKey)} (${config.sources.apiKey})`);
    print(`  ${style.dim('Profile   ')} ${config.profile} (${config.sources.profile})`);
    print(`  ${style.dim('Base URL  ')} ${config.baseUrl} (${config.sources.baseUrl})`);
    print(`  ${style.dim('API ver.  ')} ${config.apiVersion} (${config.sources.apiVersion})`);
    printAgentAccount(agentAccount);
  });

function printAgentAccount(view: AgentAccountView): void {
  for (const [label, value] of agentAccountLines(view)) {
    print(`  ${style.dim(label.padEnd(14))} ${value}`);
  }
}
