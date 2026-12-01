'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {readJson} = require('./config.cjs');
const {stateDir, atomicWrite} = require('./vault.cjs');

const downloadUrl = 'https://api.nrd.nie.163.com/api/v1/release/dl/1?channel=gwqd';
const refreshInterval = 24 * 60 * 60 * 1000;
const fallbackVersion = '4.48.1.5606';
const cacheFile = path.join(stateDir, 'uu-version.json');
const versionPattern = /^(?:\d{1,6}\.){3}\d{1,6}$/;

let cache = {checkedAt: 0, working: fallbackVersion};
let pending;

function versionCache() {
  try {
    const disk = readJson(cacheFile);
    if (Number.isSafeInteger(disk?.checkedAt) && disk.checkedAt >= cache.checkedAt) {
      cache = {
        checkedAt: disk.checkedAt,
        published: typeof disk.published === 'string' && versionPattern.test(disk.published) ? disk.published : undefined,
        working: typeof disk.working === 'string' && versionPattern.test(disk.working) ? disk.working : fallbackVersion,
      };
    }
  } catch { /* Missing or unusable cache: retain the last known version. */ }
  return cache;
}

function save(next) {
  cache = next;
  try {
    fs.mkdirSync(stateDir, {recursive: true, mode: 0o700});
    atomicWrite(cacheFile, JSON.stringify(next) + '\n');
  } catch { /* A cache write failure must not prevent UU connections. */ }
}

async function readPublishedVersion() {
  const response = await fetch(downloadUrl, {method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(5000)});
  const location = response.headers.get('location');
  if (response.status !== 302 || !location || !URL.canParse(location)) return undefined;
  const target = new URL(location);
  if (target.protocol !== 'https:' || target.port || target.username || target.password ||
      !target.hostname.endsWith('.gdl.netease.com')) return undefined;
  const version = target.pathname.match(/^\/UURemote_Setup_([\d.]+)_\d+_gwqd\.exe$/)?.[1];
  return version && versionPattern.test(version) ? version : undefined;
}

function refreshVersion(force = false) {
  if (pending) return pending;
  const now = Date.now();
  const current = versionCache();
  if (!force && current.checkedAt > 0 && current.checkedAt <= now && now - current.checkedAt < refreshInterval) {
    return Promise.resolve(current);
  }
  pending = readPublishedVersion().catch(() => undefined).then(published => {
    const latest = versionCache();
    if (latest.checkedAt > now && current.checkedAt <= now) return latest;
    save({...latest, checkedAt: now, published: published ?? latest.published});
    return cache;
  }).finally(() => { pending = undefined; });
  return pending;
}

function confirmVersion(version) {
  const current = versionCache();
  if (version && version === current.published && version !== current.working) save({...current, working: version});
}

module.exports = {refreshVersion, versionCache, confirmVersion};
