// Use the built production app and native webrtc daemon from the same build.
// P2P_VPN_PAIRING_SEED: test binary from cargo test --test browser_public_pairing_seed --no-run.
// Set P2P_VPN_BIN, P2P_VPN_RELAY_FIXTURE, P2P_VPN_APP_ASSETS,
// P2P_VPN_SDK_TESTS, and optionally P2P_VPN_CHROMIUM.
// Export P2P_VPN_TEST_NETNS=$(readlink /proc/self/ns/net) before running via:
// unshare --user --map-root-user --mount --net --pid --fork --kill-child=SIGKILL --mount-proc \
//   node --test crates/p2p-vpn-browser/tests/pairing-relay-companion.mjs
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const { P2P_VPN_APP_ASSETS: assets, P2P_VPN_SDK_TESTS: sdkTests } = process.env;
assert.ok(assets && sdkTests, 'set P2P_VPN_APP_ASSETS and P2P_VPN_SDK_TESTS');
const { INVITER_VPN, PAYLOAD, assertLeaseActive, startPairingRelay } = await import(
  pathToFileURL(join(sdkTests, 'pairing-relay-fixture.mjs')).href);

test('the browser app pairs through the companion and sends HTTP after relay handoff', {
  timeout: 95_000,
}, t => exercise(t, true));

test('the browser app pairs through an independently verified public relay without a pin', {
  timeout: 95_000,
}, t => exercise(t, false));

async function exercise(t, pinned) {
  const relay = await startPairingRelay(t, pinned, () => assets);
  const { page, url, inviter, dataPort } = relay;
  try {
    await page.goto(url);
    await page.getByRole('status').filter({ hasText: /^Disconnected$/ }).waitFor();
    const opened = await relay.openPairing();
    await page.getByRole('button', { name: 'Pair code', exact: true }).click();
    await page.getByLabel('Pairing code').fill(opened.code);
    await page.getByLabel('Hostname').fill('chromium-companion-relay');
    assert.equal(await page.getByLabel('Inviter address').inputValue(), '');
    await page.getByRole('button', { name: 'Join network' }).click();
    await page.getByRole('status').filter({ hasText: /^Waiting for approval$/ }).waitFor({ timeout: 25000 });
    const located = await relay.approve(opened);
    await page.getByRole('status').filter({ hasText: /^Connected$/ }).waitFor({ timeout: 30000 });
    assert.equal(await page.locator('#peer-id').textContent(), inviter);
    const handoff = await relay.assertHandoff(located);
    await page.locator('#ip').fill(INVITER_VPN);
    await page.locator('#port').fill(dataPort);
    await page.getByRole('button', { name: 'Send request' }).click();
    await page.locator('#response').filter({ hasText: PAYLOAD }).waitFor({ timeout: 15000 });
    await assertLeaseActive(handoff);
    await relay.disconnect(handoff, () => page.getByRole('button', { name: 'Disconnect', exact: true }).click());
  } catch (error) {
    const visible = await page.locator('#error').textContent().catch(() => '');
    throw await relay.failure(error, visible);
  }
}
