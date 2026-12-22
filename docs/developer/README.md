# Application development

This repository builds the CLI, Android app, browser UI, and NixOS service.
For protocol changes, start with the [SDK architecture](https://github.com/hermetic-foundation/libp2p-vpn/blob/ae53ad79284a71329748002a6a1c266f91732219/docs/developer/architecture.md) and
[wire specification](https://github.com/hermetic-foundation/libp2p-vpn/blob/ae53ad79284a71329748002a6a1c266f91732219/docs/developer/protocol/README.md).

| Task | Guide |
| --- | --- |
| Update or roll back the SDK | [Dependency pins](sdk-dependency.md) |
| Work on the Android host | [Service and profile lifecycle](android.md) |
| Test the browser UI | [Browser tests](browser-wasm-validation.md), [two-device LAN](browser-lan-validation.md), [real network results](browser-real-network-validation.md) |
| Package a Linux node | [NixOS module](nixos-module.md) |
| Verify a release | [Feature matrix](feature-matrix.md), [test procedures](testing.md) |
| Investigate connectivity | [Debugging](network-debugging.md), [public bootstrap](public-bootstrap-smoke.md) |
| Measure cellular use | [Capture](android-cellular-capture.md), [comparison](android-cellular-comparison.md) |

## Development Shell

```sh
nix develop
```

## Fast Check

```sh
nix run .#check-fast
```

## Full Local Check

```sh
nix run .#check-operational
```

Use `nix flake check` when you want every exported check.

Some checks need Linux namespace and TUN privileges.

See [Testing](testing.md) before treating skipped namespace checks as failures.
