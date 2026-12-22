const byId = id => document.getElementById(id);
const config = byId('config');
const address = byId('address');
const state = byId('state');
const error = byId('error');
const response = byId('response');
const connect = byId('connect');
const listenRelay = byId('listen-relay');
const listenCheckpointScoped = byId('listen-checkpoint-scoped');
const publishRelay = byId('publish-relay');
const relayPublicationResult = byId('relay-publication-result');
const incomingMemberForm = byId('incoming-member-form');
const incomingMember = byId('incoming-member');
const allowIncomingMember = byId('allow-incoming-member');
const disconnect = byId('disconnect');
const send = byId('send');
const pairCode = byId('pair-code');
const pairVersion = byId('pair-version');
const pairNetwork = byId('pair-network');
const useConfig = byId('use-config');
const useCredentials = byId('use-credentials');
const useCode = byId('use-code');
const useOffer = byId('use-offer');
const offlineOffer = byId('offline-offer');
const offlineUri = byId('offline-uri');
const offlineResponse = byId('offline-response');
const downloadRequest = byId('download-request');
const download = byId('export-config');
const continueCheckpoint = byId('continue-checkpoint');
const closePendingCheckpoint = byId('close-pending-checkpoint');
const credentialPassphrase = byId('credential-passphrase');
const exportDialog = byId('export-dialog');
const exportPassphrase = byId('export-passphrase');
const exportError = byId('export-error');
const checkpointInvite = byId('checkpoint-invite');
const checkpointRequest = byId('checkpoint-request');
const checkpointApprove = byId('checkpoint-approve');
let checkpointCode;
let vpn;
let BrowserVpn;
let browserClient;
let waitingForTraffic = false;
let networkReturned = false;
let BrowserPairing;
let discoveryPlan;
let exportedConfig;
let exportCheckpoint = false;
let pendingApproval;
let offlineSession;
let reservedAddress;
let incomingAuthorized = false;
let additionalIncomingPeer;
let authorizedIncomingMembers;
let checkpointReservation = false;
let checkpointInvitation;
let checkpointReview;
let checkpointIssuedPeer;
let enrollmentMode = 'config';
let loaded = false;
let busy = false;
let pageSuspended = false;
let foregroundPoll;
let foregroundController;
const discoveryMarker = document.querySelector('meta[name="p2p-vpn-discovery"]');
const discoveryEndpoint = discoveryMarker?.content === '/api/discovery' ? discoveryMarker.content : null;
const pairingMarker = document.querySelector('meta[name="p2p-vpn-pairing"]');
const pairingEndpoint = pairingMarker?.content === '/api/pairing/locator' ? pairingMarker.content : null;
const pairingLanMarker = document.querySelector('meta[name="p2p-vpn-pairing-lan"]');
const pairingLanEndpoint = pairingLanMarker?.content === '/api/pairing/lan'
  ? pairingLanMarker.content : null;
const advertisementMarker = document.querySelector('meta[name="p2p-vpn-relay-advertisement"]');
const advertisementEndpoint = advertisementMarker?.content === '/api/relay/advertisement/challenge'
  ? advertisementMarker.content : null;
// Above the companion's 30-second cooldown and below the 60-second signed lifetime.
window.addEventListener('pagehide', () => {
  pageSuspended = true;
  pauseForeground();
  const peer = vpn ?? pendingApproval?.peer;
  if (peer) void browserClient.suspend(peer);
});
window.addEventListener('pageshow', () => {
  pageSuspended = false;
  scheduleForeground();
});

async function approvePairing() {
  const scoped = pairVersion.value === '1';
  const approved = await browserClient.join({
    code: pairCode.value.trim(),
    scoped,
    network: scoped ? pairNetwork.value.trim() : undefined,
    address: address.value.trim(),
    hostname: byId('pair-hostname').value.trim() || undefined,
    onPending: () => render('Waiting for approval'),
  });
  pairCode.value = '';
  return approved;
}

