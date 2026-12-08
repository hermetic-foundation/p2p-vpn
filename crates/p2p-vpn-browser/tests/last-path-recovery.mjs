import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

// Run alone with native-app.mjs --recovery in the runner's isolated underlay.
export async function checkLastPathRecovery({
  page, client, nativeId, nativeIp, port, discoveryRequests, serviceHits, nativeLogs, losePath, restorePath,
}) {
  await page.evaluate(() => {
    window.recoveryRtcAttempts = 0;
    window.RTCPeerConnection = class extends window.RTCPeerConnection {
      constructor(...args) {
        super(...args);
        window.recoveryRtcAttempts++;
      }
    };
  });
  const attempts = () => page.evaluate(() => window.recoveryRtcAttempts);
  const state = page.locator('#state');
  const connected = state.filter({ hasText: /^Connected$/ });
  const idle = state.filter({ hasText: /^Waiting for traffic$/ });
  const send = page.getByRole('button', { name: 'Send request' });
  const config = page.getByLabel('Peer config');
  const firstLookup = discoveryRequests.length;
  const queries = () => discoveryRequests.slice(firstLookup)
    .map(({ peer, lan, kademlia }) => [peer, lan, kademlia]);
  const firstHit = serviceHits();
  async function diagnose(phase, cause) {
    const ui = await page.evaluate(() => ({
      state: document.querySelector('#state').textContent,
      error: document.querySelector('#error').textContent,
      response: document.querySelector('#response').textContent.slice(-300),
      rtcAttempts: window.recoveryRtcAttempts,
    }));
    throw Error(`${phase}: ${JSON.stringify({ ...ui, queries: queries(), hits: serviceHits() - firstHit })}\n${nativeLogs()}`,
      { cause });
  }
  await config.setInputFiles({
    name: 'lan-member.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({
      ...client,
      network: {
        ...client.network, discovery: { ...client.network.discovery, mdns: true, kademlia: true },
      },
    })),
  });
  await page.getByLabel('Peer ID or address').fill('');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.locator('#state:text-is("Connected"), #error:visible').first().waitFor();
  assert.equal(await connected.isVisible(), true, await page.locator('#error').textContent());
  assert.equal(await page.locator('#peer-id').textContent(), nativeId);
  assert.equal(discoveryRequests.length - firstLookup, 1);
  assert.ok(await attempts() > 0, 'instrumentation must observe the initial WebRTC path');
  await page.getByLabel('Overlay address').fill(nativeIp);
  await page.getByLabel('Port').fill(String(port));
  async function request(path) {
    await page.getByLabel('Path').fill(path);
    const response = page.locator('#response:visible').filter({ hasText: 'overlay-only: ' + path });
    try {
      await send.click();
      await response.or(page.locator('#error:visible')).first().waitFor({ timeout: 30_000 });
      assert.equal(await response.isVisible(), true);
    } catch (cause) {
      await diagnose(path, cause);
    }
    assert.match(await response.textContent(), /^HTTP\/1\.1 200 OK\r\n/);
  }
  await request('/before-path-loss');
  assert.equal(serviceHits(), firstHit + 1);
  const connectedAttempts = await attempts();

  await losePath();
  await page.locator('#state:text-is("Waiting for traffic"), #state:text-is("Disconnected")')
    .waitFor({ timeout: 90_000 }).catch(cause => diagnose('last-path loss', cause));
  assert.equal(await state.textContent(), 'Waiting for traffic', await page.locator('#error').textContent());
  assert.equal(await state.getAttribute('data-connected'), 'false');
  assert.equal(await page.locator('#peer-id').textContent(), nativeId);
  assert.equal(await config.isDisabled(), true);
  assert.equal(await send.isEnabled(), true);
  const lan = [nativeId, true, false];
  const publicLookup = [nativeId, false, true];
  const loss = queries().slice(1);
  assert.deepEqual(loss[0], lan, 'one automatic round starts on LAN');
  assert.ok(loss.length >= 2 && loss.length <= 3, 'one or two targeted public lookups after LAN');
  for (const lookup of loss.slice(1)) assert.deepEqual(lookup, publicLookup);
  const idleAttempts = await attempts();
  assert.ok(idleAttempts - connectedAttempts <= 1, 'at most one automatic dial of the stale direct address');

  await restorePath();
  // The new address is visible only to a discovery POST. No browser online event or UI input.
  await delay(5000);
  assert.equal(await idle.isVisible(), true);
  assert.equal(await attempts(), idleAttempts, 'no WebRTC redial while idle');
  assert.deepEqual(queries().slice(1), loss, 'no discovery while idle');
  assert.equal(serviceHits(), firstHit + 1);

  await request('/after-path-loss');
  await connected.waitFor();
  assert.equal(await state.getAttribute('data-connected'), 'true');
  assert.equal(serviceHits(), firstHit + 2, 'the first fresh request must arrive exactly once');
  assert.ok(await attempts() > idleAttempts, 'fresh demand must establish a new WebRTC path');
  assert.deepEqual(queries().slice(1), [...loss, lan], 'fresh demand found LAN without public lookup');
  console.log(`PASS: real WebRTC loss; mock discovery (loss: 1 LAN + ${loss.length - 1} public, idle: 0, demand: 1 LAN); one-click native overlay HTTP.`);
}
