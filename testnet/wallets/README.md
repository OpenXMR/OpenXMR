# testnet/wallets (local only)

This folder holds the **testnet-only** keys of one operator. Git ignores everything in it except this file:
key files, address lists and the helper scripts stay on the operator's PC.

What an operator keeps here:

| File | What it is |
|---|---|
| `generate.sh` | makes one fresh key per role (`deployer`, `signer-a`, `signer-b`, `signer-c`, `keeper`, `treasury`, `guardian`, `test-user`), each in its own `<role>.key` file |
| `<role>.key` | one private key (0x + 64 hex characters), read by `infra/docker-compose.testnet.yml` as a `*_FILE` |
| `addresses.json`, `addresses.js` | public addresses and target balances only; never a private key |
| `fund-roles.sh` | sends test ETH from the deployer to the roles that pay gas |
| `faucets.html` | a local page: addresses with copy buttons, live balances, faucet links |

Rules:

- These keys are for public test networks only. Never send real funds to them and never reuse them on mainnet.
- `signer-c.key` is the key of the temporary ceremony machine. The third bridge signer is the address that comes
  from the 24-word recovery phrase, which is written on paper and is in no file.
- Nothing in this folder is committed. If `git status` ever shows a file from here other than this one, stop.
