import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDataGeneration } from './data-generation.js'

export function resolvePluginRoot({ cliRoot = null, importMetaUrl = import.meta.url } = {}) {
  if (typeof cliRoot === 'string' && cliRoot.trim().length > 0 && !cliRoot.includes('${PLUGIN_ROOT}')) {
    return resolve(cliRoot.trim())
  }
  const envRoot = process.env.PLUGIN_ROOT
  if (typeof envRoot === 'string' && envRoot.trim().length > 0 && !envRoot.includes('${PLUGIN_ROOT}')) {
    return resolve(envRoot.trim())
  }
  return resolve(dirname(fileURLToPath(importMetaUrl)), '..')
}

export function resolveDataDir({ cliDataDir = null, env = process.env } = {}) {
  const candidates = [cliDataDir, env?.PLUGIN_DATA, env?.SPECODEV_ANTIGRAVITY_DATA_DIR, env?.AUTODEV_ANTIGRAVITY_DATA_DIR]
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim()
      if (trimmed.length > 0 && !trimmed.includes('${PLUGIN_DATA}')) {
        return resolve(trimmed)
      }
    }
  }
  return resolve(join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'specodev'))
}

export function resolveDataPaths(dataDir, { generation = null } = {}) {
  const root = resolve(dataDir)
  const resolvedGen = generation ?? resolveDataGeneration(root)
  return {
    dataDir: root,
    generation: resolvedGen,
    manifestPath: join(root, 'active-generation.json'),
    ledgerPath: resolvedGen.ledgerPath,
    runtimeDbPath: resolvedGen.runtimeDbPath,
    artifactRoot: join(root, 'evidence'),
    ipcMetaPath: join(root, 'hook-ipc.json'),
    managedSessionsPath: join(root, 'managed-sessions.json'),
  }
}
