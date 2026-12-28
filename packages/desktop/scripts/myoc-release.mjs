// Run from packages/desktop. Only the sign command needs the protected release key.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  archiveKey, catalogKey, checkFile, digest, manifestName, publicKey, sequence,
  signedAsset, signingKey, verifyAsset, verifyRelease,
} from './myoc-manifest.mjs'

const [operation, dir, version, ...previous] = process.argv.slice(2)
if (!dir || !version) throw new Error('Expected <package|delta|sign|verify> <directory> <version> [prior release directories]')
const root = path.resolve(dir)
const stage = path.join(root, 'MYOC')
const stem = `MYOC-V${version}-Windows-x64`
const archive = stem + '.tar.zst'
const catalog = stem + '.files.json'
const tag = process.env.MYOC_UPDATE_TAG || `v${version}`
if (tag !== `v${version}` && tag !== `V${version}`) throw new Error('Tag does not match build version')
const seq = sequence(version)
const tar = path.join(process.env.SystemRoot, 'System32', 'tar.exe')
const delta = process.env.MYOC_UPDATE_DELTA || path.resolve(process.env.CARGO_TARGET_DIR || 'target', 'release/update-delta.exe')
const file = (name) => path.join(root, name)
const read = (name) => JSON.parse(readFileSync(name, 'utf8'))
const write = (name, data) => writeFileSync(name, JSON.stringify(data) + '\n')

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit', windowsHide: true })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${path.basename(command)} failed (${result.status})`)
}

async function inventory(folder, prefix = '') {
  const files = []
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const name = prefix + entry.name
    const full = path.join(folder, entry.name)
    if (entry.isDirectory()) files.push(...await inventory(full, name + '/'))
    else if (entry.isFile()) files.push({ path: name, size: statSync(full).size, sha256: await digest(full) })
    else throw new Error(`Unsupported program entry ${name}`)
  }
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}

async function pack() {
  if (readdirSync(root).some((name) => name.endsWith('.ocpatch') || name === manifestName)) {
    throw new Error('Choose a clean output directory to keep patches tied to the original build')
  }
  const files = (await inventory(stage)).filter((entry) => entry.path !== 'myoc-package.json')
  for (const name of ['opencode-desktop.exe', 'opencode-desktop.dll', 'opencode-cli.exe', 'opencode-cli.version',
    'LICENSE', 'LICENSE-DSH-Remote', 'THIRD_PARTY_NOTICES.md', 'notification-icon.png']) {
    if (!files.some((entry) => entry.path === name && entry.size > 0)) throw new Error(`Missing program file ${name}`)
  }
  if (!files.some((entry) => entry.path.startsWith('i18n/')) ||
      readFileSync(path.join(stage, 'opencode-cli.version'), 'utf8').trim() !== version) throw new Error('Incomplete MYOC package')
  write(file(catalog), { app: 'myoc', arch: 'x64', channel: 'stable', version, files })
  copyFileSync(file(catalog), path.join(stage, 'myoc-package.json'))
  run(tar, ['--format', 'paxr', '--zstd', '--options', 'zstd:compression-level=12,zstd:threads=2', '-cf', file(archive), '-C', stage, '--', ...readdirSync(stage).sort()])
  run(tar, ['--format', 'zip', '-cf', file(stem + '.zip'), '-C', root, 'MYOC'])
}

function patchName(from, sha) {
  if (sequence(from) >= seq || !/^[a-f0-9]{64}$/.test(sha)) throw new Error('Invalid patch base')
  return `${stem}.from-${from}-${sha}.ocpatch`
}

async function buildDelta(prior) {
  const doc = read(path.join(prior, manifestName))
  const from = doc.release.version
  const old = verifyRelease(doc, from)
  const name = patchName(from, old.sha256)
  const baseArchive = path.resolve(prior, `MYOC-V${from}-Windows-x64.tar.zst`)
  await checkFile(baseArchive, old)
  const scratch = mkdtempSync(file('prepare-'))
  try {
    const base = path.join(scratch, 'old')
    const patch = path.join(scratch, name)
    const restored = path.join(scratch, 'restored')
    const to = await digest(file(archive))
    mkdirSync(base)
    run(tar, ['-xf', baseArchive, '-C', base])
    run(delta, ['diff', base, stage, patch, '--from-sha256', old.sha256, '--to-sha256', to, '--zstd-threads', '2'])
    if (statSync(patch).size >= statSync(file(archive)).size) throw new Error('Patch would not save bandwidth')
    run(delta, ['apply', base, patch, restored, '--expect-from-sha256', old.sha256, '--expect-to-sha256', to])
    if (JSON.stringify(await inventory(restored)) !== JSON.stringify(await inventory(stage))) throw new Error('Reconstructed files differ')
    copyFileSync(patch, file(name))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function signRelease() {
  const key = signingKey()
  const target = await signedAsset(key, version, tag, archiveKey, file(archive), archive)
  const patches = []
  for (const name of readdirSync(root).filter((name) => name.endsWith('.ocpatch')).sort()) {
    const match = /\.from-([0-9.]+)-([a-f0-9]{64})\.ocpatch$/.exec(name)
    if (!match || patchName(match[1], match[2]) !== name || patches.length >= 3) throw new Error('Unexpected patch')
    const from = { version: match[1], sha: match[2], to: target.sha256 }
    patches.push(await signedAsset(key, version, tag, archiveKey, file(name), name, from))
  }
  const targets = {
    [archiveKey]: { ...target, patches },
    [catalogKey]: await signedAsset(key, version, tag, catalogKey, file(catalog), catalog),
  }
  write(file(manifestName), {
    schema: 1, app: 'myoc', artifact: 'desktop', channel: 'stable', sequence: seq,
    release: { version, rollout_percent: 100, targets },
  })
}

async function verify() {
  const doc = read(file(manifestName))
  const target = verifyRelease(doc, version)
  await checkFile(file(archive), target)
  await checkFile(file(catalog), doc.release.targets[catalogKey])
  for (const patch of target.patches) {
    const name = patchName(patch.from_version, patch.from_sha256)
    if (patch.format !== 'ocpatch-v1' || patch.size >= target.size) throw new Error('Invalid patch format or size')
    verifyAsset(publicKey(), version, archiveKey, patch, name, target.sha256)
    await checkFile(file(name), patch)
  }
  console.log(`Verified MYOC ${version}: ${target.size} bytes, ${target.patches.length} patches`)
}

switch (operation) {
  case 'package':
    await pack()
    break
  case 'delta':
    if (!existsSync(delta)) throw new Error('Build update-delta with --features cli first')
    for (const prior of previous.slice(0, 3)) {
      await buildDelta(prior).catch((error) => console.warn(`Skipping patch from ${prior}: ${error.message}`))
    }
    break
  case 'sign':
    await signRelease()
    await verify()
    break
  case 'verify':
    await verify()
    break
  default:
    throw new Error(`Unknown release operation ${operation}`)
}
