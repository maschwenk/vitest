import { basename, dirname, resolve } from 'node:path'
import url from 'node:url'

const dir = dirname(url.fileURLToPath(import.meta.url))
export const rootDir: string = resolve(dir, basename(dir) === 'chunks' ? '../..' : '..')
export const distDir: string = resolve(rootDir, 'dist')
