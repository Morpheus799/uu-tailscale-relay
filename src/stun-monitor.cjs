'use strict';

const {selectStun} = require('./stun.cjs');
const {configureStun, readManagementCredential, policyAccessToken} = require('./policy.cjs');
const tailscale = require('./tailscale.cjs');

function settings(vault) {
  try { return vault.read('stun-auto'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function updatePolicy(config, vault, expected, endpoints, stillEnabled) {
  const status = await tailscale.status(config);
  const saved = readManagementCredential(vault);
  if (status.BackendState !== 'Running' || !saved ||
      status.CurrentTailnet?.Name?.toLowerCase() !== expected.tailnet.toLowerCase() ||
      saved.tailnet.toLowerCase() !== expected.tailnet.toLowerCase()) {
    throw new Error('STUN 自动更新的 tailnet 或授权不匹配。');
  }
  const token = await policyAccessToken(saved.credential);
  const result = await configureStun({token, tailnet: expected.tailnet, endpoint: endpoints, expected, stillEnabled});
  return result.regionID;
}

// Run outside the allocation/permission loop. A slow OAuth endpoint must
// never delay a TURN refresh. Manual setstun takes priority during retries.
function monitor(config, vault, {select = selectStun, update = updatePolicy} = {}) {
  let nextCheck = 0;
  let lastLease;
  let lastSettings;
  let pending;
  let report;
  let running = false;
  async function check(lease, endpoint, now = Date.now()) {
    if (!lease || !endpoint || running || config.provider.type !== 'slot') return;
    running = true;
    try {
      const previous = settings(vault);
      const signature = JSON.stringify(previous);
      if (signature === lastSettings && lease === lastLease && now < nextCheck) return;
      lastSettings = signature;
      lastLease = lease;
      nextCheck = now + 300000;
      if (!previous?.enabled) {
        pending = undefined;
        report = undefined;
        return;
      }
      const endpoints = await select(lease, endpoint);
      const sameSettings = () => JSON.stringify(settings(vault)) === signature;
      if (!sameSettings()) return;
      report = {state: 'healthy', endpoints: previous.endpoints, available: endpoints,
        checkedAt: new Date(now).toISOString()};
      // Ignore reordering of equally healthy backups from a new lease.
      if (endpoints.length === previous.endpoints.length && endpoints[0] === previous.endpoints[0] &&
          endpoints.every(ep => previous.endpoints.includes(ep))) {
        pending = undefined;
        return;
      }
      if (!endpoints.length) {
        pending = undefined;
        report.state = 'unreachable';
        nextCheck = now + 60000;
        return;
      }
      const change = JSON.stringify([previous, endpoints]);
      if (pending !== change) {
        pending = change;
        report.state = 'confirming';
        nextCheck = now + 60000;
        return;
      }
      const regionID = await update(config, vault, previous, endpoints, sameSettings);
      if (!sameSettings()) return;
      const saved = {...previous, endpoints, regionID};
      vault.write('stun-auto', saved);
      lastSettings = JSON.stringify(saved);
      pending = undefined;
      report.endpoints = endpoints;
    } catch {
      report = {state: 'error', checkedAt: new Date(now).toISOString()};
    } finally { running = false; }
  }
  return {check, status: () => report};
}

module.exports = {monitor};
