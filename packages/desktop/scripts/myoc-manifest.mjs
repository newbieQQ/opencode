// Rune schema 1. Sign the same fields as rune_update::trust::{target,patch}_signing_message.
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'

export const manifestName = 'MYOC-Windows-x64.json'
export const archiveKey = 'windows-x64-zst'
export const catalogKey = 'windows-x64-files'
export const base = 'https://github.com/newbieQQ/opencode/releases/download'
export const versionPattern = /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/

export function sequence(version) {
  if (!versionPattern.test(version)) throw new Error('Expected a stable X.Y.Z release version')
  const value = version.split('.').reduce((n, part) => n * 1_000_000 + Number(part), 0)
  if (!Number.isSafeInteger(value) || !value) throw new Error('Version outside release sequence range')
  return value
}

export async function digest(path) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}

export function publicKey() {
  const hex = process.env.MYOC_UPDATE_PUBLIC_KEY
  if (!/^[a-f0-9]{64}$/.test(hex)) throw new Error('MYOC_UPDATE_PUBLIC_KEY must be a hex Ed25519 public key')
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(hex, 'hex').toString('base64url') }, format: 'jwk' })
}

export function signingKey() {
  const key = createPrivateKey({
    format: 'der', type: 'pkcs8', key: Buffer.from(process.env.MYOC_UPDATE_PRIVATE_KEY ?? '', 'base64'),
  })
  if (key.asymmetricKeyType !== 'ed25519' || !createPublicKey(key).equals(publicKey())) {
    throw new Error('Signing key does not match the embedded MYOC update public key')
  }
  return key
}

export function message(version, target, asset, to) {
  const fields = ['rune-update-v1', to ? 'patch' : 'target', 'myoc', 'desktop', 'stable', sequence(version), version, target]
  if (to) fields.push('ocpatch-v1', `sha256:${asset.from_sha256}->sha256:${to}`, `${asset.size}:sha256:${asset.sha256}`)
  else fields.push(asset.size, `sha256:${asset.sha256}`)
  return Buffer.from(fields.join('\0') + '\0')
}

export async function signedAsset(key, version, tag, target, file, name, from) {
  const asset = { url: `${base}/${tag}/${name}`, size: statSync(file).size, sha256: await digest(file) }
  if (from) Object.assign(asset, { format: 'ocpatch-v1', from_version: from.version, from_sha256: from.sha })
  asset.signature = sign(null, message(version, target, asset, from?.to), key).toString('base64')
  return asset
}

export function verifyAsset(key, version, target, asset, name, to) {
  const validUrl = ['v', 'V'].some((prefix) => asset.url === `${base}/${prefix}${version}/${name}`)
  if (!validUrl || !Number.isSafeInteger(asset.size) || asset.size <= 0 || !/^[a-f0-9]{64}$/.test(asset.sha256) ||
      !verify(null, message(version, target, asset, to), key, Buffer.from(asset.signature, 'base64'))) {
    throw new Error(`Invalid signed MYOC asset ${name}`)
  }
}

export async function checkFile(file, asset) {
  if (statSync(file).size !== asset.size || await digest(file) !== asset.sha256) {
    throw new Error(`Release file does not match signed content: ${file}`)
  }
}

export function verifyRelease(doc, version) {
  if (doc.schema !== 1 || doc.app !== 'myoc' || doc.artifact !== 'desktop' || doc.channel !== 'stable' ||
      doc.sequence !== sequence(version) || doc.release.version !== version) throw new Error('Invalid MYOC release identity')
  const key = publicKey()
  const targets = doc.release.targets
  const stem = `MYOC-V${version}-Windows-x64`
  verifyAsset(key, version, archiveKey, targets[archiveKey], stem + '.tar.zst')
  verifyAsset(key, version, catalogKey, targets[catalogKey], stem + '.files.json')
  return targets[archiveKey]
}
