'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {isDeepStrictEqual, parseArgs} = require('node:util');
const {version: packageVersion} = require('../package.json');
const {atomicWrite} = require('../src/vault.cjs');

const root = path.join(__dirname, '..');
const stableVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const githubRepository = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i;

function packageNames(version) {
  return {
    deb: `uu-tailscale-relay_${version}_all.deb`,
    tar: `uu-tailscale-relay-v${version}-linux.tar.gz`,
    npm: `uu-tailscale-relay-${version}.tgz`,
  };
}

function changelogNotes(changelog, version) {
  if (!stableVersion.test(version)) throw new Error('发布版本应为 x.y.z。');
  const sections = [...changelog.matchAll(/^##[ \t]+([^\r\n]+)\r?$/gm)];
  const sectionVersions = sections.map(section => section[1].trim().split(/[ \t]+/)[0]
    .replace(/^\[(.*)\]$/, '$1').replace(/^v/, ''));
  const matches = sectionVersions.flatMap((heading, index) => heading === version ? [index] : []);
  if (matches.length === 0) {
    const headings = sectionVersions.filter(heading => stableVersion.test(heading));
    if (headings.length === 1) {
      throw new Error(`CHANGELOG.md 写的是 ${headings[0]}，package.json 的版本是 ${version}。请先让这两个版本号一致。`);
    }
  }
  if (matches.length !== 1) throw new Error(`请在 CHANGELOG.md 中添加唯一的 ## ${version} 段落。`);
  const index = matches[0];
  const notes = changelog.slice(sections[index].index + sections[index][0].length, sections[index + 1]?.index).trim();
  if (!notes) throw new Error(`CHANGELOG.md 中 ${version} 的更新说明为空。`);
  return notes;
}

function githubSource(override) {
  if (override) return override;
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  let remote;
  try {
    remote = execFileSync('git', ['config', '--get', 'remote.origin.url'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch { return undefined; }
  return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)(.+?)(?:\.git)?$/i.exec(remote)?.[1];
}

function readPrevious(filename) {
  try {
    return JSON.parse(fs.readFileSync(filename, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) throw new Error(`${filename} 格式无效，请先修复文件以保留发布历史。`);
    throw error;
  }
}

function releaseHistory(previous, version) {
  if (previous === undefined) return [];
  const {history = [], ...latest} = previous ?? {};
  if (!Array.isArray(history) || [latest, ...history].some(entry =>
    typeof entry?.version !== 'string' || !stableVersion.test(entry.version) || typeof entry.log !== 'string')) {
    throw new Error('publish/version.json 的版本历史格式无效。');
  }
  const records = new Map(history.map(entry => [entry.version, entry]));
  if (latest.version !== version) records.set(latest.version, latest);
  records.delete(version);
  return [...records.values()];
}

function writeReleaseInfo({repository, directory, version = packageVersion, changelog, check = false}) {
  if (typeof repository !== 'string' || !githubRepository.test(repository) || /\/\.{1,2}$/.test(repository)) {
    throw new Error('请配置 GitHub origin，或用 --repo OWNER/REPO 指定发布仓库。');
  }
  const log = changelogNotes(changelog, version).replace(/\r\n/g, '\n');
  const tag = `v${version}`;
  const prefix = `https://github.com/${repository}/releases/download/${tag}`;
  const downloads = Object.fromEntries(Object.entries(packageNames(version)).map(([kind, name]) => [kind, `${prefix}/${name}`]));
  const filename = path.join(directory, 'version.json');
  const previous = readPrevious(filename);
  const history = releaseHistory(previous, version);
  const info = {version, tag, log, download_url: downloads.deb, downloads, history};
  if (check) {
    if (!isDeepStrictEqual(previous, info)) {
      throw new Error(`请运行 npm run release:info 并提交生成的版本文件（${filename}）。`);
    }
  } else {
    fs.mkdirSync(directory, {recursive: true});
    atomicWrite(filename, `${JSON.stringify(info, null, 2)}\n`, 0o644);
  }
  return info;
}

if (require.main === module) {
  try {
    const {values} = parseArgs({options: {
      repo: {type: 'string'},
      output: {type: 'string', default: path.join(root, 'publish')},
      check: {type: 'boolean'},
    }});
    const directory = path.resolve(values.output);
    const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
    const lockfile = path.join(root, 'package-lock.json');
    const lock = JSON.parse(fs.readFileSync(lockfile, 'utf8'));
    const rootPackage = lock?.packages?.[''];
    if (typeof lock?.version !== 'string' || typeof rootPackage?.version !== 'string') {
      throw new Error('package-lock.json 缺少项目版本字段。');
    }
    const lockNeedsSync = lock.version !== packageVersion || rootPackage.version !== packageVersion;
    if (values.check && lockNeedsSync) {
      throw new Error('package-lock.json 的版本与 package.json 不一致，请运行 npm run release:info。');
    }
    const info = writeReleaseInfo({repository: githubSource(values.repo), directory, changelog, check: values.check});
    if (lockNeedsSync) {
      lock.version = packageVersion;
      rootPackage.version = packageVersion;
      atomicWrite(lockfile, `${JSON.stringify(lock, null, 2)}\n`, 0o644);
    }
    if (values.check) console.log(`${info.tag} 发布信息和锁文件版本校验通过。`);
    else console.log(`${info.tag} 发布信息已生成，锁文件版本已同步。`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = {changelogNotes, packageNames, writeReleaseInfo};
