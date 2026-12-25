import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const defaultRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function listJsFiles(dirPath) {
  if (!existsSync(dirPath)) return []
  return readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => entry.name)
    .sort()
}

function listTreeFiles(baseDir, prefix = '') {
  if (!existsSync(baseDir)) return []
  const out = []
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      out.push(...listTreeFiles(join(baseDir, entry.name), rel))
    } else if (entry.isFile()) {
      out.push(rel)
    }
  }
  return out.sort()
}

function computePanelSourcesDigestReadOnly(rootDir) {
  const srcDir = join(rootDir, 'hosts', 'antigravity', 'app-build', 'src')
  if (!existsSync(srcDir)) return null
  const hash = createHash('sha256')
  const entries = readdirSync(srcDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort()
  for (const name of entries) {
    hash.update(`${name}\0`)
    hash.update(readFileSync(join(srcDir, name)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

export function verifyAntigravityDriftReadOnly(rootDir, { stageDir = null } = {}) {
  const driftProblems = []
  const agyRoot = join(rootDir, 'hosts', 'antigravity')
  const sharedRoot = join(agyRoot, 'shared')
  const verifiedFiles = []

  const dirPairs = [
    { label: 'core', srcDir: join(rootDir, 'src', 'core'), dstDir: join(sharedRoot, 'core') },
    { label: 'github', srcDir: join(rootDir, 'src', 'github'), dstDir: join(sharedRoot, 'github') },
  ]
  for (const { label, srcDir, dstDir } of dirPairs) {
    const srcFiles = listJsFiles(srcDir)
    const dstFiles = listJsFiles(dstDir)
    for (const file of srcFiles) {
      if (!dstFiles.includes(file)) {
        driftProblems.push(`shared/${label}/${file} is missing (drift from src/${label}/${file})`)
        continue
      }
      const sHash = sha256File(join(srcDir, file))
      const dHash = sha256File(join(dstDir, file))
      if (sHash !== dHash) {
        driftProblems.push(`shared/${label}/${file} SHA-256 differs from src/${label}/${file}`)
      } else {
        verifiedFiles.push({ path: `shared/${label}/${file}`, sha256: sHash })
      }
    }
    for (const file of dstFiles) {
      if (!srcFiles.includes(file)) {
        driftProblems.push(`shared/${label}/${file} is an extra file not present in src/${label}/`)
      }
    }
    if (existsSync(dstDir)) {
      for (const entry of readdirSync(dstDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.js')) {
          driftProblems.push(`shared/${label}/${entry.name} is an unexpected non-JS artifact`)
        }
      }
    }
  }

  // Host evidence single-file copy + extra file check
  const srcEvidence = join(rootDir, 'src', 'host', 'evidence.js')
  const dstHostDir = join(sharedRoot, 'host')
  const dstEvidence = join(dstHostDir, 'evidence.js')
  if (!existsSync(srcEvidence)) {
    driftProblems.push('src/host/evidence.js is missing')
  } else if (!existsSync(dstEvidence)) {
    driftProblems.push('shared/host/evidence.js is missing (drift from src/host/evidence.js)')
  } else {
    const sHash = sha256File(srcEvidence)
    const dHash = sha256File(dstEvidence)
    if (sHash !== dHash) {
      driftProblems.push('shared/host/evidence.js SHA-256 differs from src/host/evidence.js')
    } else {
      verifiedFiles.push({ path: 'shared/host/evidence.js', sha256: sHash })
    }
  }
  if (existsSync(dstHostDir)) {
    for (const entry of readdirSync(dstHostDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name !== 'evidence.js') {
        driftProblems.push(`shared/host/${entry.name} is an unexpected extra entry`)
      }
    }
  }
  if (existsSync(sharedRoot)) {
    for (const entry of readdirSync(sharedRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !['core', 'github', 'host'].includes(entry.name)) {
        driftProblems.push(`shared/${entry.name} is an unexpected entry under hosts/antigravity/shared`)
      }
    }
  }

  // Panel freshness check (strictly read-only via embedded sources SHA-256 stamp)
  const panelPath = join(agyRoot, 'ui', 'panel.html')
  const expectedPanelSourcesDigest = computePanelSourcesDigestReadOnly(rootDir)
  let actualPanelSourcesDigest = null
  if (!existsSync(panelPath)) {
    driftProblems.push('hosts/antigravity/ui/panel.html is missing')
  } else {
    const panelText = readFileSync(panelPath, 'utf8')
    const bytes = Buffer.byteLength(panelText, 'utf8')
    if (bytes > 9 * 1024 * 1024) {
      driftProblems.push(`hosts/antigravity/ui/panel.html exceeds 9 MiB (${bytes} bytes)`)
    }
    if (/https?:\/\/cdn\./iu.test(panelText)) {
      driftProblems.push('hosts/antigravity/ui/panel.html references an external CDN URL')
    }
    const stampMatch = panelText.match(/<!--\s*specodev-panel-sources-sha256:\s*([0-9a-f]{64})\s*-->/u)
    actualPanelSourcesDigest = stampMatch?.[1] ?? null
    if (!actualPanelSourcesDigest) {
      driftProblems.push('hosts/antigravity/ui/panel.html is missing specodev-panel-sources-sha256 stamp (stale panel)')
    } else if (expectedPanelSourcesDigest && actualPanelSourcesDigest !== expectedPanelSourcesDigest) {
      driftProblems.push('hosts/antigravity/ui/panel.html is stale relative to hosts/antigravity/app-build/src/*')
    }
  }

  // Optional staged bundle parity check (strictly read-only)
  let stagedVerifiedCount = 0
  if (stageDir) {
    const resolvedStage = resolve(stageDir)
    if (!existsSync(resolvedStage)) {
      driftProblems.push(`stageDir does not exist: ${resolvedStage}`)
    } else {
      const rootFiles = ['plugin.json', 'mcp_config.json', 'hooks.json']
      const subDirs = ['assets', 'agents', 'skills', 'scripts', 'server', 'shared', 'ui']
      const expectedRel = [...rootFiles]
      for (const dir of subDirs) {
        for (const rel of listTreeFiles(join(agyRoot, dir), dir)) {
          expectedRel.push(rel)
        }
      }
      expectedRel.sort()
      const actualRel = listTreeFiles(resolvedStage)
      const expectedSet = new Set(expectedRel)
      const actualSet = new Set(actualRel)
      for (const rel of expectedRel) {
        if (!actualSet.has(rel)) {
          driftProblems.push(`staged bundle missing file: ${rel}`)
          continue
        }
        const srcHash = sha256File(join(agyRoot, rel))
        const stgHash = sha256File(join(resolvedStage, rel))
        if (srcHash !== stgHash) {
          driftProblems.push(`staged bundle SHA-256 differs for ${rel}`)
        } else {
          stagedVerifiedCount += 1
        }
      }
      for (const rel of actualRel) {
        if (!expectedSet.has(rel)) {
          driftProblems.push(`staged bundle contains unexpected extra file: ${rel}`)
        }
      }
    }
  }

  return {
    ok: driftProblems.length === 0,
    verifiedSharedCount: verifiedFiles.length,
    panelSourcesDigest: actualPanelSourcesDigest,
    expectedPanelSourcesDigest,
    stagedVerifiedCount,
    problems: driftProblems,
  }
}

export function runPackageCheck({ root = defaultRoot, stageDir = null } = {}) {
  const problems = []
  const checks = []
  let manifest = null

  function readJson(relative) {
    const path = join(root, relative)
    if (!existsSync(path)) {
      problems.push(`${relative} is missing`)
      return null
    }
    let text
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path))
    } catch {
      problems.push(`${relative} is not strict UTF-8`)
      return null
    }
    try {
      return JSON.parse(text)
    } catch {
      problems.push(`${relative} is not valid JSON`)
      return null
    }
  }

  try {
    manifest = readJson('package.json')
  } catch {
    problems.push('package.json is unreadable')
  }

  if (manifest !== null) {
    if (manifest.name !== 'dsh-autonomous-dev-team') problems.push(`package name must be dsh-autonomous-dev-team, got ${String(manifest.name)}`)
    if (manifest.type !== 'module') problems.push('package type must be module')
    if (manifest.private !== true) problems.push('package must remain private')
    if (manifest.dependencies && Object.keys(manifest.dependencies).length > 0) problems.push('runtime dependencies are not allowed for this bundle')
    for (const name of Object.keys(manifest.scripts ?? {})) {
      if (/(?:^|:)(?:pre|post)?install$/u.test(name) || name === 'prepare') problems.push(`unapproved install lifecycle script: ${name}`)
    }
    if (JSON.stringify(manifest.engines ?? {}) === '{}') problems.push('engines must declare node and dsh')
    if (typeof manifest.engines?.dsh !== 'string' || typeof manifest.engines?.node !== 'string') problems.push('engines.node and engines.dsh are required')

    for (const [field, value] of [
      ['main', manifest.main],
      ['exports["."]', manifest.exports?.['.']],
      ['exports["./client"]', manifest.exports?.['./client']],
      ['exports["./locale/*.json"]', manifest.exports?.['./locale/*.json']],
      ['exports["./icon"]', manifest.exports?.['./icon']],
      ['dsh.bundle.patch', manifest.dsh?.bundle?.patch],
    ]) {
      if (typeof value !== 'string' || value.length === 0) {
        problems.push(`${field} is not declared`)
        continue
      }
      const relative = value.replace(/^\.\//u, '')
      if (relative.includes('*')) {
        const directory = relative.slice(0, relative.indexOf('/'))
        const filePattern = relative.slice(relative.lastIndexOf('/') + 1).replace(/\./gu, '\\.').replace(/\*/gu, '.*')
        const matcher = new RegExp(`^${filePattern}$`, 'u')
        const matches = existsSync(join(root, directory))
          ? readdirSync(join(root, directory)).filter((entry) => matcher.test(entry))
          : []
        if (matches.length === 0) problems.push(`${field} has no matching files: ${relative}`)
      } else if (!existsSync(join(root, relative))) {
        problems.push(`${field} points at a missing file: ${relative}`)
      }
    }

    for (const required of ['src', 'scripts', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md']) {
      if (!(manifest.files ?? []).includes(required)) problems.push(`files must include ${required}`)
    }
    if (manifest.dsh?.client?.platform !== 'web') problems.push('dsh.client.platform must be web')
    if (manifest.dsh?.client?.immediately !== true) problems.push('dsh.client.immediately must be true for this bundle')
    if (!Array.isArray(manifest.dsh?.client?.inject) || manifest.dsh.client.inject.length === 0) {
      problems.push('dsh.client.inject must be a non-empty array')
    }

    const clientPath = join(root, manifest.exports?.['./client']?.replace(/^\.\//u, '') ?? 'src/client/bundle.js')
    if (existsSync(clientPath)) {
      const client = readFileSync(clientPath, 'utf8')
      if (!client.includes(`var MODULE_ID = '${manifest.name}'`)) problems.push('client bundle MODULE_ID does not match package name')
      checks.push({ clientModuleId: manifest.name })
    }

    const patchPath = join(root, manifest.dsh?.bundle?.patch?.replace(/^\.\//u, '') ?? 'cordis.patch.yml')
    if (existsSync(patchPath)) {
      const patch = readFileSync(patchPath, 'utf8')
      if (!patch.includes('id: autonomous-dev-team')) problems.push('cordis.patch.yml does not insert autonomous-dev-team')
      if (!patch.includes(`name: '${manifest.name}'`) && !patch.includes(`name: ${manifest.name}`)) {
        problems.push('cordis.patch.yml row name does not match package name')
      }
    }

    const locales = {}
    for (const locale of ['en', 'zh']) {
      const data = readJson(`locale/${locale}.json`)
      if (data === null) continue
      const title = data?.meta?.title
      const description = data?.meta?.description
      if (typeof title !== 'string' || title.trim().length === 0) problems.push(`locale/${locale}.json meta.title is required`)
      if (typeof description !== 'string' || description.trim().length === 0) problems.push(`locale/${locale}.json meta.description is required`)
      locales[locale] = { title, description }
    }
    checks.push({ locales: Object.keys(locales), titles: locales })

    const iconPath = join(root, manifest.exports?.['./icon']?.replace(/^\.\//u, '') ?? 'icon.svg')
    if (existsSync(iconPath)) {
      const icon = readFileSync(iconPath)
      if (icon.length > 256 * 1024) problems.push('icon exceeds 256 KiB')
      if (!icon.toString('utf8').trimStart().startsWith('<svg')) problems.push('icon must be an SVG document')
      const iconText = icon.toString('utf8')
      for (const forbidden of ['<script', '<style', '<foreignObject', '<image', 'onload=', 'onclick=']) {
        if (iconText.includes(forbidden)) problems.push(`icon contains forbidden ${forbidden}`)
      }
      checks.push({ iconBytes: icon.length, iconPath })
    }

    const packaged = (manifest.files ?? []).map((entry) => entry.replace(/^\.\//u, ''))
    checks.push({ declaredFiles: packaged })
    checks.push({ installScripts: Object.keys(manifest.scripts ?? {}) })
  }

  const antigravityDrift = verifyAntigravityDriftReadOnly(root, { stageDir })
  checks.push({ antigravityDrift })
  problems.push(...antigravityDrift.problems)

  return {
    ok: problems.length === 0,
    package: manifest?.name ?? null,
    version: manifest?.version ?? null,
    checks,
    problems,
    note: 'Manifest, locale, icon, shared parity and bundle presence do not prove the plugin loads, displays, or works in a real host.',
  }
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
if (isEntrypoint) {
  const argv = process.argv.slice(2)
  const argVal = (flag) => {
    const idx = argv.indexOf(flag)
    return idx >= 0 && typeof argv[idx + 1] === 'string' ? argv[idx + 1] : null
  }
  const customRoot = argVal('--root') ? resolve(argVal('--root')) : defaultRoot
  const stageDir = argVal('--stage-dir')
  const result = runPackageCheck({ root: customRoot, stageDir })
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  if (!result.ok) process.exitCode = 1
}
