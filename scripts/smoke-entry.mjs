#!/usr/bin/env node
/**
 * Structural smoke check of the published bundle: manifest, inert Host entry,
 * client bundle, locales, and icon. client.js runs inside the Web host's
 * __ModuleLoader__, so it is only checked structurally.
 */
import { readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const problems = []

async function readText(name) {
  try {
    return await readFile(join(packageDir, name), 'utf8')
  } catch (error) {
    problems.push(`${name} is missing or unreadable: ${error.message}`)
    return undefined
  }
}

let manifest = {}
try {
  manifest = JSON.parse((await readText('package.json')) ?? '{}')
} catch (error) {
  problems.push(`package.json is invalid: ${error.message}`)
}

if (manifest.name !== '@gooftoken/dsh-gooftoken-ui') {
  problems.push(`unexpected package name: ${String(manifest.name)}`)
}
if (!/^\d+\.\d+\.\d+/.test(manifest.version)) {
  problems.push(`unexpected version: ${String(manifest.version)}`)
}

const dsh = manifest.dsh ?? {}
const bundle = dsh.bundle ?? {}
const clientConfig = dsh.client ?? {}
if (bundle.patch !== './cordis.patch.yml') {
  problems.push('dsh.bundle.patch must be "./cordis.patch.yml"')
}
if (clientConfig.platform !== 'web') {
  problems.push('dsh.client.platform must be "web"')
}
if (!Array.isArray(clientConfig.inject) || clientConfig.inject.length === 0
  || !clientConfig.inject.every(item => typeof item === 'string' && item !== '')) {
  problems.push('dsh.client.inject must be a non-empty string array')
}

const entry = await readText('index.js')
if (entry !== undefined) {
  if (!entry.includes('export function apply')) problems.push('index.js must export apply')
  const leaked = entry.match(/(?:from|import)\s*\(?\s*['"]@deepseek-ai\/[^'"]+['"]/g)
  if (leaked !== null) problems.push(`index.js imports runtime host packages: ${leaked.join(', ')}`)
}

const client = await readText('client.js')
if (client !== undefined) {
  if (!client.includes('window.__ModuleLoader__.load')) problems.push('client.js is not a client bundle')
  if (!client.includes("id: '@gooftoken/dsh-gooftoken-ui'")) problems.push('client.js registers the wrong plugin id')
  if (!client.includes("ctx.provide('gooftokenUi'")) problems.push('client.js does not provide gooftokenUi')
  const inject = client.match(/\binject\s*=\s*\[([^\]]*)\]/)
  if (inject === null || !inject[1].includes("'uiConversation'")) {
    problems.push('client.js does not inject uiConversation')
  }
  if (inject === null || !inject[1].includes("'slots'")) problems.push('client.js does not inject slots')
}

for (const locale of ['en', 'zh']) {
  const name = `locale/${locale}.json`
  const text = await readText(name)
  if (text === undefined) continue
  try {
    const parsed = JSON.parse(text)
    const meta = parsed.meta ?? {}
    if (typeof meta.title !== 'string' || meta.title.trim() === '') {
      problems.push(`${name}: meta.title must be a non-empty string`)
    }
    if (typeof meta.description !== 'string' || meta.description.trim() === '') {
      problems.push(`${name}: meta.description must be a non-empty string`)
    }
    const expectedDetail = locale === 'zh' ? 'docs/DETAIL.zh.md' : 'docs/DETAIL.md'
    if (meta.detail !== expectedDetail) {
      problems.push(`${name}: meta.detail must be "${expectedDetail}"`)
    } else {
      try {
        await stat(join(packageDir, meta.detail))
      } catch {
        problems.push(`${name}: ${meta.detail} is missing`)
      }
    }
  } catch (error) {
    problems.push(`${name} is invalid: ${error.message}`)
  }
}

try {
  const icon = await stat(join(packageDir, 'assets/icon.svg'))
  if (icon.size > 256 * 1024) problems.push(`assets/icon.svg is too large: ${icon.size} bytes`)
} catch (error) {
  problems.push(`assets/icon.svg is missing or unreadable: ${error.message}`)
}

if (problems.length > 0) {
  console.error(`dsh-gooftoken-ui dist failed:\n- ${problems.join('\n- ')}`)
  process.exit(1)
}
console.log('dsh-gooftoken-ui dist OK')
