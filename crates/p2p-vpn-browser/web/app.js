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
let BrowserMemberRecovery;
let memberRecovery;
let originalPathHints;
let waitingForTraffic = false;
let networkReturned = false;
let BrowserPairing;
let pairingLocator;
let pairingScopedLocator;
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
let preferredLanStarted = false;
let lanRefresh;
let preferredGeneration = 0;
let preferredResult;
const relayLeases = new WeakMap();
const RELAY_RENEW_INTERVAL = 60_000;
const validLeaseId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{32}$/.test(value);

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
const PUBLICATION_INTERVAL = 35_000;
let relayPublication;

async function publicationRequest(endpoint, body, signal) {
  const result = await fetch(endpoint, {
    method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (!result.ok) throw Error(`Relay publication failed (HTTP ${result.status}).`);
  return result.json();
}

async function publishReservation(peer, signal) {
  const challenge = await publicationRequest(advertisementEndpoint, '{}', signal);
  if (typeof challenge?.address !== 'string') throw Error('Invalid publication challenge.');
  signal.throwIfAborted();
  const proof = await peer.sign_relay_advertisement(challenge.address, JSON.stringify(challenge));
  signal.throwIfAborted();
  const receipt = await publicationRequest('/api/relay/advertisement/publish', proof, signal);
  if (receipt?.published !== true) throw Error('The companion did not confirm publication.');
}

function stopRelayPublication() {
  relayPublication?.controller.abort();
  relayPublication = undefined;
}

function routeHttpError(operation, status) {
  return Object.assign(new Error(`${operation} failed (HTTP ${status}).`), { status });
}

function unavailableRoute(error) {
  return error instanceof TypeError || error.name === 'TimeoutError'
    || [404, 408, 409, 410, 429, 502, 503, 504].includes(error.status);
}

async function lookupEndpoints(plan, endpoint = discoveryEndpoint, allowEmpty = false, budgetMs) {
  const pairingLookup = pairingEndpoint &&
    (endpoint === pairingEndpoint || endpoint === `${pairingEndpoint}/scoped`);
  const request = {
    method: 'POST',
    mode: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: plan,
    // The companion may spend up to 20 seconds on each public locator lookup.
    signal: AbortSignal.timeout(budgetMs ?? (pairingLookup ? 45_000 : 30_000)),
  };
  let result = await fetch(endpoint, request);
  const retryReason = result.status === 409 && (pairingLookup || endpoint === discoveryEndpoint)
    ? 'network_changed'
    : result.status === 504 && pairingLookup ? 'discovery_timeout' : undefined;
  // A fresh request takes a new route snapshot without extending the original deadline.
  if (retryReason && (await result.json().catch(() => null))?.error === retryReason) {
    result = await fetch(endpoint, request);
  }
  if (!result.ok) {
    if (endpoint === pairingLanEndpoint && result.status === 503
        && (await result.json().catch(() => null))?.error === 'lan_discovery_unavailable') {
      return { endpoints: [] };
    }
    throw routeHttpError('Local discovery', result.status);
  }
  const { addresses, source, relay_address: relay, relay_lease_id: lease } = await result.json();
  if (!Array.isArray(addresses) || addresses.some(address => typeof address !== 'string')
      || (relay != null && typeof relay !== 'string')
      || (lease != null && (!relay || !validLeaseId(lease)))) {
    throw Error('Local discovery returned invalid endpoints.');
  }
  if (!allowEmpty && !addresses.length && !relay) {
    throw Error('No reachable endpoint found for the authorized peer.');
  }
  return { endpoints: addresses.slice(0, 8), relay, lease, source };
}

async function releaseLease(lease) {
  if (!lease) return;
  try {
    await fetch('/api/relay/release', {
      method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lease_id: lease.id }),
      signal: AbortSignal.timeout(2_000), keepalive: true,
    });
  } catch {
    // The companion also expires leases after an idle timeout or route change.
  }
}

