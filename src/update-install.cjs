'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');

const execute = promisify(execFile);
const packageName = 'uu-tailscale-relay';
const target = '/opt/uu-tailscale-relay';
const targetCli = path.join(target, 'uurelay.cjs');
const files = [
  {name: 'relay.cjs', mode: 0o644},
  {name: 'uurelay.cjs', mode: 0o755},
  {name: 'THIRD_PARTY_LICENSES.txt', mode: 0o644},
];

async function run(binary, args, failure, options = {}) {
  try {
    const {stdout} = await execute(binary, args, {timeout: 30000, maxBuffer: 4 * 1024 * 1024, ...options});
    return stdout;
  } catch (error) {
    throw new Error(failure, {cause: error});
  }
}

async function detectInstallation(cliPath) {
  if (process.platform !== 'linux' || !cliPath) return 'external';
  const real = await fs.realpath(cliPath).catch(() => null);
  if (real !== targetCli) return 'external';
  const directory = await fs.lstat(target);
  const cli = await fs.lstat(targetCli);
  const portable = await fs.stat(path.join(target, 'node')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const rootOwned = stat => stat.uid === 0 && !(stat.mode & 0o022);
  if (!directory.isDirectory() || !cli.isFile() || !rootOwned(directory) || !rootOwned(cli) ||
      (portable && (!portable.isFile() || !rootOwned(portable)))) {
    throw new Error('安装目录、命令和便携 Node 必须由 root 管理。');
  }
  try {
    const {stdout} = await execute('/usr/bin/dpkg-query', ['-W', '-f=${Status}', packageName], {
      timeout: 5000, env: {...process.env, LC_ALL: 'C'},
    });
    const status = stdout.trim();
    if (status === 'hold ok installed') throw new Error('Debian 软件包已被锁定，请用原包管理器更改锁定状态。');
    if (status === 'install ok installed') {
      const {stdout: owned} = await execute('/usr/bin/dpkg-query', ['-L', packageName], {timeout: 5000});
      if (!owned.split('\n').includes(real)) return 'external';
      return 'deb';
    }
    if (status.endsWith(' config-files') || status.endsWith(' not-installed')) return 'tar';
    throw new Error('Debian 包状态不完整，请先运行 sudo dpkg --audit 查看。');
  } catch (error) {
    if (error.code === 'ENOENT' ||
        (error.code === 1 && String(error.stderr).includes(`no packages found matching ${packageName}`))) return 'tar';
    if (error.code == null) throw error;
    throw new Error('无法确认 Debian 安装状态，请先运行 sudo dpkg --audit 查看。', {cause: error});
  }
}

async function installUpdate({kind, version, file}) {
  if (kind === 'deb') {
    await run('/usr/bin/dpkg', ['--install', file], 'Debian 软件包安装失败，请运行 sudo dpkg --audit 查看。',
      {timeout: 120000});
    return;
  }

  const stage = await fs.mkdtemp(path.join(target, '.update-'));
  const prefix = `${packageName}-v${version}-linux`;
  try {
    for (const {name, mode} of files) {
      const data = await run('/usr/bin/tar', ['-xOzf', file, '--', `${prefix}/${name}`],
        `无法从发布包读取 ${name}。`, {encoding: 'buffer'});
      const output = path.join(stage, name);
      await fs.writeFile(output, data);
      await fs.chmod(output, mode);
    }
    for (const {name} of files) {
      await fs.rename(path.join(stage, name), path.join(target, name));
    }
  } finally {
    await fs.rm(stage, {recursive: true, force: true});
  }
}

module.exports = {detectInstallation, installUpdate};
