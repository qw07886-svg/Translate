/** Python bridge: resolve the bundled interpreter and run the engine scripts. */
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { existsSync } from './util.js'

/** Engine modules each interpreter must provide (directory names in site-packages). */
const REQUIRED_MODULES = [['pymupdf', 'fitz'], ['ezdxf'], ['docx']]

/** Candidate site-packages directories for one interpreter executable. */
function sitePackageDirs(pythonExe) {
  const root = path.dirname(pythonExe)
  const dirs = [
    path.join(root, 'Lib', 'site-packages'),
    path.join(root, 'Lib', 'dist-packages'),
    path.join(root, '..', 'Lib', 'site-packages'),
    path.join(root, '..', 'lib', 'site-packages'),
  ]
  const libDirs = [path.join(root, 'lib'), path.join(root, '..', 'lib')]
  for (const libDir of libDirs) {
    if (!existsSync(libDir)) continue
    try {
      for (const entry of fs.readdirSync(libDir)) {
        if (!entry.startsWith('python')) continue
        dirs.push(path.join(libDir, entry, 'site-packages'))
      }
    } catch { /* ignore */ }
  }
  return dirs.filter((dir) => existsSync(dir))
}

/** pip package that provides one missing import name. */
const PACKAGE_FOR_MODULE = { fitz: 'pymupdf', pymupdf: 'pymupdf', ezdxf: 'ezdxf', docx: 'python-docx' }
const PROBE_NAMES = ['fitz', 'pymupdf', 'ezdxf', 'docx']
const probeCache = new Map()

function isBareName(pythonExe) {
  return pythonExe === 'python' || pythonExe === 'python3'
}

/**
 * Ask one interpreter which engine modules it can import.
 *
 * Directory sniffing alone picked an interpreter that merely looked right: on
 * this machine the user's Python 3.12 had docx and ezdxf but no PyMuPDF, so
 * every PDF died with "No module named 'pymupdf'". Actually importing is the
 * only honest test, and the answer is cached because resolution runs at
 * startup and on every status call.
 */
export function probeModules(pythonExe) {
  if (probeCache.has(pythonExe)) return probeCache.get(pythonExe)
  let found = null
  const usable = isBareName(pythonExe) || existsSync(pythonExe)
  if (usable) {
    try {
      const code = `import importlib.util as u;print(','.join(m for m in (${PROBE_NAMES.map((name) => `'${name}'`).join(', ')}) if u.find_spec(m)))`
      const out = execFileSync(pythonExe, ['-c', code], { timeout: 15000, windowsHide: true, encoding: 'utf8' })
      found = new Set(String(out).trim().split(',').map((item) => item.trim()).filter(Boolean))
    } catch {
      found = null
    }
  }
  if (!found && !isBareName(pythonExe)) {
    // The interpreter cannot even start: fall back to looking for module folders.
    found = new Set()
    const dirs = sitePackageDirs(pythonExe)
    for (const names of REQUIRED_MODULES) {
      for (const dir of dirs) {
        if (names.some((name) => existsSync(path.join(dir, name)))) { found.add(names[0]); break }
      }
    }
  }
  const installed = found || new Set()
  const modules = {
    pymupdf: installed.has('fitz') || installed.has('pymupdf'),
    ezdxf: installed.has('ezdxf'),
    docx: installed.has('docx'),
  }
  const missing = Object.keys(modules).filter((name) => !modules[name])
  const result = { modules, missing, complete: missing.length === 0 }
  probeCache.set(pythonExe, result)
  return result
}

/** Ordered interpreter candidates: explicit settings first, then the DSH-managed runtime. */
function pythonCandidates(configured, pluginDir) {
  const home = os.homedir()
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
  const runtimePython = path.join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe')
  const raw = [
    process.env.DSH_DRAWING_PYTHON,
    configured,
    // The runtime DSH installs and upgrades is the interpreter to trust first:
    // packages installed there survive plugin edits and are where pip repairs go.
    runtimePython,
    pluginDir ? path.join(pluginDir, 'data', 'pyenv', 'Scripts', 'python.exe') : null,
    pluginDir ? path.join(pluginDir, 'data', 'pyenv', 'python.exe') : null,
    pluginDir ? path.join(pluginDir, 'data', 'pyenv', 'bin', 'python') : null,
    process.env.DSH_PYTHON,
    path.join(localAppData, 'Programs', 'Python', 'Python313', 'python.exe'),
    path.join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe'),
    path.join(localAppData, 'Programs', 'Python', 'Python311', 'python.exe'),
    'C:\\Python313\\python.exe',
    'C:\\Python312\\python.exe',
    'C:\\Python311\\python.exe',
    'C:\\Program Files\\Python312\\python.exe',
    'C:\\Program Files\\Python311\\python.exe',
    'python',
  ].filter((value) => typeof value === 'string' && value.length > 0)
  const seen = new Set()
  const ordered = []
  for (const candidate of raw) {
    const key = candidate.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (!isBareName(candidate) && !existsSync(candidate)) continue
    ordered.push(candidate)
  }
  return ordered
}

/**
 * Resolve the interpreter plus what it can import.
 *
 * The first interpreter that can import every engine module wins; otherwise
 * the one missing the fewest modules is returned with its missing list so the
 * panel can warn instead of failing file by file.
 */