async function rememberLease(peer, id, address, incoming = false) {
  const previous = relayLeases.get(peer);
  if (id && previous?.id === id) return;
  if (id) relayLeases.set(peer, { id, address, renewAt: 0, incoming, checkAt: 0 });
  else relayLeases.delete(peer);
  await releaseLease(previous);
}

async function relayControl(action, { id, address }, budgetMs = 8_000) {
  const result = await fetch(`/api/relay/${action}`, {
    method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lease_id: id, relay_address: address }),
    signal: AbortSignal.timeout(Math.min(budgetMs, 8_000)),
  });
  if (!result.ok) throw routeHttpError(`Relay ${action}`, result.status);
  return result.json();
}

async function refreshRelayLease(lease) {
  // Set a retry deadline before awaiting, to bound parallel attempts.
  lease.renewAt = performance.now() + 10_000;
  const { active } = await relayControl('activate', lease);
  if (active !== true) throw Error('The companion did not activate the relay.');
  lease.renewAt = performance.now() + RELAY_RENEW_INTERVAL;
}

window.addEventListener('pagehide', () => {
  pageSuspended = true;
  pauseForeground();
  stopRelayPublication();
  const peer = vpn ?? pendingApproval?.peer;
  if (peer) void releaseLease(relayLeases.get(peer));
});
window.addEventListener('pageshow', () => {
  pageSuspended = false;
  scheduleForeground();
});

async function replaceDiscoveredPaths(peer, { endpoints, relay, lease }) {
  try {
    await peer.replace_discovered_paths(JSON.stringify(endpoints), relay ?? undefined);
  } catch (error) {
    if (lease) await releaseLease({ id: lease });
    throw error;
  }
  await rememberLease(peer, lease, relay);
}

async function connectWithLease(peer) {
  const session = await peer.connect();
  const lease = relayLeases.get(peer);
  if (JSON.parse(session).transport !== 'circuit-relay') await rememberLease(peer);
  else if (lease) await refreshRelayLease(lease);
  return session;
}

function newBrowserPeer(configJson, endpoints, relay) {
  const peer = relay
    ? BrowserVpn.with_relay(configJson, endpoints[0] ?? '', relay)
    : new BrowserVpn(configJson, endpoints[0]);
  try {
    if (endpoints.length > 1) peer.set_member_endpoints(JSON.stringify(endpoints));
    return peer;
  } catch (e) {
    peer.free();
    throw e;
  }
}

function explicitBrowserPeer(configJson, address) {
  return address.includes('/p2p-circuit/')
    ? newBrowserPeer(configJson, [], address)
    : newBrowserPeer(configJson, [address]);
}

async function* pairingCandidates(selected, locator, scoped) {
  if (selected) {
    yield { endpoint: selected };
    return;
  }
  const attempted = new Set();
  const channels = [
    [pairingLanEndpoint, '{}'],
    [pairingEndpoint && (scoped ? `${pairingEndpoint}/scoped` : pairingEndpoint), JSON.stringify({ locator })],
  ];
  for (const [endpoint, request] of channels) {
    if (!endpoint) continue;
    const { endpoints, relay, lease } = await lookupEndpoints(request, endpoint, true);
    const candidates = endpoints.slice(0, 3);
    if (relay) candidates.push(relay);
    try {
      for (const candidate of new Set(candidates)) {
        if (attempted.has(candidate)) continue;
        attempted.add(candidate);
        yield { endpoint: candidate, lease: candidate === relay ? lease : undefined };
      }
    } finally {
      if (lease) await releaseLease({ id: lease });
    }
  }
}

