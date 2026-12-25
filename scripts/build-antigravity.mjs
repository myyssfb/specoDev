import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '..')
const agyRoot = join(repoRoot, 'hosts', 'antigravity')
const appBuildDir = join(agyRoot, 'app-build')

const CORE_ROLES = ['captain', 'engineer', 'reviewer', 'critic']

function copyDirJsFiles(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true })
  for (const name of readdirSync(srcDir)) {
    if (!name.endsWith('.js')) continue
    copyFileSync(join(srcDir, name), join(dstDir, name))
  }
}

export function syncSharedCore() {
  const sharedDir = join(agyRoot, 'shared')
  rmSync(sharedDir, { recursive: true, force: true })
  copyDirJsFiles(join(repoRoot, 'src', 'core'), join(sharedDir, 'core'))
  copyDirJsFiles(join(repoRoot, 'src', 'github'), join(sharedDir, 'github'))
  mkdirSync(join(sharedDir, 'host'), { recursive: true })
  copyFileSync(join(repoRoot, 'src', 'host', 'evidence.js'), join(sharedDir, 'host', 'evidence.js'))
  return { sharedDir }
}

export function generateCoreAvatarsModule() {
  const characterDir = process.env.AUTODEV_CHARACTER_DIR || ''
  const avatars = {}
  let missingFromDisk = !characterDir

  if (characterDir) {
    for (const role of CORE_ROLES) {
      const file = join(characterDir, `${role}-160.png`)
      if (existsSync(file)) {
        const b64 = readFileSync(file).toString('base64')
        avatars[role] = `data:image/png;base64,${b64}`
      } else {
        missingFromDisk = true
      }
    }
  }

  if (missingFromDisk) {
    const bundlePath = join(repoRoot, 'src', 'client', 'bundle.js')
    const bundleText = readFileSync(bundlePath, 'utf8')
    for (const role of CORE_ROLES) {
      if (avatars[role]) continue
      const match = bundleText.match(new RegExp(`${role}:\\s*'(data:image/png;base64,[A-Za-z0-9+/=]+)'`))
      if (!match) {
        throw new Error(`Missing core character avatar for role '${role}'`)
      }
      avatars[role] = match[1]
    }
  }

  const outPath = join(appBuildDir, 'src', 'avatars.json')
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(avatars, null, 2), 'utf8')
  return { outPath, roles: Object.keys(avatars) }
}

function escapeInlineScript(jsCode) {
  return jsCode.replace(/<\/script/giu, '<\\/script')
}

export function computePanelSourcesDigest(rootDir = repoRoot) {
  const srcDir = join(rootDir, 'hosts', 'antigravity', 'app-build', 'src')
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

export async function bundlePanelHtml() {
  const esbuildEntry = join(appBuildDir, 'node_modules', 'esbuild', 'lib', 'main.js')
  if (!existsSync(esbuildEntry)) {
    throw new Error(`esbuild not installed under ${appBuildDir}; run npm install in hosts/antigravity/app-build first`)
  }
  const esbuild = await import(pathToFileURL(esbuildEntry).href)
  const cssPath = join(appBuildDir, 'src', 'styles.css')
  const entryPath = join(appBuildDir, 'src', 'main.jsx')
  const cssText = readFileSync(cssPath, 'utf8')
  const sourcesDigest = computePanelSourcesDigest(repoRoot)

  const built = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    loader: {
      '.json': 'json',
    },
  })

  const jsCode = built.outputFiles[0]?.text ?? ''
  const html = `<!doctype html>
<!-- specodev-panel-sources-sha256: ${sourcesDigest} -->
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>SpecoDev</title>
<style>${cssText}</style>
</head>
<body>
<div id="root"></div>
<script>${escapeInlineScript(jsCode)}</script>
</body>
</html>
`
  const outHtml = join(agyRoot, 'ui', 'panel.html')
  mkdirSync(dirname(outHtml), { recursive: true })
  writeFileSync(outHtml, html, 'utf8')
  const bytes = Buffer.byteLength(html, 'utf8')
  if (bytes > 9 * 1024 * 1024) {
    throw new Error(`panel.html size (${bytes} bytes) approaches MCP App 10 MiB limit`)
  }
  return { outHtml, bytes }
}

function copyTree(src, dst) {
  mkdirSync(dst, { recursive: true })
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, entry.name)
    const d = join(dst, entry.name)
    if (entry.isDirectory()) copyTree(s, d)
    else copyFileSync(s, d)
  }
}

export function stagePluginBundle(targetDir) {
  const outDir = resolve(targetDir)
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  for (const file of ['plugin.json', 'mcp_config.json', 'hooks.json']) {
    copyFileSync(join(agyRoot, file), join(outDir, file))
  }
  for (const dir of ['assets', 'agents', 'skills', 'scripts', 'server', 'shared', 'ui']) {
    copyTree(join(agyRoot, dir), join(outDir, dir))
  }
  return { outDir }
}

async function main() {
  const syncOnly = process.argv.includes('--sync-only')
  const stageIdx = process.argv.indexOf('--stage')
  const stageDir = stageIdx >= 0 ? process.argv[stageIdx + 1] : null
  const synced = syncSharedCore()
  const avatars = generateCoreAvatarsModule()
  let panel = null
  if (!syncOnly) {
    panel = await bundlePanelHtml()
  }
  const staged = stageDir ? stagePluginBundle(stageDir) : null
  process.stdout.write(JSON.stringify({ ok: true, synced, avatars, panel, staged }, null, 2) + '\n')
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`${err?.stack || err}\n`)
    process.exit(1)
  })
}
