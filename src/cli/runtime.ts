import { defaultAccountsConfigPath } from "../lib/accounts.ts";
import { defaultCooldownPath } from "../lib/cooldown.ts";
import { defaultQuotaSamplesPath, defaultRouteHistoryPath, defaultRouterConfigPath } from "../lib/credit-policy.ts";
import { governorDir } from "../lib/governor.ts";
import { appendLedger } from "../lib/ledger.ts";
import { defaultPluginDirs } from "../lib/plugins.ts";
import { createRuntime } from "../tools/runtime.ts";

export function createCliRuntime(overrides: { accountsConfigPath?: string } = {}) {
  const cooldownPath = defaultCooldownPath();
  return createRuntime({
    accountsConfigPath: overrides.accountsConfigPath ?? defaultAccountsConfigPath(),
    pluginDirs: defaultPluginDirs(),
    governorDir: governorDir(),
    cooldownPath,
    quotaSamplesPath: defaultQuotaSamplesPath(),
    routeHistoryPath: defaultRouteHistoryPath(),
    routerConfigPath: defaultRouterConfigPath(),
    jobStoreOptions: {
      ledger: (entry) => appendLedger(entry),
      cooldownPath,
    },
  });
}
