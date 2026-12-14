# The Mac app

`Frobenius.app` is the [wallet app](APP.md) packaged so that it opens with a
double-click: no terminal and no separate Node.js install. It is the same
`frob app`, with the same wallet file, the same data directory (`~/.frobenius`),
and the same limits. It is experimental software without an independent security
audit.

It is not the earlier native Mac wallet, which speaks the older friends-service
protocol and cannot join a v3 network.

## What is inside

| Part | Where it comes from |
| --- | --- |
| `Contents/MacOS/Frobenius` | The launcher, built from `packaging/mac/main.swift`. It starts the wallet, shows a small window with Open Wallet and Quit, and stops the wallet when it quits. It holds no keys and makes no network connections. |
| `Contents/MacOS/node` | The official Node.js program for Apple silicon and Intel, downloaded from nodejs.org at build time and checked against SHA-256 values pinned in `packaging/mac/build.sh`. |
| `Contents/Resources/app` | The committed `bin/` and `src/` of this repository and the runtime dependencies exactly as `package-lock.json` pins them, installed with `npm ci --omit=dev --ignore-scripts`. |
| `Contents/Resources/network.json` | Only in a build made for one network: the public node address and network ID it joins on first start. |

Nothing is downloaded or updated when the app runs. There is no automatic
update: a new version is a new download.

## Using it

Open the `.dmg`, drag Frobenius to Applications, and open it. Your browser opens
the wallet. Keep Frobenius open while you use the wallet; it is your node. Quit
Frobenius (⌘Q, or the Quit button) to stop both. If the app is force-quit or
crashes, the wallet and node stop with it.

A build made without a network asks for a node address on its first screen. If
`frob app` is already running from a terminal with the same data directory, the
Mac app opens that wallet and exits.

## Building it

On a Mac with the Xcode command-line tools and Node.js 22.22.0 or newer:

```sh
npm ci --ignore-scripts
packaging/mac/build.sh
packaging/mac/check.sh
```

`build.sh` writes `dist/mac/Frobenius.app`, `dist/mac/Frobenius-VERSION.dmg`, and
`SHA256SUMS`. `check.sh` starts the built app with a throwaway data directory,
loads the wallet page, and confirms that the wallet and node stop both when the
app quits and when it is killed.

Without further settings the app is signed ad hoc. That build runs on the Mac
that made it, but Gatekeeper refuses it on other Macs. To make a build other
people can open, sign it with a Developer ID certificate and have Apple notarize
it:

```sh
MAC_SIGN_IDENTITY="Developer ID Application: YOUR NAME (TEAMID)" \
NOTARY_PROFILE=your-notarytool-profile \
packaging/mac/build.sh
```

`NOTARY_PROFILE` is a profile saved with `xcrun notarytool store-credentials`.
To make a build that joins one network on first start, also set `FROBENIUS_JOIN`
(an `https://` node address) and `FROBENIUS_CHAIN_ID`. Both are public values.

## Building it on GitHub

The `Mac app` workflow runs the same two scripts on a GitHub macOS runner and
keeps the `.dmg`, its checksum, and a screenshot as a build artifact for 30 days.
It runs when files under `packaging/mac/` change and when started by hand, where
it also accepts a node address and network ID.

It signs and notarizes only when these repository secrets exist:

| Secret | Value |
| --- | --- |
| `MAC_CERTIFICATE_P12_BASE64` | A Developer ID Application certificate and its private key, exported as `.p12` and base64-encoded |
| `MAC_CERTIFICATE_PASSWORD` | The password chosen for that `.p12` export |
| `NOTARY_APPLE_ID` | The Apple ID of the developer account |
| `NOTARY_TEAM_ID` | The ten-character team ID |
| `NOTARY_PASSWORD` | An app-specific password for that Apple ID, from account.apple.com |

Anyone who can push to this repository or edit its workflows can use those
secrets to sign other software as you. Keep push access narrow, and prefer
building on your own Mac if in doubt. Pull requests from forks never receive
them. Never commit a certificate, a `.p12` file, or a password.

The workflow does not publish anything. To hand a build out, download the
artifact, check it on a Mac, and attach the `.dmg` and `SHA256SUMS` to a GitHub
**pre-release** by hand, as [the release guide](RELEASING.md) describes for
source archives.
