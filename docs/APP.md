# The Frobenius app: a wallet and a node in one

`frob app` runs a wallet for sending and receiving Beans together with its own
node, and shows both in your browser. It is experimental software for protocol
v3 test networks. It has not had an independent security audit; do not treat
Beans held in it as money.

The app works on macOS, Windows, and Linux with Node.js 22.22.0 or newer. It is
not the earlier native Mac wallet, which speaks the older friends-service
protocol and cannot join a v3 network.

## Start it

```sh
git clone https://github.com/jsymons3/Frobenius.git
cd Frobenius
npm ci --ignore-scripts
node bin/frob.mjs app --join https://NODE-ADDRESS --chain-id NETWORK-ID
```

The app prints a link and opens it in your browser. Leave the terminal window
open: closing it, or pressing Ctrl-C, stops the wallet and the node. Start it
again with `node bin/frob.mjs app`; it remembers the wallet and the network.

`--join` and `--chain-id` come from whoever runs the network. With both, the app
joins that exact network. With only `--join`, the app shows what the node reports
and asks you to confirm the network ID before joining. With neither, the app
asks for a node address on its first screen.

On a Mac, the [packaged app](MAC-APP.md) does the same without a terminal.

## What it does

- **Wallet.** Create a wallet or restore one from its recovery key. Send Beans
  after reviewing the recipient, amount, fee, and total; copy your address to
  receive them; see confirmed and pending activity.
- **Node.** While the app is open it runs an observer node: it downloads every
  block, verifies the validator signatures itself, and relays transfers. The
  balance shown comes from the chain this computer verified, not from another
  server's answer.
- **Validator, optionally.** The Node tab copies a validator request (your
  address and public key) to send to the network's current validators. Once a
  quorum of them has admitted the wallet (see
  [the operator guide](OPERATORS.md#adding-or-removing-validators)) and you turn
  validating on, the app's node proposes and votes with the wallet's key and
  earns block rewards.

## What it keeps, and where

Everything lives in one directory: `~/.frobenius` by default, or `--data DIR`,
or `$FROBENIUS_APP_DIR`.

| File | Contents |
| --- | --- |
| `wallet.vault` | Your address and public key in the clear; the seed encrypted with AES-256-GCM under a key derived from your password with scrypt |
| `network.json` | The public genesis of the network you joined and the node addresses to connect to |
| `chains/` | The verified chain database for each network |
| `session.json` | The link of the running app; removed when it stops |

**The recovery key is the wallet.** It is shown once when the wallet is created
and again under Node → Show recovery key. Anyone who has it can spend the
wallet's Beans; without it and without `wallet.vault` plus its password, nobody
can restore them. The password only protects the copy on this computer.

## How the page is protected

The wallet page is served only on `127.0.0.1`. The link the app prints carries
a random session key; opening it sets a cookie that every request must carry.
The server refuses requests addressed to any other host name and refuses
state-changing requests from any other origin, so a website open in the same
browser cannot reach the wallet. The page loads nothing from the network.

The wallet locks after 15 minutes without use, and sending needs it unlocked.
Anyone who can read the app's terminal output or `session.json`, or who uses
this computer's browser while the wallet is unlocked, can use the wallet. Other
programs running under your account are not kept out: this is a local app, not
a hardware wallet.

A transfer is signed only for the network the app joined, only with the fee you
reviewed, and never above the wallet's fee limit (0.01 Bean) however much a node
asks for.

## Validating from the app

Validators have equal votes, and a block needs more than two thirds of them.
Read this before turning validating on:

- **One computer per wallet.** Never validate with the same wallet in two
  places at once, including a copy of the data directory on another computer.
  Two signers with one key can vote for conflicting blocks.
- **Stay online.** A validator that is asleep or offline still counts toward
  the total. Too many absent validators stop the network until they return.
- **Do not restore old data.** If the data directory is lost or rolled back
  while this wallet is an active validator, do not simply start again: ask the
  other validators to remove the wallet from the set first.

Validating keeps the key in the app's memory for as long as the app runs, even
after the wallet page locks. After a restart it resumes once you unlock.

## Limits

- The app's node makes outgoing connections only. To serve other people's
  nodes, run `frob node` with a public address as described in the
  [operator guide](OPERATORS.md).
- One wallet per data directory. Use `--data` for another.
- There is no address book, no QR code, and no hardware-key support.
- Joining through a node that is not reached over https lets anyone on the
  connection alter what it reports. The app warns before joining; the network
  ID you confirm is what protects you.