async function choosePendingCheckpoint(peer) {
  const decision = new Promise(finish => { pendingApproval = { peer, finish }; });
  render('Approved, not connected');
  download.focus();
  const proceed = await decision;
  pendingApproval = undefined;
  if (proceed) render('Connecting');
  return proceed;
}

async function readEnrollmentFile(input, label) {
  const file = input.files[0];
  if (!file || file.size > 32 * 1024) throw Error(`Select a ${label} no larger than 32 KiB.`);
  return file.text();
}

async function createOfflineRequest() {
  const offer = offlineUri.value.trim() || await readEnrollmentFile(offlineOffer, 'signed offer');
  const pairing = new BrowserPairing();
  try {
    offlineSession = pairing.begin_offline(offer);
    offlineUri.value = '';
    offlineOffer.value = '';
  } finally {
    pairing.free();
  }
}

async function approveOfflineResponse() {
  const target = address.value.trim();
  let result;
  if (offlineResponse.files.length) {
    const response = await readEnrollmentFile(offlineResponse, 'signed response');
    result = offlineSession.accept_response(response, target);
  } else {
    result = await offlineSession.exchange(target);
  }
  const artifacts = JSON.parse(result);
  try {
    return await browserClient.openApprovedPeer(artifacts, offlineSession);
  } finally {
    offlineSession.free();
    offlineSession = undefined;
    offlineResponse.value = '';
  }
}

function recoverPeer(peer, trigger) {
  return browserClient.recover(peer, trigger, discoveryPlan, {
    onFailure: failure => setError(failure.message),
  });
}

function incomingStatus() {
  if (!additionalIncomingPeer) return incomingAuthorized ? 'Connected' : 'Waiting for peer';
  if (!authorizedIncomingMembers) return incomingAuthorized ? 'Connected' : 'Listening on relay';
  const count = authorizedIncomingMembers.length;
  return count === 2 ? '2 members connected' : count === 1 ? '1 member connected' : 'Waiting for peers';
}

function updateIncomingStatus(session) {
  const usable = session.ready ?? session.authorized;
  const members = additionalIncomingPeer ? session.authorized_incoming_members : undefined;
  const changed = incomingAuthorized !== usable
    || members?.join() !== authorizedIncomingMembers?.join();
  incomingAuthorized = usable;
  authorizedIncomingMembers = members;
  if (additionalIncomingPeer) {
    const packets = String(session.counters.inbound_ip_packets);
    if (byId('incoming-packets').textContent !== packets) byId('incoming-packets').textContent = packets;
  }
  if (changed) render(incomingStatus());
}

async function setIncomingChoices(peer) {
  const placeholder = new Option('Select a member', '', true, true);
  placeholder.disabled = true;
  incomingMember.replaceChildren(placeholder);
  for (const member of JSON.parse(await peer.eligible_incoming_relay_members())) {
    incomingMember.add(new Option(member, member));
  }
}

async function driveForeground(peer, signal) {
  if (signal.aborted) return;
  const timeout = await browserClient.maintain(peer, {
    plan: discoveryPlan,
    signal,
    wake: () => { if (peer === vpn) wakeForeground(); },
    onPublicationFailure: () => { relayPublicationResult.hidden = true; },
  });
  if (signal.aborted) return;
  if (reservedAddress) {
    if (!peer.relay_reservation_address()) throw Error('The relay reservation is no longer available.');
    updateIncomingStatus(JSON.parse(peer.snapshot()));
    if (checkpointCode?.update(peer)) render(incomingStatus());
  }
  await peer.wait_foreground(signal, Boolean(reservedAddress), timeout);
}

function pauseForeground() {
  foregroundController?.abort();
  return foregroundPoll;
}

function wakeForeground() {
  pauseForeground();
  scheduleForeground();
}

function backOffForegroundFailure(signal) {
  if (signal.aborted) return;
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(retry);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const retry = setTimeout(done, 250);
    signal.addEventListener('abort', done, { once: true });
  });
}

