// Devnet-only tooling (GPL-3.0-or-later). Never part of the product; refuses to run outside the devnet.

/** An error that maps to an HTTP status. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