async function approvePairing() {
  const code = pairCode.value.trim();
  const hostname = byId('pair-hostname').value.trim() || undefined;
  const selected = address.value.trim();
  const scoped = pairVersion.value === '1';
  const network = scoped ? pairNetwork.value.trim() : undefined;
  const locator = scoped ? pairingScopedLocator(code, network) : pairingLocator(code);
  const pairing = new BrowserPairing();
  let lastError;
  try {
    for await (const { endpoint, lease } of pairingCandidates(selected, locator, scoped)) {
      const peerId = /\/p2p\/([^/]+)$/.exec(endpoint)?.[1];
      if (!peerId) throw Error('Pairing requires a WebRTC address with a pinned peer ID.');
      let artifacts;
      try {
        const pending = () => render('Waiting for approval');
        artifacts = JSON.parse(await (scoped
          ? pairing.join_v1(code, network, peerId, endpoint, 300_000, hostname, pending)
          : pairing.join_v2(code, peerId, endpoint, 300_000, hostname, pending)));
      } catch (error) {
        if (selected || error.name !== 'PairingCandidateMiss') throw error;
        lastError = error;
        continue;
      }
      pairCode.value = '';
      const approved = await openApprovedPeer(artifacts, pairing);
      if (lease) {
        try {
          const { relay_address: relay, relay_lease_id: nextLease } =
            await relayControl('handoff', { id: lease, address: endpoint });
          if (typeof relay !== 'string' || !validLeaseId(nextLease) || nextLease === lease) {
            throw Error('The companion did not return a fresh relay lease.');
          }
          await replaceDiscoveredPaths(approved.candidate, { endpoints: [], relay, lease: nextLease });
        } catch (e) {
          try {
            await approved.candidate.close();
          } finally {
            approved.candidate.free();
          }
          throw e;
        }
      }
      return approved;
    }
    throw lastError ?? Error('No reachable inviter found.');
  } finally {
    pairing.free();
  }
}

async function openApprovedPeer(artifacts, enrollment) {
  if (artifacts.kind === 'legacy') {
    const configJson = JSON.stringify(artifacts.config);
    return { candidate: explicitBrowserPeer(configJson, artifacts.dial_address), configJson };
  }
  if (artifacts.kind === 'checkpoint') {
    const activation = enrollment.take_checkpoint_activation();
    if (!activation) throw Error('Approved pairing did not provide checkpoint activation.');
    return { candidate: await BrowserVpn.open_checkpoint_activation(activation), checkpointApproval: true };
  }
  throw Error('Unknown pairing artifact.');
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
    return await openApprovedPeer(artifacts, offlineSession);
  } finally {
    offlineSession.free();
    offlineSession = undefined;
    offlineResponse.value = '';
  }
}

