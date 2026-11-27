import { ConfigError, parseConfig } from './schema'
import type { AppConfig } from './schema'

/** Fetches and validates `/config.json`. Throws {@link ConfigError} with readable problems. */
export async function loadConfig(url = '/config.json'): Promise<AppConfig> {
  let response: Response
  try {
    response = await fetch(url, { cache: 'no-store' })
  } catch (error) {
    throw new ConfigError([`could not fetch ${url}: ${error instanceof Error ? error.message : String(error)}`])
  }
  if (!response.ok) throw new ConfigError([`${url} returned HTTP ${response.status}`])
  let json: unknown
  try {
    json = await response.json()
  } catch {
    throw new ConfigError([`${url} is not valid JSON (a static server may be returning an HTML page instead)`])
  }
  return parseConfig(json)
}
