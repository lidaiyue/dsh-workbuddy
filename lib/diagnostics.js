import { Buffer } from 'node:buffer'

import { applyTrustDecision } from './request-trust.js'

const STATUS_PATH = '/plugins/dsh-workbuddy/status'

function wantsRefresh(req) {
  return String((req.headers && req.headers['x-dsh-workbuddy-refresh']) || '') === '1'
}

function json(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

export function createDiagnosticsHandler({ getStatus, refresh, ctx }) {
  return async (req, res) => {
    if (req.method !== 'GET') {
      json(res, 405, { error: 'method not allowed' })
      return
    }
    if (!applyTrustDecision(req, res, ctx, json)) return
    const forceRefresh = wantsRefresh(req)
    if (forceRefresh) {
      try {
        await refresh()
      } catch {
        json(res, 500, { error: 'refresh-failed' })
        return
      }
    }
    json(res, 200, getStatus())
  }
}

export { STATUS_PATH, wantsRefresh }
