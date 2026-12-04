import { describe, expect, it } from 'vitest'
// @ts-expect-error plain .mjs build script helper
import { isWhisperLib } from '../scripts/whisperLibs.mjs'

describe('which files the whisper-server build replaces in resources/bin', () => {
  it('replaces its own ggml, whisper, and OpenVINO libraries', () => {
    expect(isWhisperLib('libggml-base.so', false)).toBe(true)
    expect(isWhisperLib('libggml-vulkan.so', false)).toBe(true)
    expect(isWhisperLib('libwhisper.so.1', false)).toBe(true)
    expect(isWhisperLib('libopenvino.so.2650', false)).toBe(true)
    expect(isWhisperLib('libopenvino_intel_npu_plugin.so', false)).toBe(true)
    expect(isWhisperLib('libtbb.so.12', false)).toBe(true)
    expect(isWhisperLib('libhwloc.so.15', false)).toBe(true)
    expect(isWhisperLib('cache.json', false)).toBe(true)
    expect(isWhisperLib('ggml-cuda.dll', true)).toBe(true)
    expect(isWhisperLib('openvino.dll', true)).toBe(true)
    expect(isWhisperLib('tbb12.dll', true)).toBe(true)
  })
  it('never removes the notes engine allocator shim (#32) or other helpers', () => {
    expect(isWhisperLib('libyogurt-bigalloc.so', false)).toBe(false)
    expect(isWhisperLib('yogurt-audio', false)).toBe(false)
    expect(isWhisperLib('yogurt-system', false)).toBe(false)
    expect(isWhisperLib('yogurt-mcp', false)).toBe(false)
    expect(isWhisperLib('whisper-server', false)).toBe(false)
    expect(isWhisperLib('parakeet-server', false)).toBe(false)
  })
})