function scheduleForeground() {
  if (!vpn || busy || pageSuspended || document.visibilityState !== 'visible') {
    pauseForeground();
    return;
  }
  if (foregroundPoll) return;
  if (waitingForTraffic) {
    if (networkReturned) void resumeOnNetworkReturn();
    return;
  }
  const peer = vpn;
  const controller = new AbortController();
  foregroundController = controller;
  foregroundPoll = Promise.resolve().then(() => driveForeground(peer, controller.signal))
    .catch(async e => {
      if (controller.signal.aborted || busy || peer !== vpn) return;
      const session = JSON.parse(peer.snapshot());
      if (reservedAddress) {
        if (additionalIncomingPeer && peer.relay_reservation_address()) {
          updateIncomingStatus(session);
          setError(e.message);
          await backOffForegroundFailure(controller.signal);
          return;
        }
        if (session.path_recovery_needed && peer.relay_reservation_address()) {
          incomingAuthorized = false;
          render('Waiting for peer');
          await backOffForegroundFailure(controller.signal);
          return;
        }
        busy = true;
        try {
          setError(e.message);
          await closePeer();
        } finally {
          busy = false;
          render('Disconnected');
        }
        return;
      }
      // Admission errors are not path failures and must not start discovery.
      if (!session.path_recovery_needed && session.authorized) {
        await backOffForegroundFailure(controller.signal);
        return;
      }
      busy = true;
      try {
        if (session.path_recovery_needed) {
          render('Reconnecting');
          waitingForTraffic = !await recoverPeer(peer, 'loss');
        } else {
          render('Disconnecting');
          setError(e.message);
          await closePeer();
        }
      } catch (reconnectError) {
        setError(reconnectError.message);
        await closePeer();
      } finally {
        busy = false;
        render(memberStatus());
      }
    }).finally(() => {
      foregroundController = undefined;
      foregroundPoll = undefined;
      scheduleForeground();
    });
}

document.addEventListener('visibilitychange', wakeForeground);
window.addEventListener('online', () => {
  networkReturned = waitingForTraffic;
  if (vpn) browserClient.networkChanged(vpn);
  wakeForeground();
});

async function resumeOnNetworkReturn() {
  networkReturned = false;
  busy = true;
  try {
    render('Reconnecting');
    waitingForTraffic = !await recoverPeer(vpn, 'network');
  } catch (error) {
    setError(error.message);
    await closePeer();
  } finally {
    busy = false;
    render(memberStatus());
  }
}
pairVersion.addEventListener('change', () => render(state.textContent));
address.addEventListener('input', () => render(state.textContent));
incomingMember.addEventListener('change', () => {
  allowIncomingMember.disabled = incomingMember.disabled || !incomingMember.value;
});

function memberStatus() {
  return waitingForTraffic ? 'Waiting for traffic' : vpn ? 'Connected' : 'Disconnected';
}

