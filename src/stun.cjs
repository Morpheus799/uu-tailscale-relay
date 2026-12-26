'use strict';

const {publicIPv4} = require('./config.cjs');
const dgram = require('node:dgram');
const {Message, parseMessage} = require('../node_modules/werift/lib/ice/src/stun/message.js');
const {methods, classes} = require('../node_modules/werift/lib/ice/src/stun/const.js');

function parseStunEndpoint(value) {
  const match = /^(\d+(?:\.\d+){3}):([1-9]\d{0,4})$/.exec(value);
  if (!match || !publicIPv4(match[1]) || Number(match[2]) > 65535) {
    throw new Error('请用 --stun IPv4:PORT 指定 STUN 的公网 IPv4 和 UDP 端口。');
  }
  return {host: match[1], port: Number(match[2])};
}

function candidates(lease) {
  const result = new Set();
  for (const server of lease?.iceServers ?? []) {
    for (const url of [server?.urls].flat()) {
      const m = typeof url === 'string' && /^stun:(?:\/\/)?([\d.]+)(?::([1-9]\d{0,4}))?(?:\?transport=udp)?$/i.exec(url);
      if (!m || !publicIPv4(m[1]) || Number(m[2]) > 65535) continue;
      result.add(m[1] + ':' + (m[2] ?? '3478'));
      if (result.size === 12) return [...result];
    }
  }
  return [...result];
}

function bindingAddress(bytes, request) {
  try {
    const msg = parseMessage(bytes);
    if (msg?.messageClass !== classes.RESPONSE || msg.messageMethod !== methods.BINDING ||
        !request.transactionId.equals(msg.transactionId)) return;
    const address = msg.getAttributeValue('XOR-MAPPED-ADDRESS') ?? msg.getAttributeValue('MAPPED-ADDRESS');
    if (address && publicIPv4(address[0]) && address[1] > 0) return address[0];
  } catch { /* Ignore malformed UDP replies. */ }
}

function probe(endpoint) {
  const {host, port} = parseStunEndpoint(endpoint);
  return new Promise(resolve => {
    const socket = dgram.createSocket('udp4');
    const request = new Message(methods.BINDING, classes.REQUEST);
    let done = false;
    function finish(ok) {
      if (done) return;
      done = true;
      clearTimeout(retry);
      clearTimeout(timeout);
      socket.close();
      resolve(ok);
    }
    function send() {
      try { socket.send(request.bytes, port, host); }
      catch { finish(false); }
    }
    const timeout = setTimeout(() => finish(false), 1800);
    const retry = setTimeout(send, 600);
    socket.on('error', () => finish(false));
    socket.on('message', (bytes, r) => {
      if (r.address === host && r.port === port && bindingAddress(bytes, request)) finish(true);
    });
    send();
  });
}

async function selectStun(lease, relayEndpoint, test = probe) {
  const pool = candidates(lease);
  const results = await Promise.allSettled(pool.map(test));
  const healthy = pool.filter((_, i) => results[i].status === 'fulfilled' && results[i].value);
  if (!healthy.length) return [];
  const primary = healthy.find(ep => ep.split(':')[0] === relayEndpoint?.split(':')[0]) ?? healthy[0];
  const subnet = primary.slice(0, primary.lastIndexOf('.') + 1);
  return [primary, ...healthy.filter(ep => !ep.startsWith(subnet)),
    ...healthy.filter(ep => ep !== primary && ep.startsWith(subnet))].slice(0, 3);
}

function publishedStun(map) {
  const region = Object.values(map?.DERPMap?.Regions ?? {}).find(r => r?.RegionCode === 'uu-stun');
  return (region?.Nodes ?? []).filter(n => n.STUNOnly && publicIPv4(n.IPv4) &&
    Number.isInteger(n.STUNPort) && n.STUNPort > 0 && n.STUNPort <= 65535).map(n => n.IPv4 + ':' + n.STUNPort);
}

module.exports = {parseStunEndpoint, candidates, bindingAddress, selectStun, publishedStun};
