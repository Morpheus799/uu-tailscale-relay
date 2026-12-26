'use strict';

const net = require('node:net');
const {publicIPv4} = require('./config.cjs');
const {eligiblePeers, reportedIpv4} = require('./peers.cjs');
const tailscale = require('./tailscale.cjs');

const hintLifetime = 120000;

function endpointIP(value) {
  const m = typeof value === 'string' && /^([\d.]+):([1-9]\d{0,4})$/.exec(value);
  if (m && Number(m[2]) <= 65535 && publicIPv4(m[1])) return m[1];
}

// The ring contains deltas, not a current address list. Re-reading an event
// must never extend the lifetime of a candidate.
function replay(events, now, since = 0) {
  const addresses = new Map();
  for (const e of events) {
    const at = Date.parse(e?.When);
    if (!Number.isFinite(at) || at > now || at < since) continue;
    if (e.What === 'stopAndReset-resetLocked' || e.What === 'updateFromNode-disco-key-changed') {
      addresses.clear();
    } else if (typeof e.What === 'string' && e.What.startsWith('deleteEndpointLocked-')) {
      addresses.delete(e.From);
    } else if (e.What === 'handleCallMeMaybe-new-endpoints' && Array.isArray(e.To) && now - at < hintLifetime) {
      for (const address of e.To) if (endpointIP(address)) addresses.set(address, at);
    }
  }
  return [...addresses].sort((a, b) => b[1] - a[1])
    .map(([address, at]) => ({ip: endpointIP(address), expires: at + hintLifetime}));
}

function identity(peer) {
  return [peer.StableID, peer.Key, peer.DiscoKey, peer.Addresses?.[0]].join('|');
}

function matchPeer(peer, status) {
  const ip = peer.Addresses?.find(a => a.endsWith('/32') && net.isIPv4(a.slice(0, -3)))?.slice(0, -3);
  const row = status.Peer?.[peer.Key];
  if (!ip || !peer.StableID || !peer.DiscoKey || !row?.Online || row.Expired ||
      row.ID !== peer.StableID || row.PublicKey !== peer.Key || row.DNSName !== peer.Name ||
      !row.TailscaleIPs?.includes(ip)) return;
  return {ip, row};
}

// Only the authenticated, forwarding side of a session can prolong a hint.
// Never use an unverified inbound TURN datagram as a keepalive.
function forwardedSessions(text, allocation) {
  const sessions = new Map();
  for (const line of text.split('\n')) {
    const match = /^\s*127\.0\.0\.1:(\d+)\(d:([a-f0-9]{16})\)\s+-->\s+(?!<no handshake>).+Packets:\s*(\d+)\b/i.exec(line);
    if (!match || !Number(match[3])) continue;
    const ip = allocation.mappedIp(Number(match[1]));
    if (ip) sessions.set(match[2], {ip, counter: match[1] + '/' + match[3]});
  }
  return sessions;
}

function discovery(config, api = tailscale) {
  let peers = [];
  let states = new Map();
  let lastSweep = 0;
  let previousCounter;
  let lastResult = '';
  let retry = false;
  let generation = 0;
  const read = resource => api.localRead(config, resource);

  function updatePeers(map) {
    const eligible = eligiblePeers(map, config).filter(p => p.Key && p.StableID && p.DiscoKey);
    const primary = [];
    const others = [];
    for (const p of eligible) {
      (reportedIpv4(p.Endpoints ?? []).size ? primary : others).push(p);
    }
    const next = primary.concat(others).slice(0, config.maxPeers);
    if (next.map(identity).join() === peers.map(identity).join()) {
      peers = next;
      return;
    }
    generation++;
    const current = new Map();
    for (const p of next) {
      const id = identity(p);
      current.set(id, states.get(id) ?? {since: generation === 1 ? 0 : Date.now(), hints: []});
    }
    states = current;
    peers = next;
    lastSweep = 0;
  }

  function lookup(peer, now = Date.now()) {
    const state = states.get(identity(peer));
    if (!state) return [];
    return [...new Set([state.session, state.direct, ...state.hints]
      .filter(entry => entry?.expires > now).map(entry => entry.ip))];
  }

  async function poll(allocation, now = Date.now()) {
    if (!peers.length) return false;
    const version = generation;
    const metrics = await read('metrics').catch(() => '');
    const counter = /^magicsock_disco_recv_callmemaybe (\d+)$/m.exec(metrics)?.[1];
    const changed = counter !== previousCounter;
    if (!changed && !retry && lastSweep && now - lastSweep < 15000) return false;
    const status = await read('status');
    if (version !== generation) return false;
    // The receive counter is incremented before the async ring update.
    retry = changed && previousCounter !== undefined;
    previousCounter = counter;
    lastSweep = now;
    const work = peers.slice();
    const sessions = allocation?.mappings.size && peers.some(p => lookup(p, now).length)
      ? forwardedSessions(await api.relaySessions(config).catch(() => ''), allocation) : new Map();
    const sampledAt = Math.max(now, Date.now());
    async function worker() {
      while (work.length && version === generation) {
        const peer = work.shift();
        const state = states.get(identity(peer));
        const matched = matchPeer(peer, status);
        if (!matched) {
          states.set(identity(peer), {since: now, hints: []});
          continue;
        }
        const {ip, row} = matched;
        const direct = endpointIP(row.CurAddr);
        const age = sampledAt - Date.parse(row.LastWrite);
        if (row.Active && !row.PeerRelay && direct && age >= 0 && age < 30000) {
          state.direct = {ip: direct, expires: sampledAt - age + hintLifetime};
        }
        const live = sessions.get(peer.DiscoKey.replace(/^discokey:/, '').slice(0, 16));
        if (live && lookup(peer, now).includes(live.ip) && live.counter !== state.session?.counter) {
          state.session = {...live, expires: now + hintLifetime};
        }
        const events = await read('debug-peer-endpoint-changes?ip=' + ip).catch(() => null);
        if (Array.isArray(events)) state.hints = replay(events, Math.max(now, Date.now()), state.since);
      }
    }
    await Promise.all(Array.from({length: Math.min(work.length, 4)}, worker));
    if (version !== generation) return false;
    const result = JSON.stringify(peers.map(p => lookup(p)));
    if (result === lastResult) return false;
    lastResult = result;
    return true;
  }

  return {updatePeers, lookup, poll};
}

module.exports = {discovery, replay, forwardedSessions, matchPeer};