function render(status) {
  const pairing = enrollmentMode === 'code';
  const credentials = enrollmentMode === 'credentials';
  const offline = enrollmentMode === 'offline';
  const wantsAddress = !credentials && (!offline || !!offlineSession);
  connect.disabled = !loaded || busy;
  connect.textContent = offline && !offlineSession ? 'Continue'
    : pairing || offline ? 'Join network' : 'Connect';
  connect.hidden = !!vpn || !!pendingApproval;
  const wantsReservation = credentials
    ? typeof BrowserVpn?.prototype.checkpoint_invitation === 'function'
    : enrollmentMode === 'config' && address.value.trim().includes('/p2p-circuit/');
  listenRelay.hidden = !!vpn || !wantsReservation
    || typeof BrowserVpn?.prototype.reserve_relay !== 'function';
  listenRelay.disabled = !loaded || busy || listenRelay.hidden;
  listenCheckpointScoped.hidden = !!vpn || !credentials || !pairingEndpoint
    || typeof BrowserVpn?.import_scoped_checkpoint_credentials !== 'function';
  listenCheckpointScoped.disabled = !loaded || busy || listenCheckpointScoped.hidden;
  disconnect.hidden = !vpn;
  disconnect.disabled = busy;
  config.disabled = pairing || offline || busy || !!vpn;
  config.required = !pairing && !offline;
  document.querySelector('label[for="config"]').textContent = credentials
    ? 'Encrypted credentials' : 'Peer config';
  credentialPassphrase.disabled = !credentials || busy || !!vpn;
  credentialPassphrase.required = credentials;
  byId('credential-input').hidden = !credentials;
  pairCode.disabled = !pairing || busy || !!vpn;
  pairCode.required = pairing;
  byId('pair-hostname').disabled = !pairing || busy || !!vpn;
  pairVersion.disabled = !pairing || busy || !!vpn;
  const scoped = pairing && pairVersion.value === '1';
  byId('pair-network-input').hidden = !scoped;
  pairNetwork.disabled = !scoped || busy || !!vpn;
  pairNetwork.required = scoped;
  byId('pair-inputs').hidden = !pairing;
  byId('config-import').hidden = pairing || offline;
  byId('offline-offer-fields').hidden = !offline || !!offlineSession;
  byId('offline-response-fields').hidden = !offline || !offlineSession;
  offlineOffer.disabled = offlineUri.disabled = !offline || busy || !!vpn || !!offlineSession;
  offlineResponse.disabled = !offline || busy || !!vpn || !offlineSession;
  downloadRequest.hidden = !offline || !offlineSession || !!vpn;
  downloadRequest.disabled = busy;
  useConfig.disabled = useCredentials.disabled = useCode.disabled = useOffer.disabled = busy;
  useConfig.setAttribute('aria-pressed', String(!pairing && !credentials && !offline));
  useCredentials.setAttribute('aria-pressed', String(credentials));
  useCode.setAttribute('aria-pressed', String(pairing));
  useOffer.setAttribute('aria-pressed', String(offline));
  address.disabled = !wantsAddress || busy || !!vpn;
  address.hidden = !wantsAddress;
  address.required = wantsAddress && !offline && (pairing ? !pairingEndpoint : !discoveryEndpoint);
  const addressLabel = document.querySelector('label[for="address"]');
  addressLabel.hidden = !wantsAddress;
  addressLabel.textContent = pairing || offline
    ? 'Inviter address'
    : discoveryEndpoint ? 'Peer ID or address' : 'Native peer address';
  byId('config-fields').hidden = !!vpn || !!pendingApproval;
  const authorized = !!vpn && (!reservedAddress || incomingAuthorized);
  send.disabled = !authorized || busy;
  state.textContent = status;
  state.dataset.connected = String(!waitingForTraffic
    && (authorizedIncomingMembers ? !!authorizedIncomingMembers.length : authorized));
  byId('identity').hidden = !vpn;
  byId('relay-reservation').hidden = !reservedAddress;
  byId('relay-address').textContent = reservedAddress ?? '';
  incomingMemberForm.hidden = !reservedAddress || !!additionalIncomingPeer || incomingMember.options.length < 2;
  incomingMember.disabled = busy || incomingMemberForm.hidden;
  allowIncomingMember.disabled = incomingMember.disabled || !incomingMember.value;
  byId('primary-incoming-status').hidden = byId('additional-incoming').hidden = !additionalIncomingPeer;
  if (additionalIncomingPeer) {
    const firstConnected = authorizedIncomingMembers?.includes(byId('peer-id').textContent) ?? incomingAuthorized;
    byId('primary-incoming-status').textContent = firstConnected ? 'Connected' : 'Waiting for peer';
    byId('additional-incoming-peer').textContent = additionalIncomingPeer;
    const secondConnected = authorizedIncomingMembers?.includes(additionalIncomingPeer);
    byId('additional-incoming-status').textContent = secondConnected === undefined ? 'Selected'
      : secondConnected ? 'Connected' : 'Waiting for peer';
  }
  publishRelay.hidden = !reservedAddress || !advertisementEndpoint;
  publishRelay.disabled = busy || publishRelay.hidden;
  continueCheckpoint.hidden = closePendingCheckpoint.hidden = !pendingApproval;
  continueCheckpoint.textContent = pendingApproval?.downloaded ? 'Continue to connect' : 'Continue without saving';
  const credentialExport = exportCheckpoint || !!pendingApproval;
  download.hidden = !exportedConfig && !credentialExport;
  download.textContent = credentialExport ? 'Download credentials' : 'Download config';
  download.disabled = pendingApproval ? !!pendingApproval.saving : busy;
  renderCheckpointInviter();
  scheduleForeground();
}