// The SDK selects work and charges it to the member's round. This adapter
// only supplies observed hints and executes the selected browser operations.
async function recoverPeer(peer, trigger, plan = discoveryPlan, attemptedSource) {
  ++preferredGeneration;
  preferredResult = undefined;
  memberRecovery ??= new BrowserMemberRecovery();
  if (trigger === 'network') memberRecovery.network_changed();
  const query = plan && JSON.parse(plan);
  const known = JSON.parse(peer.recovery_hints());
  const previous = relayLeases.get(peer);
  // replace_discovered_paths installs one dial target at a time. Keep the
  // original hints for the next round, but never cache a companion lease alias.
  originalPathHints ??= { direct: known.direct, relay: previous ? null : known.relay };
  const facts = {
    lan: Boolean(query?.lan) && !attemptedSource,
    publicLookup: Boolean(query?.kademlia) && attemptedSource !== 'public_dht',
    demand: trigger === 'demand',
    leaseRelay: previous?.incoming ? undefined : previous?.address,
    lanEndpoints: [],
    hintedEndpoints: attemptedSource ? [] : [...new Set([...originalPathHints.direct, ...known.direct])],
    relayEndpoints: [...new Set([originalPathHints.relay, previous ? null : known.relay].filter(Boolean))],
  };
  const offered = new Map();
  let failure;
  try {
    for (;;) {
      const action = JSON.parse(memberRecovery.next_action(JSON.stringify(facts)));
      switch (action.kind) {
        case 'idle':
          if (facts.demand) memberRecovery.demand_ended();
          if (failure) setError(failure.message);
          return null;
        case 'queryLan':
        case 'lookupPublic': {
          const lan = action.kind === 'queryLan';
          let hints;
          try {
            hints = await lookupEndpoints(JSON.stringify({ ...query, lan, kademlia: !lan }),
              discoveryEndpoint, true, action.budgetMs);
          } catch (error) {
            if (!unavailableRoute(error)) throw error;
            failure = error;
            break;
          }
          if (lan) facts.lanEndpoints = hints.endpoints;
          else facts.hintedEndpoints = [...new Set([...facts.hintedEndpoints, ...hints.endpoints])];
          if (hints.relay) {
            facts.relayEndpoints.push(hints.relay);
            if (hints.lease) {
              const old = offered.get(hints.relay);
              if (old && old !== hints.lease) await releaseLease({ id: old });
              offered.set(hints.relay, hints.lease);
            }
          }
          break;
        }
        case 'handoffLease': {
          let replacement;
          try {
            replacement = await relayControl('handoff', previous, action.budgetMs);
          } catch (error) {
            if (!unavailableRoute(error)) throw error;
            failure = error;
            break;
          }
          const { relay_address: relay, relay_lease_id: id } = replacement;
          if (typeof relay !== 'string' || relay === previous.address
              || !validLeaseId(id) || id === previous.id) {
            throw Error('The companion did not replace the relay lease.');
          }
          facts.relayEndpoints.push(relay);
          offered.set(relay, id);
          break;
        }
        case 'dial': {
          const deadline = performance.now() + action.budgetMs;
          const relay = action.route === 'relay' ? action.endpoint : undefined;
          await peer.replace_discovered_paths(JSON.stringify(relay ? [] : [action.endpoint]), relay);
          let session;
          try {
            const remaining = Math.floor(deadline - performance.now());
            if (remaining < 1) break;
            session = await peer.connect_with_budget(remaining, offered.has(relay));
          } catch (error) {
            if (!JSON.parse(peer.snapshot()).path_recovery_needed) throw error;
            failure = error;
            break;
          }
          const id = offered.get(relay);
          await rememberLease(peer, id, relay);
          if (id) {
            offered.delete(relay);
            await refreshRelayLease(relayLeases.get(peer));
          }
          memberRecovery.path_succeeded();
          return session;
        }
        default:
          throw Error('Unknown member recovery action.');
      }
    }
  } finally {
    for (const id of offered.values()) await releaseLease({ id });
  }
}

