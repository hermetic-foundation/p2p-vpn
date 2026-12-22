{
  pkgs,
  appPackages,
  appChecks,
  sdkPackages,
  sdkChecks,
}:
let
  diagnostics = [
    "android-battery-decode"
    "android-cellular-compare"
  ];
  sameArtifact =
    app: sdk: name:
    app.${name}.drvPath == sdk.${name}.drvPath;
in
assert sameArtifact appPackages sdkPackages "android-sdk";
assert sameArtifact appPackages sdkPackages "android-e2e-fixture";
assert sameArtifact appPackages sdkPackages "android-e2e-fixture-demand-lifecycle-trial";
assert sameArtifact appChecks sdkChecks "android-e2e-fixture";
assert builtins.all (sameArtifact appPackages sdkPackages) diagnostics;
assert builtins.all (sameArtifact appChecks sdkChecks) diagnostics;
pkgs.runCommand "p2p-vpn-sdk-android-packaging" { } "touch \"$out\""
