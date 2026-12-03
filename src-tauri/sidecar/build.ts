import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'linux') throw new Error('Build the Python sidecar on the target Linux distribution.')
process.chdir(fileURLToPath(new URL('../../', import.meta.url)))
const triple = execFileSync('rustc', ['-vV'], {encoding:'utf8'}).match(/^host: (.+)$/m)?.[1]
if (!triple) throw new Error('rustc did not report a host target.')
mkdirSync('src-tauri/binaries', {recursive:true})
execFileSync(process.env.REDESK_PYTHON || 'python3', [
  '-m', 'PyInstaller', '--noconfirm', '--onefile',
  '--paths', '.', '--name', 'redesk-python-' + triple,
  '--distpath', 'src-tauri/binaries',
  '--workpath', 'src-tauri/target/pyinstaller', '--specpath', 'src-tauri/target/pyinstaller',
  'src-tauri/sidecar/entry.py',
], {stdio:'inherit'})
