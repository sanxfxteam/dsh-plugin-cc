/**
 * The plugin's data folder. Claude Code gives each plugin's hooks its own
 * CLAUDE_PLUGIN_DATA, but a SessionStart export into CLAUDE_ENV_FILE is
 * shared by every plugin's hook and the last one wins (the codex plugin
 * exports the same name). So the session hook exports DSH_CC_PLUGIN_DATA,
 * and the bridge reads it before CLAUDE_PLUGIN_DATA.
 */

import process from "node:process";

export const DSH_PLUGIN_DATA_ENV = "DSH_CC_PLUGIN_DATA";
export const CLAUDE_PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";

/** The data folder from DSH_CC_PLUGIN_DATA, else CLAUDE_PLUGIN_DATA; null when neither is set. */
export function resolvePluginDataDir(env = process.env) {
  for (const name of [DSH_PLUGIN_DATA_ENV, CLAUDE_PLUGIN_DATA_ENV]) {
    const value = env?.[name];
    if (value != null && String(value).trim()) {
      return String(value).trim();
    }
  }
  return null;
}
