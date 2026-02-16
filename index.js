const fs = require('fs')
const path = require('path')
const http = require('http')
const https = require('https')

const PLUGIN_ID = 'data-proxy'

const DEFAULT_TILESERVER_URL = 'http://localhost:8081'

const loadConfig = (app) => {
  const configPath = app && app.config && app.config.configPath
    ? path.join(app.config.configPath, 'plugin-config-data', PLUGIN_ID, 'config.json')
    : null

  if (!configPath) {
    return { charts: [] }
  }

  try {
    const raw = fs.readFileSync(configPath, 'utf-8')
    return JSON.parse(raw)
  } catch (_err) {
    return { charts: [] }
  }
}

const isDockerEnv = () => {
  if (fs.existsSync('/.dockerenv')) {
    return true
  }

  try {
    const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf-8')
    return cgroup.includes('docker') || cgroup.includes('containerd')
  } catch (_err) {
    return false
  }
}

const resolveInternalUrl = (baseUrl, overrideUrl) => {
  if (overrideUrl) {
    return overrideUrl
  }

  if (!isDockerEnv()) {
    return baseUrl
  }

  const normalized = baseUrl.replace(/^http:\/\//, '').replace(/^https:\/\//, '')
  if (normalized.startsWith('localhost') || normalized.startsWith('127.0.0.1')) {
    const protocol = baseUrl.startsWith('https://') ? 'https' : 'http'
    const host = normalized.includes(':') ? normalized.split(':')[1] : ''
    const port = host ? `:${host}` : ''
    return `${protocol}://host.docker.internal${port}`
  }

  return baseUrl
}

const DEFAULT_REFRESH_SECONDS = 15

const fetchJson = (url) => new Promise((resolve, reject) => {
  const client = url.startsWith('https://') ? https : http
  const req = client.get(url, (res) => {
    if (res.statusCode < 200 || res.statusCode >= 300) {
      res.resume()
      reject(new Error(`HTTP ${res.statusCode}`))
      return
    }

    let data = ''
    res.setEncoding('utf-8')
    res.on('data', (chunk) => {
      data += chunk
    })
    res.on('end', () => {
      try {
        resolve(JSON.parse(data))
      } catch (err) {
        reject(err)
      }
    })
  })

  req.on('error', reject)
  req.setTimeout(5000, () => {
    req.destroy(new Error('Request timeout'))
  })
})

const normalizeSources = (payload) => {
  if (!payload) {
    return []
  }

  if (Array.isArray(payload)) {
    return payload
  }

  if (Array.isArray(payload.sources)) {
    return payload.sources
  }

  if (payload.sources && typeof payload.sources === 'object') {
    return Object.values(payload.sources)
  }

  if (typeof payload === 'object') {
    return Object.values(payload)
  }

  return []
}

module.exports = function (app) {
  let chartCache = {}

  let refreshTimer = null

  const buildCacheFromTileserver = async () => {
    const config = loadConfig(app)
    const baseUrl = config.tileserverUrl || DEFAULT_TILESERVER_URL
    const internalUrl = resolveInternalUrl(baseUrl, config.tileserverInternalUrl)
    const dataUrl = `${internalUrl.replace(/\/$/, '')}/data.json`
    const payload = await fetchJson(dataUrl)
    const sources = normalizeSources(payload)

    const nextCache = {}
    sources.forEach((source) => {
      if (!source || !source.id) {
        return
      }

      nextCache[source.id] = {
        identifier: source.id,
        name: source.name || source.id,
        description: source.description || null,
        type: 'tileJSON',
        url: `${baseUrl.replace(/\/$/, '')}/data/${source.id}.json`,
        timestamp: new Date().toISOString(),
        $source: PLUGIN_ID
      }
    })

    chartCache = nextCache
  }

  const refreshCache = async () => {
    try {
      await buildCacheFromTileserver()
    } catch (_err) {
      // Keep last known good cache if the tileserver is temporarily unavailable.
    }
  }

  const ensureCache = async () => {
    if (!Object.keys(chartCache).length) {
      await refreshCache()
    }
    return chartCache
  }

  return {
    id: PLUGIN_ID,
    name: 'Data proxy for tileserver',
    schema: () => ({
      type: 'object',
      properties: {}
    }),
    start: () => {
      refreshCache()
      const config = loadConfig(app)
      const refreshSeconds = Number(config.refreshSeconds) || DEFAULT_REFRESH_SECONDS
      refreshTimer = setInterval(refreshCache, refreshSeconds * 1000)
      app.registerResourceProvider({
        type: 'charts',
        methods: {
          listResources: () => ensureCache(),
          getResource: async (id) => {
            const cache = await ensureCache()
            if (cache[id]) {
              return cache[id]
            }
            throw new Error('Chart not found')
          },
          setResource: () => {
            throw new Error('Not implemented')
          },
          deleteResource: () => {
            throw new Error('Not implemented')
          }
        }
      })
    },
    stop: () => {
      if (refreshTimer) {
        clearInterval(refreshTimer)
        refreshTimer = null
      }
    }
  }
}
