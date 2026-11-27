// Devnet-only tooling (GPL-3.0-or-later). Node 24 ships JSON.rawJSON; the ES2022 lib does not declare it.
interface JSON {
  rawJSON(text: string): unknown;
}
