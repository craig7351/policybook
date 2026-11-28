// Writes latest.json for the in-app updater from the staged release files.
// Usage: node updater-manifest.mjs <assets dir> <tag> <owner/repo> [notes file]
import {existsSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

const [dir, tag, repo, notesFile] = process.argv.slice(2)
if (!dir || !/^v\d+\.\d+\.\d+$/.test(tag || '') || !/^[\w.-]+\/[\w.-]+$/.test(repo || '')) {
  console.error('usage: updater-manifest.mjs <dir> <vX.Y.Z> <owner/repo> [notes]')
  process.exit(1)
}
const version = tag.slice(1)
const base = `https://github.com/${repo}/releases/download/${tag}/`

// Updater target -> package file. The portable target is chosen by the app itself.
const files = {
  'windows-x86_64': `PolicyBook-${version}-win-x64-setup.exe`,
  'windows-x86_64-portable': `PolicyBook-${version}-win-x64-portable.exe`,
  'darwin-aarch64': `PolicyBook-${version}-macos-universal.app.tar.gz`,
  'darwin-x86_64': `PolicyBook-${version}-macos-universal.app.tar.gz`,
  'linux-x86_64': `PolicyBook-${version}-linux-x64.AppImage`,
}

const platforms = {}
for (const [target, name] of Object.entries(files)) {
  const sig = join(dir, `${name}.sig`)
  if (!existsSync(join(dir, name)) || !existsSync(sig)) {
    console.error(`missing ${name} or its .sig`)
    process.exit(1)
  }
  platforms[target] = {url: base + encodeURIComponent(name), signature: readFileSync(sig, 'utf8').trim()}
}

const notes = notesFile && existsSync(notesFile) ? readFileSync(notesFile, 'utf8').trim() : ''
const manifest = {version, notes, pub_date: new Date().toISOString(), platforms}
writeFileSync(join(dir, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log(JSON.stringify({...manifest, platforms: Object.keys(platforms)}, null, 2))
