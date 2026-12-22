package org.hermeticfoundation.p2pvpn;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;

final class AndroidRuntimePlan {
    final String requestJson;
    final String sessionName;
    final List<String> networkIds;

    private AndroidRuntimePlan(String requestJson, String sessionName, List<String> networkIds) {
        this.requestJson = requestJson;
        this.sessionName = sessionName;
        this.networkIds = Collections.unmodifiableList(networkIds);
    }

    static AndroidRuntimePlan create(
            ProfileCollection collection,
            Map<String, AndroidProfile> profiles,
            Map<String, StatePaths> statePaths)
            throws P2pVpnException {
        List<String> networkIds = new ArrayList<>();
        List<AndroidTunPlan.Network> enabled = new ArrayList<>();
        String firstNetworkName = null;
        for (ProfileCollection.Entry entry : collection.networks) {
            if (!entry.enabled) continue;
            AndroidProfile profile = profiles.get(entry.id);
            StatePaths paths = statePaths.get(entry.id);
            if (profile == null || paths == null) {
                throw new P2pVpnException("Android runtime is missing inspected network state");
            }
            if (firstNetworkName == null) firstNetworkName = profile.networkName;
            networkIds.add(entry.id);
            enabled.add(new AndroidTunPlan.Network(entry.id, profile.configJson,
                    paths.pairingStatePath, paths.membershipStatePath));
        }
        if (enabled.isEmpty()) {
            throw new P2pVpnException("Enable at least one network to connect");
        }
        String sessionName = enabled.size() == 1
                ? firstNetworkName : "p2p-vpn (" + enabled.size() + " networks)";
        return new AndroidRuntimePlan(AndroidTunPlan.encodeRequest(
                collection.presentationAddresses.ipv4Address,
                collection.presentationAddresses.ipv6Address, enabled), sessionName, networkIds);
    }

    static final class StatePaths {
        final String pairingStatePath;
        final String membershipStatePath;

        StatePaths(String pairingStatePath, String membershipStatePath) {
            this.pairingStatePath = pairingStatePath;
            this.membershipStatePath = membershipStatePath;
        }
    }
}
