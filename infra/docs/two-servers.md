# Two servers and a key on paper: network layout

Production layout of the 2-of-3 custody (`signer/README.md`, "Two machines and an offline recovery
key"). Machine **A** faces the Internet. Machine **B** has no public port at all and is reachable only
from A through a WireGuard tunnel. Key **C** is on paper and runs nowhere. Addresses and ports below are
examples; nothing in the code depends on them.

This layout has not been deployed by the authors: no WireGuard tunnel and no firewall rule below was
ever applied or tested. What was exercised is the devnet's default topology on one PC
(`infra/docker-compose.devnet.yml`): machine B's containers publish no port and are reached only by
machine A inside ONE shared compose network, on which both also use the same regtest node and the same
Anvil. So the devnet shows the protocol side (B answers only through A, signed), not the network
separation and not B's independent view of the chains.

## Addresses

| | Machine A | Machine B |
|---|---|---|
| Public address | yes | none needed (outbound only); if it has one, every inbound port is closed |
| WireGuard interface `wg0` | `10.77.0.1/30` | `10.77.0.2/30` |
| WireGuard endpoint | listens on UDP 51820 | dials A (`Endpoint = <A>:51820`, `PersistentKeepalive = 25`); listens nowhere |
| `PEERS` of the signer | `<B address>@http://10.77.0.2:7100` | `<A address>@http://10.77.0.1:7100` |
| `OFFLINE_SIGNERS` | `<C address>` | `<C address>` |

B dials out, so B needs no open inbound port even for the tunnel. A's tunnel peer entry for B has
`AllowedIPs = 10.77.0.2/32`, B's entry for A has `AllowedIPs = 10.77.0.1/32`: nothing else is routed.

## Ports that exist

| Port | Machine | Bound to | Reachable from | What |
|---|---|---|---|---|
| 443/tcp | A | public | everyone | reverse proxy for the signer's public read API (`/v1/...`, `/health`) and, if hosted here, the web app. The proxy must NOT forward `/peer/` |
| 51820/udp | A | public | B (ideally only B's address) | WireGuard |
| 7100/tcp | A | `10.77.0.1` and loopback | B through the tunnel; the local proxy | signer A: peer endpoint `/peer/v1/...` and public API |
| 7100/tcp | B | `10.77.0.2` only | A through the tunnel | signer B: peer endpoint. Its public API paths answer here too, but only A can reach them |
| 7400/tcp | A, B | loopback or the container network | the local signer only | vault daemon (holds the key share). Never published, never routed |
| 18081/tcp | A, B | loopback or the container network | the local signer and vault daemon | each machine's own `monerod` RPC (restricted or local) |
| 18080/tcp | A, B | outbound; inbound optional | Monero network | `monerod` p2p. B can run outbound-only (`--hide-my-port`, no inbound) |
| EVM RPC | A, B | outbound | each machine's own provider or node | B should not use A as its EVM or Monero node: B's checks are only its own if its view of both chains is its own |

One signer process serves both the peer protocol and the public API on `API_PORT`. On B set
`API_HOST=10.77.0.2`. On A set `API_HOST=0.0.0.0` only if the host firewall restricts 7100 as below;
otherwise bind it to the tunnel address and let the proxy reach it there.

## Firewall rules

Default policy on both machines: drop inbound, allow established, allow outbound.

Machine A (nftables, `inet filter input`):

```
iif "lo" accept
ct state established,related accept
tcp dport 443 accept
udp dport 51820 ip saddr <B public address, if fixed> accept     # else: udp dport 51820 accept
iifname "wg0" ip saddr 10.77.0.2 tcp dport 7100 accept
# ssh for the operator, from the operator's address only
drop
```

Machine B:

```
iif "lo" accept
ct state established,related accept
iifname "wg0" ip saddr 10.77.0.1 tcp dport 7100 accept
# operator access: console or a second WireGuard peer of the operator; no public ssh
drop
```

Docker publishes ports past a host firewall unless told otherwise: publish nothing on B (no `ports:`),
and on A publish 7100 on the tunnel address or loopback only (`"10.77.0.1:7100:7100"`).

## What the tunnel adds and what it does not

Peer traffic is already authenticated and encrypted end to end by the signers themselves: every request
is signed with the sender's signer key, accepted only from the configured peer that is also in the
bridge's signer set, inside a 60 s window, with a nonce that is accepted once, and its body and the
answer are sealed with a key derived from the two signer keys (ECDH on secp256k1, HKDF-SHA256,
XChaCha20-Poly1305). `signer/src/peer/`.

The tunnel is therefore not what protects the messages. It is what keeps B's port away from everybody
but A: nobody else can probe the HTTP server, send it oversized bodies, or learn that it exists.

**mTLS was not added.** It would authenticate the same two parties a second time with a second set of
keys to manage and rotate, and it would not hide B. Two things the sealing does not give and mTLS would
not either: forward secrecy (the pairwise key is static; someone who records the traffic and later
obtains ONE of the two signer keys can read the recorded peer bodies; WireGuard, which has forward
secrecy, covers this on the wire between A and B) and traffic-analysis resistance. One thing to know:
`GET /peer/v1/pubkey` is answered without authentication; the key it returns is only used if it hashes
to the configured address.

## What B must not depend on

- A's nodes. B runs its own `monerod` and has its own EVM endpoint.
- A's clock. Leaders are chosen by time; run NTP on both (`LEADER_SKEW_SECONDS`).
- A for its answers to users: A hands on B's signed answers (`GET /v1/signed/...`) and cannot alter them.

## Recovery access

The operator restores key C on a machine he controls for that hour (the surviving server, or a laptop
joined to the tunnel as a third peer): a fresh vault daemon with its data on tmpfs, never a published
port. `signer/RUNBOOK.md`, section 9.
