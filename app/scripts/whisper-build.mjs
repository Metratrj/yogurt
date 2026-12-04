#!/usr/bin/env node
// Builds whisper-server and parakeet-server (native/parakeet-server, Parakeet through the same whisper.cpp's parakeet.h)
// for Windows (x64) and Linux (x86_64) into resources/bin, and fetches the Silero VAD model into resources/vad. The Mac build stays in native.sh; this one uses the same pinned whisper.cpp and the same patch,
// plus native/whisper-vad-threads.patch: VAD ran on a fixed 4 threads, which on a 2-core computer made it so slow the
// first chunk never came back (Macs have 8 cores or more, so native.sh does without it),
// and native/whisper-openvino-npu.patch: Intel NPU OpenVINO encoder initialization with caching and safe CPU fallback.
//
// One whisper-server with its backends as separate libraries (GGML_BACKEND_DL): at start it loads the best CPU
// variant for the computer it runs on, and Vulkan when a graphics driver has it. Without a Vulkan driver it runs on the
// CPU, so there is no separate CPU build to choose between. GGML_NATIVE=OFF so nothing is tuned to the build machine
// (that would crash on older CPUs). No OpenMP and a static C++ runtime on Windows, so it needs nothing installed.
//
// Needs git, cmake and a C++ compiler (Visual Studio 2022 on Windows), plus the Vulkan SDK (VULKAN_SDK set).
// --cpu-only builds without Vulkan, for a quick local build without the SDK.
// --openvino (or YOGURT_OPENVINO=1) enables Intel OpenVINO (-DWHISPER_OPENVINO=ON), downloading the pinned runtime if missing.
// --no-openvino (or YOGURT_OPENVINO=0) disables OpenVINO even when an SDK is installed on the host.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isWhisperLib } from './whisperLibs.mjs'

const WHISPER_COMMIT = 'd1be6fde11ac6e0407606b4e42fe72d34add8037' // v1.9.5, as in native.sh
const VAD_URL = 'https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v6.2.0.bin'
const VAD_SHA256 = '2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987'

const OPENVINO_ARCHIVES = {
  linux: {
    url: 'https://storage.openvinotoolkit.org/repositories/openvino/packages/2026.5/linux/openvino_toolkit_ubuntu22_2026.5.0.23836.73088206582_x86_64.tgz',
    sha256: '7ff3905569aad94b21abc6460e6221580036b7d8458496b38997dfc14b51a54b',
    dirName: 'openvino_toolkit_ubuntu22_2026.5.0.23836.73088206582_x86_64',
  },
  win32: {
    url: 'https://storage.openvinotoolkit.org/repositories/openvino/packages/2026.5/windows_vc_mt/openvino_toolkit_windows_vc_mt_2026.5.0.23836.73088206582_x86_64.zip',
    sha256: '6d8d59f7b8d181002ead16d8d093fbc0f8b9b3549cd77be8639d2aadbff3dd0c',
    dirName: 'openvino_toolkit_windows_vc_mt_2026.5.0.23836.73088206582_x86_64',
  },
}

const win = process.platform === 'win32'
if (process.platform !== 'win32' && process.platform !== 'linux') process.exit(0)
const cpuOnly = process.argv.includes('--cpu-only')
const forceOpenVino = process.argv.includes('--openvino') || process.env.YOGURT_OPENVINO === '1'
const disableOpenVino = process.argv.includes('--no-openvino') || process.env.YOGURT_OPENVINO === '0'

const app = join(dirname(fileURLToPath(import.meta.url)), '..')
const script = fileURLToPath(import.meta.url)
const patch = join(app, 'native', 'whisper-server.patch')
const vadPatch = join(app, 'native', 'whisper-vad-threads.patch')
const ovPatch = join(app, 'native', 'whisper-openvino-npu.patch')
const dir = join(app, 'native', '.whisper-build')
const bin = join(app, 'resources', 'bin')
const out = join(bin, win ? 'whisper-server.exe' : 'whisper-server')
const pkSrc = join(app, 'native', 'parakeet-server')
const pkOut = join(bin, win ? 'parakeet-server.exe' : 'parakeet-server')
const ovCacheDir = join(app, 'native', '.openvino')
const stampFile = join(dir, '.build-flags')
const cmakeStampFile = join(dir, 'build', '.cmake-flags')

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts })
  if (r.status !== 0) { console.error(`${cmd} ${args.join(' ')} failed`); process.exit(1) }
  return r
}
const git = (...args) => run('git', ['-C', dir, ...args])
const newer = (a, b) => statSync(a).mtimeMs > statSync(b).mtimeMs
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')

