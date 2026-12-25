import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'

const SOURCE = fileURLToPath(new URL('../../core/llms.txt', import.meta.url))

/** Publishes the package's llms.txt at the site root. The file is optional. */
export function llmsTxtPlugin(): Plugin {
  return {
    name: 'demo-llms-txt',
    apply: 'build',
    generateBundle() {
      if (existsSync(SOURCE)) this.emitFile({ type: 'asset', fileName: 'llms.txt', source: readFileSync(SOURCE, 'utf8') })
    },
  }
}
