# Running a Frobenius v3 node

This guide is for experimental protocol v3. There is no official public v3 genesis
or bootstrap peer list yet; see [Networks](NETWORKS.md). The currently released
Mac app and the older friends service do not use these endpoints.

An **observer** independently verifies the chain and serves the wallet API. A
**validator** also proposes and votes. Anyone can run an observer. Becoming a
validator currently requires approval from a quorum of existing validators;
owning Beans or starting a node does not grant voting rights. Votes have equal
weight per validator. Bonding, delegation, unbonding, and slashing are not implemented.

## Install and verify the source

Use Node.js 22.22.0 or newer, with support for `node:sqlite`.

```bash
git clone https://github.com/jsymons3/Frobenius.git
cd Frobenius
npm ci --ignore-scripts
npm test
node bin/frob.mjs help
```

For a shared network, all operators should agree on an exact reviewed commit or
release, the same genesis file, and its chain ID before starting. A repository's
default branch is not an automatic upgrade channel.

## Four-validator development network on one computer

These commands create a disposable local network. Four keys on one computer are
one operator and one failure domain; this is a development fixture, not a
decentralized deployment. Run commands from the repository root. `.local/` is
ignored by Git, but its contents still need protection and backups if retained.

Generate new local development keys and a genesis:

```bash
umask 077
mkdir -p .local/keys
for i in 1 2 3 4; do
  node bin/frob.mjs keygen --out ".local/keys/v${i}.json"
done
node bin/frob.mjs genesis --name local-dev --out .local/genesis.json \
  --validator .local/keys/v1.json --validator .local/keys/v2.json \
  --validator .local/keys/v3.json --validator .local/keys/v4.json
```

Key files contain plaintext private seeds. The genesis contains only public keys,
addresses, and network rules. This example has no initial allocation: validators
earn block rewards after blocks start. It does not apply a founder allocation.
The CLI refuses to overwrite existing key and genesis files.

Open four terminals in the repository root and run one command in each:

```bash
# Terminal 1
node bin/frob.mjs node --genesis .local/genesis.json --data .local/v1-data \
  --port 8800 --public-url http://127.0.0.1:8800 \
  --peer http://127.0.0.1:8801 --validator-key .local/keys/v1.json

# Terminal 2
node bin/frob.mjs node --genesis .local/genesis.json --data .local/v2-data \
  --port 8801 --public-url http://127.0.0.1:8801 \
  --peer http://127.0.0.1:8800 --validator-key .local/keys/v2.json

# Terminal 3
node bin/frob.mjs node --genesis .local/genesis.json --data .local/v3-data \
  --port 8802 --public-url http://127.0.0.1:8802 \
  --peer http://127.0.0.1:8800 --validator-key .local/keys/v3.json

# Terminal 4
node bin/frob.mjs node --genesis .local/genesis.json --data .local/v4-data \
  --port 8803 --public-url http://127.0.0.1:8803 \
  --peer http://127.0.0.1:8800 --validator-key .local/keys/v4.json
```

The default bind address is `127.0.0.1`. A four-validator set needs three votes to
commit a block. With sufficient connectivity and responsive validators, the
height begins increasing. Check from another terminal:

```bash
node bin/frob.mjs info --node http://127.0.0.1:8800
node bin/frob.mjs validators --node http://127.0.0.1:8800
node bin/frob.mjs balance --wallet .local/keys/v1.json --node http://127.0.0.1:8800
curl --fail http://127.0.0.1:8800/healthz
```

Start an observer in another terminal by omitting the validator key:

```bash
node bin/frob.mjs node --genesis .local/genesis.json --data .local/observer-data \
  --port 8810 --peer http://127.0.0.1:8800
```

Stop each process with Ctrl-C. Restart with the same key, genesis, and data
directory; do not generate replacement keys for an ordinary restart.

## One-validator network with `--init`

The quickest way to start a network is a single validator that creates its own
key and genesis the first time it runs:

```bash
node bin/frob.mjs node --init my-net --data .local/solo-data --port 8800 \
  --init-alloc beans1...:60000000 --init-block-time 30 --init-reward 12
```

