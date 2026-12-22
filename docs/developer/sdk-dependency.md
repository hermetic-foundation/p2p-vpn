# SDK dependency

The native CLI links `libp2p-vpn` from Git. The Nix flake consumes Android
and browser packages from the same revision. The app owns its command
line, UI, Android VPN service, NixOS module, and release packaging.

| Consumer | Pin | Verification |
| --- | --- | --- |
| Rust CLI | `Cargo.toml` and `Cargo.lock` | CLI pairing and namespace tests |
| Browser | `flake.nix` and `flake.lock` | Chromium with separately built bindings |
| Android | Same flake pin | APK installs JNI and Java from the SDK AAR |

The SDK provides the Android build toolchain, native fixture, and
offline battery and cellular analysis. The app re-exports those outputs
from the pin. APK builds, the emulator and physical-device harnesses,
battery capture, and Windows CLI packaging run from the app checkout.

On x86_64 Linux, these checks cover split Android artifact selection,
artifact preflight, and the device harnesses without starting a device:

```sh
system=x86_64-linux
nix build --offline --no-link \
  ".#checks.$system.sdk-android-packaging" \
  ".#checks.$system.android-cross-family-artifacts" \
  ".#checks.$system.android-battery-paired" \
  ".#checks.$system.android-cellular-capture" \
  ".#checks.$system.android-e2e-structure" \
  ".#checks.$system.android-device-audit-structure"
```

Offline builds require the locked inputs and their build dependencies in
the local cache. These checks do not replace an emulator or device run.

## Update the SDK

1. Change the SDK revision in `Cargo.toml` and `flake.nix`. Keep any
   direct libp2p and test dependencies on the same Git source and revision.
2. Refresh both lockfiles. Nix verifies the SDK revision and uses its
   locked source hash for Cargo's Git dependency.
3. Run the app and SDK checks before publishing. Test Android traffic
   through a real network change before claiming device parity.

```sh
nix flake lock
nix develop -c cargo check --all-targets
nix develop -c cargo test --locked --test pair_cli
nix flake check --no-build
bash scripts/build-browser.sh
```

For an app cutover rollback, redeploy the last app revision before the
cutover. To roll back in source control, revert the cutover and its
follow-up packaging commits together; the new scripts require the SDK.

For a later SDK update, restore both manifest pins and both lockfiles.
Neither rollback changes device identity files or network membership.
