import fs from 'fs'
import path from 'path'
import http from 'http'
import https from 'https'

const PLUGIN_ID = 'data-proxy'
const DEFAULT_TILESERVER_URL = 'http://localhost:8081'
const DEFAULT_REFRESH_SECONDS = 15

interface PluginConfig {
  tileserverUrl?: string
  tileserverInternalUrl?: string
  refreshSeconds?: number
}

interface ChartResource {
  identifier: string
  name: string
  description: string | null
  type: string
  url: string
  timestamp: string
  $source: string
}

interface TileserverSource {
  id?: string
  name?: string
  description?: string
}

interface SignalKApp {
  config?: {
    configPath?: string
  }
  registerResourceProvider: (provider: ResourceProvider) => void
}

interface ResourceProvider {
  type: string
  methods: {
    listResources: () => Promise<Record<string, ChartResource>>
    getResource: (id: string) => Promise<ChartResource>
    setResource: () => void
    deleteResource: () => void
  }
}

const loadConfig = (app: SignalKApp): PluginConfig => {
  const configPath =
    app?.config?.configPath
      ? path.join(app.config.configPath, 'plugin-config-data', PLUGIN_ID, 'config.json')
      : null

  if (!configPath) {
    return {}
  }

  try {
    const raw = fs.readFileSync(configPath, 'utf-8')
    return JSON.parse(raw)
  } catch (_err) {
    return {}
  }
}

const isDockerEnv = (): boolean => {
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

const resolveInternalUrl = (baseUrl: string, overrideUrl?: string): string => {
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

const fetchJson = (url: string): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const client = url.startsWith('https://') ? https : http
    const req = client.get(url, (res) => {
      if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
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

const normalizeSources = (payload: unknown): TileserverSource[] => {
  if (!payload) {
    return []
  }

  if (Array.isArray(payload)) {
    return payload
  }

  if (typeof payload === 'object' && payload !== null) {
    const obj = payload as Record<string, unknown>
    
    if (Array.isArray(obj.sources)) {
      return obj.sources
    }

    if (obj.sources && typeof obj.sources === 'object') {
      return Object.values(obj.sources as Record<string, TileserverSource>)
    }

    return Object.values(obj) as TileserverSource[]
  }

  return []
}

export = function (app: SignalKApp) {
  let chartCache: Record<string, ChartResource> = {}
  let refreshTimer: NodeJS.Timeout | null = null

  const buildCacheFromTileserver = async () => {
    const config = loadConfig(app)
    const baseUrl = config.tileserverUrl || DEFAULT_TILESERVER_URL
    const internalUrl = resolveInternalUrl(baseUrl, config.tileserverInternalUrl)
    const dataUrl = `${internalUrl.replace(/\/$/, '')}/data.json`
    const payload = await fetchJson(dataUrl)
    const sources = normalizeSources(payload)

    const nextCache: Record<string, ChartResource> = {}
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
      properties: {
        tileserverUrl: {
          type: 'string',
          title: 'Tileserver URL',
          description: 'Base URL of the tileserver (e.g., http://localhost:8081)',
          default: DEFAULT_TILESERVER_URL
        },
        tileserverInternalUrl: {
          type: 'string',
          title: 'Tileserver Internal URL (optional)',
          description: 'Override for internal Docker network access'
        },
        refreshSeconds: {
          type: 'number',
          title: 'Refresh interval (seconds)',
          description: 'How often to poll the tileserver for chart updates',
          default: DEFAULT_REFRESH_SECONDS
        }
      }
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
          getResource: async (id: string) => {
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