function setError(message = '') {
  error.textContent = message;
  error.hidden = !message;
}

function discardPeer() {
  clearCheckpointInvitation();
  checkpointReservation = false;
  checkpointIssuedPeer = undefined;
  vpn?.free();
  vpn = undefined;
  waitingForTraffic = false;
  networkReturned = false;
  discoveryPlan = undefined;
  exportedConfig = undefined;
  exportCheckpoint = false;
  reservedAddress = undefined;
  relayPublicationResult.hidden = true;
  relayPublicationResult.textContent = '';
  incomingAuthorized = false;
  additionalIncomingPeer = undefined;
  authorizedIncomingMembers = undefined;
  incomingMember.replaceChildren();
  byId('peer-id').textContent = '';
}

async function closePeer() {
  const peer = vpn;
  try {
    await peer?.close();
  } catch (e) {
    if (error.hidden) setError(e.message);
  } finally {
    await browserClient.forgetPeer(peer);
    discardPeer();
  }
}

for (const [button, mode] of [
  [useConfig, 'config'], [useCredentials, 'credentials'], [useCode, 'code'], [useOffer, 'offline'],
]) {
  button.addEventListener('click', () => {
    if (busy || vpn) return;
    if (enrollmentMode !== mode) {
      config.value = '';
      pairCode.value = '';
      credentialPassphrase.value = '';
      offlineOffer.value = offlineUri.value = offlineResponse.value = '';
      offlineSession?.free();
      offlineSession = undefined;
    }
    enrollmentMode = mode;
    setError();
    render(loaded ? 'Disconnected' : 'Loading');
  });
}

