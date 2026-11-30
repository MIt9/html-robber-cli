# Install and update robber

This repository has no configured Git remote or publisher release URL. Releases are built for the current OS/architecture and must be published by an operator to an HTTPS location; the release script does not upload files.

## First install

Obtain the `robber-<version>-<platform>.tar.gz` artifact from the publisher's supplied HTTPS release location. The archive contains one executable named `robber`.

```sh
mkdir -p "$HOME/.local/bin"
tar -xzf <path-to-downloaded-release.tar.gz> -C /tmp
install -m 755 /tmp/robber "$HOME/.local/bin/robber"
```

Add `$HOME/.local/bin` to `PATH`, then initialize the Chrome bridge:

```sh
robber extension install
robber service start
robber extension pair
robber doctor
```

Load the printed extension directory in `chrome://extensions` with Developer mode, paste the one-time pairing code in the robber bridge popup, then run `robber doctor` again. Once paired, `robber extension install` copies new files and asks the extension to reload itself; manual load steps are printed only when that automatic reload is not possible.

## Configure updates

The publisher must host the generated `latest.json` and archive over HTTPS. Set the manifest URL supplied by that publisher; no default URL is assumed:

```sh
export ROBBER_UPDATE_MANIFEST_URL='<publisher-provided HTTPS latest.json URL>'
robber update --check
robber update
```

The update command checks the platform, archive SHA-256, and archive contents before replacing the compiled executable. It keeps a per-process backup beside the binary, refreshes the bundled Chrome extension when possible, and reports that the service and extension need restarting/reloading. Source checkouts support `update --check`; self-update requires a compiled release binary.

To build a release artifact for the current OS/architecture:

```sh
bun run release '<publisher-provided HTTPS base URL>'
```

This creates `dist/robber-<version>-<platform>.tar.gz` and `dist/latest.json`. Publish both files at that base URL. Build separately on each supported target platform.

Update feeds are opt-in. If `ROBBER_UPDATE_MANIFEST_URL` is absent, `robber update --check` reports that no feed is configured and `robber update` refuses to guess a source.
