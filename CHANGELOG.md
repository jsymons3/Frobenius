# Changelog

## Unreleased

Wallet app and one-command networks. No change to block or transaction validity,
signed payloads, or stored chain data.

- **Wallet app.** `frob app` serves a wallet page to this computer only and runs
  an observer node in the same process: create or restore a wallet, send after
  reviewing the fee and total, receive, see activity, watch the node, and
  optionally validate with the wallet's key. The seed is stored encrypted
  (scrypt, AES-256-GCM); the page needs the session link the app prints and
  refuses other hosts and origins. See [docs/APP.md](docs/APP.md).
- **`frob node --init NAME`.** Starts a one-validator network whose key and
  genesis are created in the data directory on the first run and reused after,
  with `--init-alloc`, `--init-block-time`, and `--init-reward` (or the matching
  `FROBENIUS_INIT_*` variables).
- The publication allowlist admits `src/ui/*.html` for the app's page.
- **Mac app.** `packaging/mac/` builds `Frobenius.app` and a `.dmg`: a small
  launcher, the official Node.js program (checked against pinned SHA-256 values),
  and the committed source with its locked dependencies. A `Mac app` workflow
  builds and checks it on GitHub and signs and notarizes it when the repository
  has the certificate secrets; it never publishes a release. `frob app
  --stdin-stop` stops the wallet and node when the program that started them
  goes away. See [docs/MAC-APP.md](docs/MAC-APP.md).

Security hardening. None of these change block or transaction validity, signed
payloads, or stored data, so patched and unpatched nodes interoperate.

- **Wallet.** `frob send` no longer signs whatever fee and network the node
  reports. It caps a node-suggested fee (`--max-fee`, default 0.01 Bean), checks
  the network against `--genesis`, `--chain-id`, or `FROBENIUS_CHAIN_ID`, shows the
  transfer, and asks before signing. `--yes` skips the question and requires a
  pinned network. Previously a dishonest or impersonated node could have a wallet
  sign away its balance as a fee, or sign a transfer for another network.
- **Per-address limits.** The HTTP listener budgets each client address, charging
  most for input no honest client sends (bad signatures, malformed messages), and
  answers `429` with `Retry-After` to a client in debt. `--trust-proxy` applies the
  limits to the client address a reverse proxy reports.
- **Per-validator limits.** A node keeps a validator's messages for only its 2
  newest rounds ahead, reports only the first equivocation per round and type,
  stops validating and storing every conflicting proposal block, limits how fast a
  validator can introduce messages, and bounds each validator's share of the relay
  buffer. Previously one validator could make every node store, validate, and
  relay messages without limit.
- A message the engine already holds is no longer stored and relayed again after
  it leaves the relay buffer.

## 0.4.0-alpha.1

Initial standalone experimental source release, extracted from the corrected
`frobenius-node` source in `jsymons3/frobenius-network` at commit
`ea582c0f86d6e0130418c7de06d22010052079cc`.

- Permissioned BFT node, observer mode, command-line wallet, ML-DSA-65 signatures,
  SQLite persistence, transaction pool, peer synchronization, and protocol vectors.
- Bind proposal validation to its actual body and revalidate at commit time.
- Preserve and recover the quorum prevotes supporting validator locks.
- Bound synchronization responses, retain usable certificate checkpoints, and
  preserve validator-transition evidence.
- Support the full 100-validator approval payload limit.
- Correct buffered proposal handling and add regression coverage.
- Separate public source from application and deployment repositories; add
  publication checks, CI, operator documentation, and a staged staking roadmap.
- Build the Docker image without a genesis file; supply the chosen network's
  public genesis through a read-only runtime mount.

This release does not launch a network, implement staking or slashing, migrate the
existing friends testnet, or update the Mac app. No official v3 genesis or mainnet
configuration is included. The intended 60% founder allocation is a launch policy
to be made explicit in a future genesis, not an allocation created by this release.
