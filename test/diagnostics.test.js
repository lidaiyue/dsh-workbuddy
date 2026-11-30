import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createDiagnosticsHandler } from '../lib/diagnostics.js'

function responseCapture() {
  return {
    headers: undefined,
    status: undefined,
    body: undefined,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
    },
    end(body) {
      this.body = JSON.parse(body)
    },
  }
}

function request({ method = 'GET', url = '/', host = '127.0.0.1:3080', origin, fetchSite, remoteAddress, headers = {} } = {}) {
  return {
    method,
    url,
    ...(remoteAddress === undefined ? {} : { socket: { remoteAddress } }),
    headers: {
      host,
      ...(origin === undefined ? {} : { origin }),
      ...(fetchSite === undefined ? {} : { 'sec-fetch-site': fetchSite }),
      ...headers,
    },
  }
}

test('diagnostics only serves loopback callers', async () => {
  const handler = createDiagnosticsHandler({ getStatus: () => ({ state: 'ok' }), refresh: async () => {} })
  const res = responseCapture()
  await handler(request({ host: 'dsh.example', origin: 'https://dsh.example' }), res)
  assert.equal(res.status, 403)
  assert.deepEqual(res.body, { error: 'request-not-trusted' })
})

test('diagnostics returns no-store status and optionally refreshes first', async () => {
  let refreshCount = 0
  const handler = createDiagnosticsHandler({
    getStatus: () => ({ provider: 'workbuddy', state: 'ok', modelCount: 2 }),
    refresh: async () => { refreshCount += 1 },
  })
  const res = responseCapture()
  await handler(request({
    url: '/plugins/dsh-workbuddy/status?refresh=1',
    origin: 'http://127.0.0.1:3080',
    headers: { 'x-dsh-workbuddy-refresh': '1' },
  }), res)
  assert.equal(refreshCount, 1)
  assert.equal(res.status, 200)
  assert.equal(res.headers['Cache-Control'], 'no-store')
  assert.deepEqual(res.body, { provider: 'workbuddy', state: 'ok', modelCount: 2 })
})

test('diagnostics rejects non-GET methods', async () => {
  const handler = createDiagnosticsHandler({ getStatus: () => ({}), refresh: async () => {} })
  const res = responseCapture()
  await handler(request({ method: 'POST' }), res)
  assert.equal(res.status, 405)
})

test('diagnostics rejects non-loopback remoteAddress and cross-site browser requests', async () => {
  const handler = createDiagnosticsHandler({ getStatus: () => ({ state: 'ok' }), refresh: async () => {} })
  const remoteRes = responseCapture()
  await handler(request({ host: 'localhost:3080', origin: 'http://localhost:3080', remoteAddress: '192.168.1.20' }), remoteRes)
  assert.equal(remoteRes.status, 403)

  const crossSiteRes = responseCapture()
  await handler(request({ host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', remoteAddress: '127.0.0.1', fetchSite: 'cross-site' }), crossSiteRes)
  assert.equal(crossSiteRes.status, 403)
})

test('diagnostics returns 500 cleanly if refresh throws', async () => {
  const handler = createDiagnosticsHandler({
    getStatus: () => ({ state: 'ok' }),
    refresh: async () => { throw new Error('boom') },
  })
  const res = responseCapture()
  await handler(request({
    url: '/plugins/dsh-workbuddy/status',
    origin: 'http://127.0.0.1:3080',
    remoteAddress: '::ffff:127.0.0.1',
    headers: { 'x-dsh-workbuddy-refresh': '1' },
  }), res)
  assert.equal(res.status, 500)
  assert.deepEqual(res.body, { error: 'refresh-failed' })
})

test('diagnostics ignores ?refresh=1 and requires the custom header', async () => {
  let refreshCount = 0
  const handler = createDiagnosticsHandler({
    getStatus: () => ({ state: 'ok' }),
    refresh: async () => { refreshCount += 1 },
  })
  const ignored = responseCapture()
  await handler(request({ url: '/plugins/dsh-workbuddy/status?refresh=1', origin: 'http://127.0.0.1:3080' }), ignored)
  assert.equal(refreshCount, 0)
  assert.equal(ignored.status, 200)
})

test('diagnostics allows an IPv6 loopback Host and Origin', async () => {
  const handler = createDiagnosticsHandler({ getStatus: () => ({ state: 'ok' }), refresh: async () => {} })
  const res = responseCapture()
  await handler(request({ host: '[::1]:3080', origin: 'http://[::1]:3080' }), res)
  assert.equal(res.status, 200)
})

test('diagnostics rejects a missing Origin on an otherwise loopback request', async () => {
  const handler = createDiagnosticsHandler({ getStatus: () => ({ state: 'ok' }), refresh: async () => {} })
  const res = responseCapture()
  await handler(request({ host: '127.0.0.1:3080' }), res)
  assert.equal(res.status, 403)
})
