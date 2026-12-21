import { z } from "zod";
import {
  accountNameSchema,
  defaultAccountsConfigPath,
  loadAccounts,
  resolveAccount,
  sanitizeAccountMetadata,
  updateAccounts,
} from "../lib/accounts.ts";
import { clearLimitsCache } from "../lib/limits.ts";
import type { Runtime } from "./runtime.ts";
import { err, ok, type ToolModule } from "./shared.ts";

export const inputShape = {
  action: z.enum(["list", "use"]),
  adapter: accountNameSchema.optional(),
  account: accountNameSchema.optional(),
};

export class UnknownAccount extends Error {}

export function useAccount(path = defaultAccountsConfigPath(), adapter: string, account: string) {
  updateAccounts(path, (config) => {
    try {
      resolveAccount(config, adapter, account);
    } catch {
      throw new UnknownAccount("Unknown account");
    }
    config.active[adapter] = account;
  });
  clearLimitsCache();
}

export function accountMetadata(path?: string, adapter?: string) {
  const data = sanitizeAccountMetadata(loadAccounts(path));
  if (adapter !== undefined) {
    for (const key of Object.keys(data.accounts)) {
      if (key !== adapter) {
        delete data.accounts[key];
        delete data.active[key];
      }
    }
  }
  return data;
}

export function createAccountsTool(rt: Pick<Runtime, "accountsConfigPath">): ToolModule<typeof inputShape> {
  return {
    name: "accounts",
    title: "List or switch accounts",
    description: "List account metadata, optionally by adapter. Use requires adapter and account.",
    inputShape,
    async handler({ action, adapter, account }) {
      try {
        if (action === "use") {
          if (!adapter || !account) return err("use requires adapter and account");
          useAccount(rt.accountsConfigPath, adapter, account);
        }
        const data = accountMetadata(rt.accountsConfigPath, adapter);
        return ok(JSON.stringify(data), data);
      } catch (error) {
        return err(error instanceof UnknownAccount ? "Unknown account" : "Cannot access account configuration");
      }
    },
  };
}