function downloadJson(data, filename) {
  const url = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function canIssueCheckpoint() {
  return !!(vpn && reservedAddress && incomingAuthorized && checkpointReservation && !checkpointIssuedPeer);
}

function renderCheckpointInviter() {
  const canStart = canIssueCheckpoint();
  const canIssue = canStart && !checkpointCode?.active();
  checkpointCode?.render(vpn, canStart && !checkpointInvitation, busy);
  byId('checkpoint-inviter').hidden = !canStart && !checkpointIssuedPeer && !checkpointCode?.active();
  checkpointInvite.hidden = !canIssue;
  checkpointInvite.disabled = !canIssue || busy;
  byId('checkpoint-approval').hidden = !canIssue || !checkpointInvitation;
  checkpointRequest.disabled = busy || byId('checkpoint-approval').hidden;
  byId('checkpoint-review').hidden = !checkpointReview;
  byId('checkpoint-requested-peer').textContent = checkpointReview?.peer ?? '';
  checkpointApprove.disabled = checkpointRequest.disabled || !checkpointReview;
  byId('checkpoint-issued').hidden = !checkpointIssuedPeer;
  byId('checkpoint-approved-peer').textContent = checkpointIssuedPeer ?? '';
}

async function runCheckpointCode(action) {
  if (busy || !vpn || !reservedAddress) return;
  const peer = vpn;
  busy = true;
  setError();
  renderCheckpointInviter();
  try {
    await pauseForeground();
    if (peer !== vpn) return;
    await action(peer, reservedAddress);
  } catch (e) {
    setError(e.message);
  } finally {
    if (peer === vpn) checkpointCode.update(peer);
    busy = false;
    render(incomingStatus());
  }
}

function clearCheckpointInvitation() {
  checkpointInvitation?.free();
  checkpointInvitation = checkpointReview = undefined;
  checkpointRequest.value = '';
}

checkpointInvite.addEventListener('click', async () => {
  if (busy || !canIssueCheckpoint()) return;
  busy = true;
  setError();
  clearCheckpointInvitation();
  renderCheckpointInviter();
  try {
    await pauseForeground();
    checkpointInvitation = vpn.checkpoint_invitation();
    downloadJson(checkpointInvitation.offer_json(), 'p2p-vpn-checkpoint-invitation.json');
  } catch (e) {
    clearCheckpointInvitation();
    setError(e.message);
  } finally {
    busy = false;
    render(state.textContent);
    if (checkpointInvitation) checkpointRequest.focus();
  }
});

checkpointRequest.addEventListener('change', async () => {
  checkpointReview = undefined;
  setError();
  renderCheckpointInviter();
  const invitation = checkpointInvitation;
  const file = checkpointRequest.files[0];
  if (!invitation || !file || !canIssueCheckpoint()) return;
  const stillSelected = () => invitation === checkpointInvitation && file === checkpointRequest.files[0];
  try {
    const json = await readEnrollmentFile(checkpointRequest, 'signed join request');
    if (!stillSelected()) return;
    let peer;
    try {
      peer = JSON.parse(json)?.payload?.joiner_peer;
    } catch {
      throw Error('The signed join request is not valid JSON.');
    }
    if (typeof peer !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{8,128}$/.test(peer)) {
      throw Error('The request does not contain a peer ID.');
    }
    checkpointReview = { json, peer };
  } catch (e) {
    if (stillSelected()) setError(e.message);
  } finally {
    renderCheckpointInviter();
  }
});

byId('checkpoint-approval').addEventListener('submit', async event => {
  event.preventDefault();
  if (busy || !canIssueCheckpoint() || !checkpointInvitation || !checkpointReview) return;
  const peer = vpn;
  const review = checkpointReview;
  busy = true;
  setError();
  render('Approving member');
  try {
    await pauseForeground();
    // The WASM call consumes the invitation even if the approval is rejected.
    const invitation = checkpointInvitation;
    checkpointInvitation = undefined;
    const response = await peer.approve_checkpoint_invitation(invitation, review.json);
    checkpointIssuedPeer = review.peer;
    downloadJson(response, 'p2p-vpn-checkpoint-response.json');
  } catch (e) {
    setError(e.message);
  } finally {
    clearCheckpointInvitation();
    const session = JSON.parse(peer.snapshot());
    incomingAuthorized = session.ready ?? session.authorized;
    busy = false;
    render(incomingAuthorized ? 'Connected' : 'Waiting for peer');
  }
});

publishRelay.addEventListener('click', async () => {
  if (busy || !vpn || !reservedAddress || !advertisementEndpoint) return;
  busy = true;
  setError();
  relayPublicationResult.hidden = true;
  render('Publishing relay address');
  try {
    await pauseForeground();
    await browserClient.startPublication(vpn);
    relayPublicationResult.textContent = 'Relay address published';
    relayPublicationResult.hidden = false;
  } catch (e) {
    setError(e.message);
  } finally {
    busy = false;
    render(incomingStatus());
  }
});

incomingMemberForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy || !vpn || !reservedAddress || additionalIncomingPeer || !incomingMember.value) return;
  const peer = incomingMember.value;
  busy = true;
  setError();
  render('Allowing member');
  try {
    await pauseForeground();
    await vpn.allow_incoming_relay_member(peer);
    additionalIncomingPeer = peer;
    updateIncomingStatus(JSON.parse(vpn.snapshot()));
  } catch (e) {
    setError(e.message);
  } finally {
    busy = false;
    render(incomingStatus());
    if (additionalIncomingPeer) byId('additional-incoming-peer').focus();
  }
});

downloadRequest.addEventListener('click', () => {
  if (offlineSession && !busy) {
    downloadJson(offlineSession.request_json(), 'p2p-vpn-pairing-request.json');
  }
});

