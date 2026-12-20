import { cpSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const source = join(import.meta.dirname, '../src/dashboard')
const dest = join(import.meta.dirname, '../dist/src/dashboard')
mkdirSync(dest, { recursive: true })

for (const name of ['index.html', 'styles', 'wolper.png', 'vendor']) {
  cpSync(join(source, name), join(dest, name), { recursive: true })
}