The first start writes `validator.json` (the validator's private seed) and
`genesis.json` into the data directory and prints a `network-created` line with
the chain ID. Every later start reuses both files; the `--init` options are then
ignored, because a genesis cannot change. `--init-alloc` gives an address its
starting balance and may be repeated. The same settings can come from
`FROBENIUS_INIT_NETWORK`, `FROBENIUS_INIT_ALLOC` (comma-separated),
`FROBENIUS_INIT_BLOCK_TIME`, and `FROBENIUS_INIT_REWARD`, which suits a
container: the key is generated on the service's own disk and never has to be
typed, copied, or stored in a configuration panel.

Know what this is before relying on it:

- One validator is one operator and one point of failure. If it stops, the
  network stops; if its data directory is lost, the network cannot continue.
  Back up `validator.json` and `genesis.json` somewhere private.
- Block rewards accrue to the validator's address. Whoever can read
  `validator.json` controls those Beans.
- A validator produces a block every interval even with no transfers. Over a
  50-block run at one validator the database grew by roughly 10 KB per block
  before certificate pruning, so a 5-second interval fills a small disk within
  weeks. Choose a longer interval for a small hosted network and scale the
  reward to keep the issuance rate you intend.
- Other people join with the [wallet app](APP.md) or an observer: give them the
  node's public address and the chain ID. `GET /api/genesis` serves the genesis.
  Each connected observer holds a long-poll request open, and the listener
  serves at most 64 requests at once, so one node supports a few dozen observers.
- Add validators later with the admission process below.

## Separate operators and internet connections

Each operator should create and retain their own key. To share a public validator
record, export only the address and public key:

```bash
node --input-type=module -e '
  import { readFileSync, writeFileSync } from "node:fs";
  const { address, publicKey } = JSON.parse(readFileSync(".local/keys/v1.json", "utf8"));
  writeFileSync(".local/v1-public.json", JSON.stringify({ address, publicKey }, null, 2) + "\n");
'
```

The `genesis --validator` and `validators new --validator` options accept these
public records. Share public records, never the source key files. One coordinator
creates genesis from the agreed records and shares that exact file with everyone.
Creating separate genesis files with the same name produces different chains.

Use reachable HTTP(S) peer origins with `--peer`, and advertise a reachable origin
with `--public-url` when accepting connections. Public deployments should put TLS
and resource controls in front of the node. For a local reverse proxy, the node
can keep its loopback bind address; `--host 0.0.0.0` exposes the listener on all
interfaces. A NATed node can push and long-poll outbound peers without advertising
a public URL. Configure several independently operated peers for resilience.

The service has no built-in API authentication or private-key RPC. Its wallet and
peer endpoints share a listener. Transfers and validator updates require their
protocol signatures. The node limits what each client address and each validator
can make it do ([node policy](SPEC.md#11-node-policy-not-consensus)), which stops a
single source from exhausting it but is not adequate public-service abuse
protection by itself. Review [known gaps](SPEC.md#15-known-gaps-before-a-mainnet)
before exposing an instance.

Behind a reverse proxy or tunnel that you run, every request reaches the node from
the proxy's address, so all clients would share one budget and one abusive client
could have everyone refused. Start the node with `--trust-proxy` (or
`FROBENIUS_TRUST_PROXY=1`) to apply the limits to the last address in
`X-Forwarded-For`, which the proxy appends. Use it only when the node's port is
reachable through that proxy alone; a client that can connect directly could
otherwise claim any address.

## Sending a transfer

```bash
node bin/frob.mjs send --wallet .local/keys/v1.json --to beans1... --amount 10 \
  --genesis .local/genesis.json --node http://127.0.0.1:8800
```

`send` prints the network, sender, recipient, amount, fee, and total, then asks
before it signs. The node supplies the nonce and its minimum fee, but it is not
trusted to choose what you sign:

- The fee is the node's minimum only up to `--max-fee` (default 0.01 Bean). Above
  that the wallet stops unless you pass `--fee` or raise `--max-fee` yourself.
- `--genesis FILE`, `--chain-id ID`, or `FROBENIUS_CHAIN_ID` pins the network. If
  the node reports a different one, nothing is signed. Without a pin the wallet
  shows the network the node reported and marks it as not pinned.
- `--yes` skips the question, for scripts. It requires a pinned network.

Reach a node on another machine over HTTPS. Over plain HTTP, anyone on the path
can change what the node appears to say; the wallet warns when it sees this.

## Observer container

The image contains executable source and pinned dependencies. It builds without a
genesis or wallet; select the network when starting the container. From the
repository root, build the image and create persistent observer storage:

```bash
docker build --tag frobenius:0.4.0-alpha.1 .
docker volume create frobenius-observer-data
```

After placing the agreed public genesis at `.local/genesis.json`, replace the
example peer below with an actual reachable **v3 peer on that same network**:

```bash
docker run --rm --name frobenius-observer \
  --publish 127.0.0.1:8810:8800 \
  --mount "type=bind,src=$(pwd)/.local/genesis.json,dst=/etc/frobenius/genesis.json,readonly" \
  --mount type=volume,src=frobenius-observer-data,dst=/var/data/frobenius \
  --env FROBENIUS_PEERS=https://your-v3-peer.example \
  frobenius:0.4.0-alpha.1
```

The placeholder is not a live service. A container's `127.0.0.1` refers to the
container itself; use a host or container-network address reachable from Docker
when connecting to a local development peer. This command exposes the observer
API only on the host's loopback port 8810 and supplies no validator key. Stop it
with `docker stop frobenius-observer`; the named data volume remains for restart.
Use a distinct volume for a different network.

The default genesis path is `/etc/frobenius/genesis.json`, mounted read-only above.
The process prepares its data directory as root, then drops to UID 1000 before
opening the database. Do not bake a private key into an image or reuse an active
validator's key and data in this observer container.

## Adding or removing validators

A validator update replaces the **entire** set, with 1–100 entries. Preserve every
validator that should remain. Draft it using public records and the target node's
current sequence:

```bash
node bin/frob.mjs validators new --node http://127.0.0.1:8800 \
  --out .local/update.json \
  --validator .local/v1-public.json --validator .local/v2-public.json \
  --validator .local/v3-public.json --validator .local/v4-public.json \
  --validator .local/v5-public.json
```

The example requires all five public files to have been exported by their owners.
Each current validator independently checks the chain ID, sequence, and complete
replacement list before signing the same update file offline:

```bash
node bin/frob.mjs validators sign --wallet .local/keys/v1.json --file .local/update.json
```

Collect distinct approvals from more than two thirds of the current set (three
of four), then submit to an active validator:

```bash
node bin/frob.mjs validators submit --file .local/update.json --node http://127.0.0.1:8800
```

Submission is pending until included in a committed block. The replacement set
applies from the following block. Verify `/api/validators` afterward. A newly
configured key runs as an observer until admitted; it should be synchronized and
ready before admission. This process does not create or lock a stake.

## Persistence, monitoring, and recovery

The data directory holds `chain.sqlite`, SQLite journal files, indexes, and the
validator's consensus recovery record. Use persistent storage. Keep the exact
genesis and a protected key backup separately. For a simple consistent database
backup, stop the node cleanly and copy the entire data directory.

Run only **one live signer per validator key**. Separate copies of a database do
not coordinate signing. Do not start a failover copy until the previous process
is certainly stopped. Do not delete the consensus record, restore a stale
validator backup, or start a validator on a fresh database as an improvised
recovery: these can discard locks and earlier votes. If state is lost or uncertain,
stop signing, preserve evidence, and arrange a reviewed recovery or key
replacement with the other validators. An observer can be rebuilt from genesis
and peers without signing.

`GET /healthz` reports that the process is running and its current height. It does
not prove that the network is progressing. Monitor height and tip timestamp over
time, peer connectivity, disk usage, consensus rounds, and agreement with an
independent observer. `GET /api/info` supplies these protocol and consensus fields.

Startup verifies stored blocks by default. `--fast-start` skips earlier signature
and certificate verification and should not be used to validate an untrusted
database. Older stores with already-pruned certificates may need missing proofs
from an archive; the current retention policy cannot recreate deleted signatures.

Coordinate upgrades across operators. Stop, back up, install the agreed source,
run tests, and restart with the same data and identity. Upgrade validators in a
sequence that keeps a quorum online when versions are compatible. Changes to
consensus rules require a separately specified coordinated activation or a new
network; the software does not implement an automatic staking transition.