export function resolvePythonInfo(configured, pluginDir) {
  let best = null
  for (const candidate of pythonCandidates(configured, pluginDir)) {
    const probe = probeModules(candidate)
    const entry = { path: candidate, modules: probe.modules, missing: probe.missing, complete: probe.complete }
    if (probe.complete) return entry
    if (!best || probe.missing.length < best.missing.length) best = entry
  }
  return best || { path: 'python', modules: null, missing: ['pymupdf', 'ezdxf', 'docx'], complete: false }
}

/** Resolve the Python interpreter used by the engines. */
export function resolvePython(configured, pluginDir) {
  return resolvePythonInfo(configured, pluginDir).path
}

/** Human-readable interpreter summary for status and failures. */
export function describePython(info) {
  if (!info) return '未知解释器'
  if (info.complete) return info.path
  const missing = Array.isArray(info.missing) ? info.missing : []
  return missing.length > 0 ? `${info.path}（缺少 ${missing.join('、')}）` : info.path
}

/** Install one or more pip packages into an interpreter. Returns true on success. */
export function installPythonPackages(pythonExe, packages, signal) {
  return new Promise((resolve) => {
    if (!pythonExe || isBareName(pythonExe) || !existsSync(pythonExe)) { resolve(false); return }
    const args = ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', ...packages]
    const child = spawn(pythonExe, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    const out = []
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      if (ok) probeCache.delete(pythonExe)
      resolve(ok)
    }
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } finish(false) }, 300_000)
    const onAbort = () => { try { child.kill() } catch { /* ignore */ } finish(false) }
    if (signal) {
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    child.stdout.on('data', (chunk) => { if (out.length < 200) out.push(chunk) })
    child.stderr.on('data', (chunk) => { if (out.length < 200) out.push(chunk) })
    child.on('error', () => { clearTimeout(timer); finish(false) })
    child.on('close', (code) => { clearTimeout(timer); finish(code === 0) })
  })
}

/** Run one Python engine command and parse its single JSON stdout object. */
function runPythonOnce({ python, script, args, timeoutMs = 300_000, signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, [script, ...args], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    const out = []
    const err = []
    let outSize = 0
    let settled = false
    let timer = null

    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(value)
    }
    const onAbort = () => {
      try { child.kill() } catch { /* ignore */ }
      finish(new Error('任务已取消'))
    }
    if (signal) {
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish(new Error(`Python 脚本超时（>${Math.round(timeoutMs / 1000)}s）: ${path.basename(script)}`))
    }, timeoutMs)

    child.stdout.on('data', (chunk) => {
      if (outSize > 8 * 1024 * 1024) return
      outSize += chunk.length
      out.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      if (err.length < 200) err.push(chunk)
    })
    child.on('error', (error) => finish(new Error(`无法启动 Python（${python}）: ${error.message}`)))
    child.on('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8').replace(/^\uFEFF/, '').trim()
      const stderr = Buffer.concat(err).toString('utf8').trim()
      let data = null
      if (stdout) {
        try {
          data = JSON.parse(stdout.slice(stdout.indexOf('{')))
        } catch {
          const first = stdout.indexOf('{')
          const last = stdout.lastIndexOf('}')
          if (first >= 0 && last > first) {
            try { data = JSON.parse(stdout.slice(first, last + 1)) } catch { data = null }
          }
        }
      }
      if (code !== 0 || data === null || data.ok === false) {
        const stderrTail = stderr.split(/\r?\n/).filter(Boolean).slice(-4).join(' | ')
        const reason = data && typeof data.error === 'string'
          ? (stderrTail ? `${data.error} | ${stderrTail}` : data.error)
          : (stderrTail || stdout.slice(-400) || `退出码 ${code}`)
        finish(new Error(`${path.basename(script)}: ${reason}`))
        return
      }
      finish(null, { data, stderr })
    })
  })
}

/** Packages already repaired once in this process, so a broken interpreter cannot loop. */
const repairAttempts = new Set()

/** Find the pip package for a ModuleNotFoundError, install it, and report what was fixed. */
async function repairMissingModule(options, error) {
  const message = error instanceof Error ? error.message : String(error)
  const match = /No module named '([^']+)'/.exec(message)
  if (!match) return null
  const top = match[1].split('.')[0]
  const pack = PACKAGE_FOR_MODULE[top]
  if (!pack) return null
  const { python, signal } = options
  if (!python || !existsSync(python)) return null
  const key = `${python}|${pack}`
  if (repairAttempts.has(key)) return null
  repairAttempts.add(key)
  console.warn(`[drawing-translator] 缺少 Python 模块 ${top}，正在安装 ${pack} …`)
  const ok = await installPythonPackages(python, [pack], signal)
  if (!ok) {
    console.warn(`[drawing-translator] 自动安装 ${pack} 失败`)
    return null
  }
  console.warn(`[drawing-translator] 已安装 ${pack}，重试当前文件`)
  return pack
}

/**
 * Run one engine command, repairing a missing Python module once.
 *
 * A translation used to fail with a raw traceback when the chosen interpreter
 * lacked PyMuPDF. Now a missing module triggers one pip install and one retry;
 * the returned "repaired" name lets the job log say what happened.
 */
export async function runPython(options) {
  try {
    return await runPythonOnce(options)
  } catch (error) {
    const repaired = await repairMissingModule(options, error)
    if (!repaired) throw error
    const result = await runPythonOnce(options)
    return Object.assign({}, result, { repaired })
  }
}