download.addEventListener('click', () => {
  if (exportCheckpoint || pendingApproval) {
    exportError.hidden = true;
    exportDialog.showModal();
  } else if (exportedConfig) {
    downloadJson(exportedConfig, 'p2p-vpn-browser.json');
  }
});

for (const [button, proceed] of [[continueCheckpoint, true], [closePendingCheckpoint, false]]) {
  button.addEventListener('click', () => {
    if (pendingApproval && !exportDialog.open) pendingApproval.finish(proceed);
  });
}

byId('cancel-export').addEventListener('click', () => exportDialog.close());
exportDialog.addEventListener('cancel', event => {
  if (pendingApproval ? pendingApproval.saving : busy) event.preventDefault();
});
exportDialog.addEventListener('close', () => { exportPassphrase.value = ''; });
byId('export-form').addEventListener('submit', async event => {
  event.preventDefault();
  const pending = pendingApproval;
  if (pending ? pending.saving : !vpn || busy || !exportCheckpoint) return;
  if (pending) pending.saving = true;
  else busy = true;
  render(pending ? 'Approved, not connected' : 'Connected');
  exportError.hidden = true;
  byId('save-export').disabled = byId('cancel-export').disabled = true;
  const passphrase = exportPassphrase.value;
  exportPassphrase.value = '';
  try {
    await pauseForeground();
    const encrypted = pending
      ? await pending.peer.export_pending_checkpoint_credentials(passphrase)
      : await vpn.export_checkpoint_credentials(passphrase);
    downloadJson(encrypted, 'p2p-vpn-credentials.json');
    if (pending) pending.downloaded = true;
    exportDialog.close();
  } catch (e) {
    exportError.textContent = e.message;
    exportError.hidden = false;
  } finally {
    if (pending) pending.saving = false;
    else busy = false;
    byId('save-export').disabled = byId('cancel-export').disabled = false;
    render(pending ? 'Approved, not connected' : vpn ? 'Connected' : 'Disconnected');
  }
});

byId('connect-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!loaded || busy || vpn) return;
  let candidate;
  const scopedListen = event.submitter === listenCheckpointScoped;
  const listen = event.submitter === listenRelay || scopedListen;
  busy = true;
  setError();
  render(listen ? 'Reserving relay' : 'Connecting');
  try {
    let plan;
    let source;
    let pairedConfig;
    let configJson;
    if (enrollmentMode === 'code' || enrollmentMode === 'offline') {
      const code = enrollmentMode === 'code';
      if (!code && !offlineSession) {
        await createOfflineRequest();
        return;
      }
      const approved = await (code ? approvePairing() : approveOfflineResponse());
      candidate = approved.candidate;
      pairedConfig = approved.configJson;
      if (approved.checkpointApproval && !await choosePendingCheckpoint(candidate)) return;
    } else if (enrollmentMode === 'credentials') {
      const file = config.files[0];
      if (!file || file.size > 18 * 1024 * 1024) {
        throw Error('Select an encrypted credentials file no larger than 18 MiB.');
      }
      const passphrase = credentialPassphrase.value;
      credentialPassphrase.value = '';
      const bundle = await file.text();
      if (scopedListen) {
        candidate = await browserClient.importScopedCheckpoint(bundle, passphrase);
      } else {
        candidate = await BrowserVpn.import_checkpoint_credentials(bundle, passphrase);
      }
    } else {
      const file = config.files[0];
      if (!file || file.size > 4 * 1024 * 1024) {
        throw Error('Select a peer config no larger than 4 MiB.');
      }
      configJson = await file.text();
      ({ candidate, plan, source } = await browserClient.createMember(configJson, address.value.trim()));
    }
    const discover = enrollmentMode !== 'config';
    if (listen) {
      const reservation = await candidate.reserve_relay();
      const session = JSON.parse(candidate.snapshot());
      checkpointReservation = !!session.checkpoint
        && typeof candidate.checkpoint_invitation === 'function';
      if (checkpointReservation && !checkpointCode && typeof candidate.start_checkpoint_code === 'function') {
        const { bindCheckpointCode } = await import('./checkpoint-code.js');
        checkpointCode = bindCheckpointCode(byId, runCheckpointCode,
          peer => { checkpointIssuedPeer = peer; },
          () => setError('The checkpoint was saved, but the pairing response could not be delivered.'));
      }
      if (configJson && !checkpointReservation) await setIncomingChoices(candidate);
      reservedAddress = reservation;
      byId('peer-id').textContent = session.remote_peer_id;
      vpn = candidate;
      candidate = undefined;
      config.value = '';
      return;
    }
    const result = await browserClient.connectMember(candidate, { plan, discover, source });
    const session = JSON.parse(result);
    byId('peer-id').textContent = session.remote_peer_id;
    // Checkpoint activation installs member authorization during connect.
    discoveryPlan = plan ?? (discover ? browserClient.memberPlan(candidate) : undefined);
    exportedConfig = pairedConfig;
    exportCheckpoint = !!session.checkpoint;
    vpn = candidate;
    candidate = undefined;
    config.value = '';
  } catch (e) {
    setError(e.message);
  } finally {
    if (candidate) {
      try {
        await candidate.close();
      } catch (e) {
        if (error.hidden) setError(e.message);
      } finally {
        await browserClient.forgetPeer(candidate);
        candidate.free();
      }
    }
    busy = false;
    render(reservedAddress ? 'Waiting for peer'
      : vpn ? 'Connected' : offlineSession ? 'Invite ready' : 'Disconnected');
  }
});

