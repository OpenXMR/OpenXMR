import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { PRODUCT_NAME } from './constants'
import { loadConfig } from './config/load'
import { ConfigError } from './config/schema'
import { setLogRange } from './chain/read'
import { applyTheme, readTheme } from './ui/theme'
import './styles/app.css'

applyTheme(readTheme())
document.title = PRODUCT_NAME

function ConfigErrorPage({ problems }: { problems: readonly string[] }) {
  return (
    <main className="fatal" role="alert">
      <h1>{PRODUCT_NAME} cannot start</h1>
      <p>The configuration file <code>/config.json</code> is missing or not valid. Nothing was loaded and no network request other than fetching that file was made.</p>
      <ul>
        {problems.map((problem) => (
          <li key={problem}>{problem}</li>
        ))}
      </ul>
      <p className="muted">An example is shipped as <code>config.example.json</code>. The deployment documentation explains how to provide the real file.</p>
    </main>
  )
}

const container = document.getElementById('root')
if (container === null) throw new Error('missing #root element')
const root = createRoot(container)

loadConfig().then(
  (config) => {
    setLogRange(config.chain)
    root.render(
      <StrictMode>
        <App config={config} />
      </StrictMode>,
    )
  },
  (error: unknown) =>
    root.render(<ConfigErrorPage problems={error instanceof ConfigError ? error.problems : [error instanceof Error ? error.message : String(error)]} />),
)