function isOpenVinoRoot(candidate) {
  return !!candidate && existsSync(join(candidate, 'runtime', 'cmake', 'OpenVINOConfig.cmake'))
}

function findOpenVinoRoot() {
  if (disableOpenVino) return null
  const envOvDir = process.env.OpenVINO_DIR
  if (envOvDir) {
    if (existsSync(join(envOvDir, 'OpenVINOConfig.cmake')) && basename(envOvDir) === 'cmake') {
      const root = dirname(dirname(envOvDir))
      if (isOpenVinoRoot(root)) return root
    }
    if (isOpenVinoRoot(envOvDir)) return envOvDir
  }
  const intelDir = process.env.INTEL_OPENVINO_DIR
  if (isOpenVinoRoot(intelDir)) return intelDir
  if (existsSync(ovCacheDir)) {
    for (const e of readdirSync(ovCacheDir, { withFileTypes: true })) {
      if (e.isDirectory() && isOpenVinoRoot(join(ovCacheDir, e.name))) return join(ovCacheDir, e.name)
    }
  }
  const systemCandidates = win
    ? ['C:\\Program Files (x86)\\Intel\\openvino_2026', 'C:\\Program Files (x86)\\Intel\\openvino_2025']
    : ['/opt/intel/openvino_2026', '/opt/intel/openvino_2025', '/opt/intel/openvino']
  return systemCandidates.find(isOpenVinoRoot) ?? null
}

