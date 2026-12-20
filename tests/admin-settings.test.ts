import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp, type AppResult } from '../src/app.js'

describe('dashboard settings', () => {
  let directory: string
  let application: AppResult
  let url: string
  let cookie: string
  let settingsFile: string

  async function start() {
    application = await createApp({
      ollamaNodes: [], autoDiscover: false, port: 0, discoveryInterval: 15000,
      networkScanInterval: 60000, maxConcurrentPerNode: 3, settingsFile,
    })
    application.server.listen(0, '127.0.0.1')
    await once(application.server, 'listening')
    const { port } = application.server.address() as AddressInfo
    const base = `http://127.0.0.1:${port}`
    const dashboard = await fetch(base)
    cookie = dashboard.headers.get('set-cookie')!.split(';')[0]
    await dashboard.text()
    url = base + '/admin/settings'
  }

  async function stop() {
    application.managers.discovery.stopPeriodicProbe()
    application.managers.ws.stop()
    await new Promise<void>(resolve => application.server.close(() => resolve()))
  }

  const patch = (body: object) => fetch(url, {
    method: 'PATCH', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'wolper-settings-'))
    settingsFile = join(directory, 'router-settings.json')
    await start()
  })

  afterEach(async () => {
    await stop()
    rmSync(directory, { recursive: true, force: true })
  })

  it('identifies discovery responses to both WoLper and older routers', async () => {
    for (const path of ['/api/version', '/api/tags', '/v1/models']) {
      const response = await fetch(new URL(path, url))
      await response.text()
      expect(response.status).toBe(200)
      expect(response.headers.get('x-wolper')).toBe('1')
      expect(response.headers.get('x-ollama-router')).toBe('1')
    }
  })

  it('gates reads and writes and rejects invalid edits as a unit', async () => {
    expect((await fetch(url)).status).toBe(403)
    expect((await fetch(url, { method: 'PATCH' })).status).toBe(403)
    for (const input of [
      { decisionTimeout: 0 }, { adaptiveReasoning: 'yes' }, { predictiveRouting: false, adaptiveContext: 1 },
      { maxConcurrentPerNode: 0 }, { fallbackToAuto: 'false' }, { inferenceTimeout: -1 },
      { maxConcurrentPerNode: 8, OLLAMA_CLOUD_API_KEY: 'example' }, { discoveryInterval: 2 ** 31 },
    ]) {
      expect((await patch(input)).status).toBe(400)
    }
    const response = await fetch(url, { headers: { cookie } })
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect((await response.json()).values.maxConcurrentPerNode).toBe(3)
    expect(application.managers.load.getMaxConcurrentPerNode()).toBe(3)
  })

  it('applies edits live, reloads overrides at startup, and restores defaults', async () => {
    const edits = {
      autoDiscover: false, networkScanInterval: 7000, maxConcurrentPerNode: 1, inferenceTimeout: 0,
      adaptiveReasoning: true, predictiveRouting: true, adaptiveContext: true, decisionTimeout: 350,
    }
    const { load, discovery } = application.managers
    load.incrementLoad('node')
    const response = await patch(edits)
    expect(response.status).toBe(200)
    const { defaults } = await response.json()
    expect(discovery.networkScanInterval).toBe(7000)
    expect(load.getCurrentLoad('node')).toBe(1)
    expect(load.isAtCapacity('node')).toBe(true)
    await stop()
    await start()
    const saved = await fetch(url, { headers: { cookie } })
    expect((await saved.json()).values).toMatchObject(edits)
    expect(application.managers.load.getMaxConcurrentPerNode()).toBe(1)
    expect((await patch(defaults)).status).toBe(200)
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toEqual({})
  })

  it('applies settings while background work is waiting for capacity', async () => {
    const { load, discovery } = application.managers
    load.setMaxConcurrentPerNode(1)
    load.incrementLoad('node')
    let started = false
    const queued = load.useSpareCapacity('node', AbortSignal.timeout(5000), async () => { started = true })
    const edits = { maxConcurrentPerNode: 2, networkScanInterval: 7000 }
    const response = await patch(edits)
    await queued
    expect(response.status).toBe(200)
    expect(started).toBe(true)
    expect(discovery.networkScanInterval).toBe(7000)
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toMatchObject(edits)
  })

  it('retains the running configuration when a save fails', async () => {
    // Replace the parent directory with a file so a write fails even when tests run as root.
    rmSync(directory, { recursive: true })
    writeFileSync(directory, '')
    expect((await patch({ maxConcurrentPerNode: 7 })).status).toBe(500)
    expect(application.managers.load.getMaxConcurrentPerNode()).toBe(3)
  })
})