function refreshPreferredLan(peer) {
  if (!discoveryPlan || typeof peer.set_preferred_member_endpoints !== 'function') return;
  if (JSON.parse(peer.snapshot()).transport !== 'circuit-relay') {
    preferredLanStarted = false;
    return;
  }
  if (preferredLanStarted || lanRefresh) return;
  const plan = JSON.parse(discoveryPlan);
  if (!plan.lan) return;
  preferredLanStarted = true;
  const generation = ++preferredGeneration;
  const lookup = lookupEndpoints(JSON.stringify({ ...plan, kademlia: false }), discoveryEndpoint, true)
    .then(result => result.source === 'lan' ? result.endpoints : [])
    .catch(() => [])
    .then(endpoints => {
      if (peer === vpn && generation === preferredGeneration) {
        preferredResult = { peer, generation, endpoints, expires: performance.now() + 5_000 };
      }
    }).finally(() => {
      if (lanRefresh !== lookup) return;
      lanRefresh = undefined;
      if (peer === vpn) wakeForeground();
    });
  lanRefresh = lookup;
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

function setIncomingChoices(configJson, session) {
  const placeholder = new Option('Select a member', '', true, true);
  placeholder.disabled = true;
  incomingMember.replaceChildren(placeholder);
  const { member_records: records } = JSON.parse(configJson).network;
  const relay = reservedAddress.split('/p2p-circuit/')[0].split('/').at(-1);
  const excluded = new Set([session.local_peer_id, session.remote_peer_id, relay]);
  const now = Math.floor(Date.now() / 1000);
  for (const { payload } of records ?? []) {
    if (excluded.has(payload.member_peer) || payload.revoked
        || !payload.roles?.includes('overlay_member')
        || payload.issued_at_unix_seconds > now
        || (payload.expires_at_unix_seconds != null && payload.expires_at_unix_seconds <= now)) continue;
    excluded.add(payload.member_peer);
    incomingMember.add(new Option(payload.member_peer, payload.member_peer));
  }
}

async function driveForeground(peer, signal) {
  if (signal.aborted) return;
  const incomingLease = relayLeases.get(peer);
  if (incomingLease?.incoming && performance.now() >= incomingLease.checkAt) {
    await peer.check_checkpoint_ingress();
    incomingLease.checkAt = performance.now() + 1000;
  }
  if (signal.aborted) return;
  if (preferredResult?.peer === peer) {
    const { generation, endpoints, expires } = preferredResult;
    preferredResult = undefined;
    peer.set_preferred_member_endpoints?.(generation,
      JSON.stringify(performance.now() < expires ? endpoints : []));
  }
  refreshPreferredLan(peer);
  let deadline = incomingLease?.incoming ? incomingLease.checkAt : Infinity;
  if (reservedAddress) {
    const currentAddress = peer.relay_reservation_address();
    if (!currentAddress) throw Error('The relay reservation is no longer available.');
    updateIncomingStatus(JSON.parse(peer.snapshot()));
    if (checkpointCode?.update(peer)) render(incomingStatus());
    const publication = relayPublication;
    if (publication && performance.now() >= publication.nextAttempt) {
      try {
        await publishReservation(peer, publication.controller.signal);
      } catch {
        // Let the last signed value expire if the permit or alias is no longer valid.
        if (relayPublication === publication) {
          stopRelayPublication();
          relayPublicationResult.hidden = true;
        }
      } finally {
        publication.nextAttempt = performance.now() + PUBLICATION_INTERVAL;
      }
    }
    if (relayPublication) deadline = Math.min(deadline, relayPublication.nextAttempt);
  }
  if (signal.aborted) return;
  const lease = relayLeases.get(peer);
  if (lease && !lease.incoming) {
    if (peer.can_release_discovery_relay?.()) {
      void rememberLease(peer);
    } else {
      const { transport, authorized } = JSON.parse(peer.snapshot());
      if (transport === 'circuit-relay' && authorized && !lease.refreshing) {
        if (performance.now() >= lease.renewAt) {
          lease.refreshing = refreshRelayLease(lease).catch(() => {}).finally(() => {
            lease.refreshing = undefined;
            if (peer === vpn && relayLeases.get(peer) === lease) wakeForeground();
          });
        } else {
          deadline = Math.min(deadline, lease.renewAt);
        }
      }
    }
  }
  const timeout = Number.isFinite(deadline) ? Math.max(1, Math.ceil(deadline - performance.now())) : undefined;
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
  preferredLanStarted = false;
  if (vpn) {
    preferredResult = { peer: vpn, generation: ++preferredGeneration, endpoints: [], expires: 0 };
  }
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
  stopRelayPublication();
  clearCheckpointInvitation();
  checkpointReservation = false;
  checkpointIssuedPeer = undefined;
  vpn?.free();
  vpn = undefined;
  memberRecovery?.free();
  memberRecovery = undefined;
  originalPathHints = undefined;
  waitingForTraffic = false;
  networkReturned = false;
  discoveryPlan = undefined;
  lanRefresh = undefined;
  preferredResult = undefined;
  preferredLanStarted = false;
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
    if (peer) await rememberLease(peer);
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
    stopRelayPublication();
    const publication = { controller: new AbortController(), nextAttempt: Infinity };
    relayPublication = publication;
    await publishReservation(vpn, publication.controller.signal);
    publication.nextAttempt = performance.now() + PUBLICATION_INTERVAL;
    relayPublicationResult.textContent = 'Relay address published';
    relayPublicationResult.hidden = false;
  } catch (e) {
    stopRelayPublication();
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
  let pendingIngress;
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
        const { prepareCheckpointIngress } = await import('./checkpoint-code.js');
        const prepared = await prepareCheckpointIngress();
        pendingIngress = { id: prepared.relay_lease_id };
        candidate = await BrowserVpn.import_scoped_checkpoint_credentials(
          bundle, passphrase, pendingIngress.id, prepared.relay_entrance, prepared.native_alias);
        await rememberLease(candidate, pendingIngress.id, prepared.relay_entrance, true);
        pendingIngress = undefined;
      } else {
        candidate = await BrowserVpn.import_checkpoint_credentials(bundle, passphrase);
      }
    } else {
      const file = config.files[0];
      if (!file || file.size > 4 * 1024 * 1024) {
        throw Error('Select a peer config no larger than 4 MiB.');
      }
      configJson = await file.text();
      const target = address.value.trim();
      if (discoveryEndpoint && !target.startsWith('/')) {
        plan = await BrowserVpn.authorized_discovery_query(configJson, target);
        const resolution = await lookupEndpoints(plan);
        const { endpoints, relay, lease } = resolution;
        source = resolution.source;
        try {
          candidate = newBrowserPeer(configJson, endpoints, relay);
        } catch (error) {
          if (lease) await releaseLease({ id: lease });
          throw error;
        }
        await rememberLease(candidate, lease, relay);
        if (JSON.parse(candidate.snapshot()).remote_peer_id !== JSON.parse(plan).peer) {
          throw Error('Local discovery returned the wrong peer.');
        }
      } else {
        candidate = explicitBrowserPeer(configJson, target);
      }
    }
    const currentMemberPlan = () => !plan && discoveryEndpoint && enrollmentMode !== 'config'
      ? candidate.member_discovery_query?.() : undefined;
    if (listen) {
      reservedAddress = await candidate.reserve_relay();
      const session = JSON.parse(candidate.snapshot());
      checkpointReservation = !!session.checkpoint
        && typeof candidate.checkpoint_invitation === 'function';
      if (checkpointReservation && !checkpointCode && typeof candidate.start_checkpoint_code === 'function') {
        const { bindCheckpointCode } = await import('./checkpoint-code.js');
        checkpointCode = bindCheckpointCode(byId, runCheckpointCode,
          peer => { checkpointIssuedPeer = peer; },
          () => setError('The checkpoint was saved, but the pairing response could not be delivered.'));
      }
      if (configJson && !checkpointReservation && typeof candidate.allow_incoming_relay_member === 'function') {
        setIncomingChoices(configJson, session);
      }
      byId('peer-id').textContent = session.remote_peer_id;
      vpn = candidate;
      candidate = undefined;
      config.value = '';
      return;
    }
    let result;
    try {
      result = await connectWithLease(candidate);
    } catch (error) {
      const managedPlan = plan ?? currentMemberPlan();
      if (!managedPlan || !JSON.parse(candidate.snapshot()).path_recovery_needed) throw error;
      result = await recoverPeer(candidate, 'demand', managedPlan, source);
      if (!result) throw error;
    }
    memberRecovery ??= new BrowserMemberRecovery();
    memberRecovery.path_succeeded();
    const session = JSON.parse(result);
    byId('peer-id').textContent = session.remote_peer_id;
    vpn = candidate;
    // Checkpoint activation installs member authorization during connect.
    discoveryPlan = plan ?? currentMemberPlan();
    exportedConfig = pairedConfig;
    exportCheckpoint = !!session.checkpoint;
    candidate = undefined;
    config.value = '';
  } catch (e) {
    setError(e.message);
  } finally {
    if (pendingIngress) await releaseLease(pendingIngress);
    if (candidate) {
      memberRecovery?.free();
      memberRecovery = undefined;
      originalPathHints = undefined;
      try {
        await candidate.close();
      } catch (e) {
        if (error.hidden) setError(e.message);
      } finally {
        await rememberLease(candidate);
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
  stopRelayPublication();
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
  const {
    default: init, BrowserVpn: peer, BrowserPairing: enroll, BrowserMemberRecovery: recovery,
    pairing_code_v1_scoped_locator: locateScoped, pairing_code_v2_global_locator: locate,
  } = await import('./pkg/p2p_vpn_browser.js');
  await init();
  BrowserVpn = peer;
  BrowserMemberRecovery = recovery;
  BrowserPairing = enroll;
  pairingLocator = locate;
  pairingScopedLocator = locateScoped;
  loaded = true;
  render('Disconnected');
} catch (e) {
  setError(e.message);
  render('Unavailable');
}