disconnect.addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  setError();
  render('Disconnecting');
  browserClient.stopPublication(vpn);
  try {
    await pauseForeground();
    await closePeer();
  } catch (e) {
    setError(e.message);
  } finally {
    response.hidden = true;
    response.textContent = '';
    busy = false;
    render('Disconnected');
  }
});

byId('request-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!vpn || busy || (reservedAddress && !incomingAuthorized)) return;
  busy = true;
  setError();
  response.hidden = true;
  response.textContent = '';
  render('Requesting');
  try {
    await pauseForeground();
    if (waitingForTraffic) {
      try {
        waitingForTraffic = !await recoverPeer(vpn, 'demand');
      } catch (error) {
        setError(error.message);
        await closePeer();
        return;
      }
      if (waitingForTraffic) {
        setError('No usable member path. The request was not sent.');
        return;
      }
    }
    response.textContent = await vpn.fetch_http(
      byId('ip').value.trim(), byId('port').valueAsNumber, byId('path').value,
    );
    response.hidden = false;
  } catch (e) {
    setError(e.message);
    const session = JSON.parse(vpn.snapshot());
    if (reservedAddress && additionalIncomingPeer) {
      if (vpn.relay_reservation_address()) updateIncomingStatus(session);
      else await closePeer();
      return;
    }
    if (session.path_recovery_needed) {
      if (reservedAddress) {
        incomingAuthorized = false;
        if (!vpn.relay_reservation_address()) await closePeer();
        return;
      }
      try {
        render('Reconnecting');
        waitingForTraffic = !await recoverPeer(vpn, 'demand');
        if (!waitingForTraffic) setError('Connection restored. Send the request again.');
      } catch (reconnectError) {
        setError(reconnectError.message);
        await closePeer();
      }
    } else if (!session.authorized) {
      await closePeer();
    }
  } finally {
    busy = false;
    render(reservedAddress ? incomingStatus() : memberStatus());
  }
});

try {
  if (!window.isSecureContext) throw Error('Open this page over HTTPS or loopback.');
  const bindings = await import('./pkg/p2p_vpn_browser.js');
  await bindings.default();
  ({ BrowserVpn, BrowserPairing } = bindings);
  browserClient = new bindings.BrowserClient(bindings, {
    discoveryEndpoint, pairingEndpoint, pairingLanEndpoint, advertisementEndpoint,
  });
  loaded = true;
  render('Disconnected');
} catch (e) {
  setError(e.message);
  render('Unavailable');
}