async function ensureOpenVinoRoot() {
  const existing = findOpenVinoRoot()
  if (existing || !forceOpenVino) return existing
  const pkg = OPENVINO_ARCHIVES[process.platform]
  mkdirSync(ovCacheDir, { recursive: true })
  const root = join(ovCacheDir, pkg.dirName)
  if (isOpenVinoRoot(root)) return root
  const archive = join(ovCacheDir, basename(pkg.url))
  if (!existsSync(archive) || sha(archive) !== pkg.sha256) {
    console.log(`fetching OpenVINO runtime (${basename(pkg.url)})`)
    let res
    for (let i = 0; i < 3 && !res?.ok; i++) res = await fetch(pkg.url).catch(() => undefined)
    if (!res?.ok) { console.error(`could not fetch OpenVINO runtime from ${pkg.url}`); process.exit(1) }
    writeFileSync(archive + '.part', Buffer.from(await res.arrayBuffer()))
    if (sha(archive + '.part') !== pkg.sha256) { rmSync(archive + '.part', { force: true }); console.error("OpenVINO runtime archive's checksum is wrong"); process.exit(1) }
    renameSync(archive + '.part', archive)
  }
  rmSync(root, { recursive: true, force: true })
  if (win) {
    const t = spawnSync('tar', ['-xf', archive, '-C', ovCacheDir], { stdio: 'inherit' })
    if (t.status !== 0) {
      run('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${ovCacheDir}' -Force`])
    }
  } else {
    run('tar', ['-xzf', archive, '-C', ovCacheDir])
  }
  rmSync(archive, { force: true })
  if (!isOpenVinoRoot(root)) {
    console.error(`extracted OpenVINO archive is missing runtime/cmake/OpenVINOConfig.cmake in ${root}`)
    process.exit(1)
  }
  return root
}

function copyOpenVinoRuntime(ovRoot, destBin) {
  if (win) {
    const ovBin = join(ovRoot, 'runtime', 'bin', 'intel64', 'Release')
    const tbbBin = join(ovRoot, 'runtime', '3rdparty', 'tbb', 'bin')
    const copied = []
    for (const f of readdirSync(ovBin)) {
      if (/^(openvino|openvino_ir_frontend|openvino_intel_npu_.*|openvino_intel_gpu_plugin|openvino_intel_cpu_plugin)\.dll$/i.test(f)
        || f === 'cache.json' || f === 'plugins.xml') {
        copyFileSync(join(ovBin, f), join(destBin, f))
        copied.push(f)
      }
    }
    if (existsSync(tbbBin)) {
      for (const f of readdirSync(tbbBin)) {
        if (/^(tbb12|tbbbind[^.]*|tbbmalloc)\.dll$/i.test(f) && !/_debug\.dll$/i.test(f)) {
          copyFileSync(join(tbbBin, f), join(destBin, f))
          copied.push(f)
        }
      }
    }
    return copied
  }

  const ovLib = join(ovRoot, 'runtime', 'lib', 'intel64')
  const tbbLib = join(ovRoot, 'runtime', '3rdparty', 'tbb', 'lib')
  const copied = []
  for (const f of readdirSync(ovLib)) {
    if (/^libopenvino\.so\.\d+$/.test(f)
      || /^libopenvino_ir_frontend\.so(\.\d+)?$/.test(f)
      || /^libopenvino_intel_(npu|gpu|cpu).*\.so$/.test(f)
      || f === 'cache.json'
      || f === 'plugins.xml') {
      copyFileSync(realpathSync(join(ovLib, f)), join(destBin, f))
      copied.push(f)
    }
  }
  if (existsSync(tbbLib)) {
    for (const f of readdirSync(tbbLib)) {
      if (/^lib(tbb|tbbbind[^.]*|tbbmalloc|hwloc)\.so\.\d+$/.test(f)) {
        copyFileSync(realpathSync(join(tbbLib, f)), join(destBin, f))
        copied.push(f)
      }
    }
  }
  return copied
}

const openvinoRoot = disableOpenVino ? null : await ensureOpenVinoRoot()
const desiredStamp = JSON.stringify({ cpuOnly, openvino: !!openvinoRoot })
const currentStamp = existsSync(stampFile) ? readFileSync(stampFile, 'utf8') : ''

if (!existsSync(out) || !existsSync(pkOut) || currentStamp !== desiredStamp
  || newer(script, out) || newer(patch, out) || newer(vadPatch, out) || newer(ovPatch, out)
  || newer(join(pkSrc, 'server.cpp'), pkOut) || newer(join(pkSrc, 'CMakeLists.txt'), pkOut)) {
  if (!cpuOnly && !process.env.VULKAN_SDK && win) { console.error('the Vulkan SDK is needed (set VULKAN_SDK), or pass --cpu-only'); process.exit(1) }
  if (!existsSync(join(dir, '.git'))) run('git', ['clone', '--quiet', 'https://github.com/ggml-org/whisper.cpp.git', dir])
  const build = join(dir, 'build')
  const currentCmakeStamp = existsSync(cmakeStampFile) ? readFileSync(cmakeStampFile, 'utf8') : ''
  const resumeBuild = existsSync(join(build, 'CMakeCache.txt')) && currentCmakeStamp === desiredStamp
    && !newer(patch, cmakeStampFile) && !newer(vadPatch, cmakeStampFile) && !newer(ovPatch, cmakeStampFile)

  if (!resumeBuild) {
    git('checkout', '--quiet', '--force', WHISPER_COMMIT)
    const head = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
    if (head !== WHISPER_COMMIT) { console.error(`whisper.cpp is not at ${WHISPER_COMMIT}`); process.exit(1) }
    git('apply', patch)
    git('apply', vadPatch)
    git('apply', ovPatch)
    // parakeet-server is one more example in the same tree
    rmSync(join(dir, 'examples', 'parakeet-server'), { recursive: true, force: true })
    cpSync(pkSrc, join(dir, 'examples', 'parakeet-server'), { recursive: true })
    appendFileSync(join(dir, 'examples', 'CMakeLists.txt'), '\nadd_subdirectory(parakeet-server)\n')
    rmSync(build, { recursive: true, force: true })
  } else {
    rmSync(join(dir, 'examples', 'parakeet-server'), { recursive: true, force: true })
    cpSync(pkSrc, join(dir, 'examples', 'parakeet-server'), { recursive: true })
  }

  const flags = [
    '-DCMAKE_BUILD_TYPE=Release', '-DBUILD_SHARED_LIBS=ON', '-DGGML_BACKEND_DL=ON', '-DGGML_CPU_ALL_VARIANTS=ON',
    '-DGGML_NATIVE=OFF', `-DGGML_VULKAN=${cpuOnly ? 'OFF' : 'ON'}`, '-DGGML_OPENMP=OFF',
    '-DWHISPER_BUILD_TESTS=OFF', '-DWHISPER_BUILD_SERVER=ON', '-DWHISPER_SDL2=OFF', '-DWHISPER_CURL=OFF',
  ]
  if (openvinoRoot) {
    flags.push('-DWHISPER_OPENVINO=ON', `-DOpenVINO_DIR=${join(openvinoRoot, 'runtime', 'cmake')}`)
    console.log(`building whisper-server with OpenVINO from ${openvinoRoot}`)
  } else {
    console.log('building whisper-server without OpenVINO (SDK not detected; pass --openvino to fetch it)')
  }
  if (win) {
    // the C++ runtime inside each file: a computer without the Visual C++ Redistributable runs it too
    flags.push('-DCMAKE_POLICY_DEFAULT_CMP0091=NEW', '-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded')
  } else {
    // the libraries sit next to whisper-server and are found there; plain names, no version symlinks to package
    flags.push('-DCMAKE_BUILD_WITH_INSTALL_RPATH=ON', '-DCMAKE_INSTALL_RPATH=$ORIGIN', '-DCMAKE_PLATFORM_NO_VERSIONED_SONAME=ON')
    if (openvinoRoot) {
      const ovLib = join(openvinoRoot, 'runtime', 'lib', 'intel64')
      const tbbLib = join(openvinoRoot, 'runtime', '3rdparty', 'tbb', 'lib')
      // DT_RPATH (not RUNPATH) lets dlopen'd OpenVINO libs/plugins resolve sibling TBB/OpenVINO libs from $ORIGIN;
      // -rpath-link resolves transitive OpenVINO deps of libwhisper.so at link time without embedding build paths.
      flags.push(
        `-DCMAKE_SHARED_LINKER_FLAGS=-Wl,--disable-new-dtags -Wl,-rpath-link,${ovLib}:${tbbLib}`,
        `-DCMAKE_EXE_LINKER_FLAGS=-Wl,--disable-new-dtags -Wl,-rpath-link,${ovLib}:${tbbLib}`,
      )
    }
  }
  run('cmake', ['-S', dir, '-B', build, ...flags])
  writeFileSync(cmakeStampFile, desiredStamp)
  // ggml depends on its backends (GGML_BACKEND_DL), so this builds them too
  run('cmake', ['--build', build, '--config', 'Release', '--target', 'whisper-server', 'parakeet-server', '-j', String(cpus().length)])

  const built = win ? join(build, 'bin', 'Release') : join(build, 'bin')
  mkdirSync(bin, { recursive: true })
  const libs = readdirSync(built).filter((f) => win ? f.endsWith('.dll') : /^lib.*\.so$/.test(f))
  for (const f of readdirSync(bin)) if (isWhisperLib(f, win)) rmSync(join(bin, f))
  for (const f of libs) copyFileSync(join(built, f), join(bin, f))
  const ovLibs = openvinoRoot ? copyOpenVinoRuntime(openvinoRoot, bin) : []
  copyFileSync(join(built, win ? 'whisper-server.exe' : 'whisper-server'), out)
  copyFileSync(join(built, win ? 'parakeet-server.exe' : 'parakeet-server'), pkOut)
  if (win) { utf8Manifest(out); utf8Manifest(pkOut) }
  writeFileSync(stampFile, desiredStamp)
  console.log(`built ${out} and ${pkOut} with ${[...libs, ...ovLibs].join(', ')}`)
}

// Silero VAD, the same file and checksum as native.sh
const vad = join(app, 'resources', 'vad', 'ggml-silero-v6.2.0.bin')
if (!existsSync(vad) || sha(vad) !== VAD_SHA256) {
  mkdirSync(dirname(vad), { recursive: true })
  let res
  for (let i = 0; i < 3 && !res?.ok; i++) res = await fetch(VAD_URL).catch(() => undefined)
  if (!res?.ok) { console.error('the VAD model could not be fetched'); process.exit(1) }
  writeFileSync(vad + '.part', Buffer.from(await res.arrayBuffer()))
  if (sha(vad + '.part') !== VAD_SHA256) { rmSync(vad + '.part'); console.error("the VAD model's checksum is wrong"); process.exit(1) }
  renameSync(vad + '.part', vad)
  console.log(`fetched ${vad}`)
}

/**
 * Windows hands a program its arguments in the old code page, so a model path containing non-ASCII characters reached whisper.cpp
 * as bytes it read as broken UTF-8. With UTF-8 as the program's code page (Windows 10 1903 and later) the path arrives
 * as UTF-8, which is what whisper.cpp expects. mt.exe (Windows SDK) replaces the default manifest with this one.
 */
function utf8Manifest(exe) {
  const kits = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin'
  const mt = readdirSync(kits).filter((v) => /^10\./.test(v)).sort().reverse()
    .map((v) => join(kits, v, 'x64', 'mt.exe')).find((p) => existsSync(p))
  if (!mt) { console.error('mt.exe (Windows SDK) is needed'); process.exit(1) }
  const manifest = join(dir, 'build', 'utf8.manifest')
  writeFileSync(manifest, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security><requestedPrivileges><requestedExecutionLevel level="asInvoker" uiAccess="false"/></requestedPrivileges></security>
  </trustInfo>
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings><activeCodePage xmlns="http://schemas.microsoft.com/SMI/2019/WindowsSettings">UTF-8</activeCodePage></windowsSettings>
  </application>
</assembly>
`)
  run(mt, ['-nologo', '-manifest', manifest, `-outputresource:${exe};#1`])
}
