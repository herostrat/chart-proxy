# Data Proxy Plugin

SignalK plugin that proxies tileserver charts as chart resources.

## Development

```bash
npm install
npm run build       # compile TypeScript
npm run watch       # continuous build
npm run typecheck   # type checking without emit
npm run lint        # lint source files
npm run lint:fix    # auto-fix lint issues
```

## Configuration

Configure in SignalK admin UI:
- **Tileserver URL**: base URL of your tileserver (default: `http://localhost:8081`)
- **Tileserver Internal URL**: optional override for Docker internal access
- **Refresh interval**: seconds between tileserver polls (default: 15)
