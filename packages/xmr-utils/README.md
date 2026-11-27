# @xmrdex/xmr-utils

Monero address encoding, validation and subaddress derivation. ES module, TypeScript strict, Node 24
and browser bundles (no Node-only APIs in `src/`). Runtime dependencies: `@noble/curves` and
`@noble/hashes` only. Licence: GPL-3.0-or-later.

Use from another package with `"@xmrdex/xmr-utils": "file:../packages/xmr-utils"` after running
`npm install && npm run build` in this folder (the package exports `dist/`).

## API

Byte inputs (`BytesLike`) are a `Uint8Array` or a hex string, with or without `0x`, either case.
Outputs are `Uint8Array`; `toHex` / `fromHex` convert.

- `type Network = 'mainnet' | 'testnet' | 'stagenet'`. The local regtest network uses the mainnet format: pass `'mainnet'`.
- `decodeAddress(address)` -> `{ network, type: 'standard' | 'subaddress' | 'integrated', spendPub, viewPub, paymentId? }`. Throws on any problem.
- `encodeAddress({ network, type, spendPub, viewPub, paymentId? })` -> string. `paymentId` (8 bytes) is required for `integrated` and forbidden otherwise.
- `validateAddress(address, network)` -> `{ ok: true, type } | { ok: false, reason }`. Never throws. Reasons include `address is for testnet, expected mainnet`, `invalid checksum`, `unknown network prefix byte N`, base58 errors.
- `viewPubFromPriv(viewPriv)` -> 32-byte public key `viewPriv * G`.
- `deriveSubaddress({ spendPub, viewPriv, major, minor, network })` -> address string. Index (0, 0) returns the standard address (not a subaddress).
- `base58Encode(bytes)` / `base58Decode(string)`: Monero block-wise base58 (8 bytes -> 11 characters). Decoding rejects invalid characters, invalid block lengths and overflowing blocks.

Validation is strict. Every public key must be 32 bytes, a canonical encoding of a point on ed25519, in the
prime-order subgroup and not the identity (all keys of real wallets are). Private keys must be a canonical
little-endian scalar with `0 < s < l`. Indices must be integers in `0..4294967295`.

## Derivation (checked against the Monero source)

```
m = Hs("SubAddr\0" || viewPriv || major_le32 || minor_le32)     (Hs = Keccak-256 mod l, little-endian)
D = spendPub + m*G
C = viewPriv * D                      -> address (spend = D, view = C)
```

References (monero-project/monero): `src/cryptonote_config.h` (`HASH_KEY_SUBADDRESS = "SubAddr"`, hashed with its
terminating zero byte, and the address prefixes 18/19/42 mainnet, 53/54/63 testnet, 24/25/36 stagenet),
`src/device/device_default.cpp` (`get_subaddress_secret_key`, `get_subaddress_spend_public_key`, `get_subaddress`),
`src/cryptonote_basic/subaddress_index.h` (two uint32, major then minor). The address checksum is the first 4 bytes of
Keccak-256 (original Keccak, not SHA3-256) over prefix + payload.

## Security notes

- In this system the vault's private view key is public by design (anyone can derive deposit addresses and watch deposits). It is not a spend secret. The library never handles a spend key.
- The library logs nothing and does no I/O.
- A wrong address sends real money to nowhere: always check the result of `validateAddress` against the expected network before using an address, and treat any thrown error as "do not use".
- Key handling is not constant-time-hardened beyond what `@noble/curves` provides; do not use it for secret spend keys.

## Scripts

`npm run build` (to `dist/`), `npm run typecheck`, `npm test`.

## Regenerating the test vectors

`test/vectors/monero-0.18.5.4.json` comes from the real `monero-wallet-rpc` 0.18.5.4. It needs Docker and the
image `xmrdex/monero:0.18.5.4`:

```
node scripts/generate-vectors.mjs [--image xmrdex/monero:0.18.5.4] [--port 28100]
```

For mainnet, testnet and stagenet the script starts a temporary offline `monero-wallet-rpc` container
(`xmrutils-<network>`, bound to 127.0.0.1, ports `--port`, `--port`+1, `--port`+2), creates a random wallet,
creates subaddresses (0,1), (0,2), (0,1000), (1,0), (1,1), (5,7) and others, plus three integrated addresses,
writes the file and removes the container. The wallets are throwaway and the spend keys are not saved.
