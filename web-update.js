const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const exec = promisify(require('child_process').execFile);
const { pathsFor, writeJsonAtomic, readVerifiedFeed, hasNewMigrations, compatibleWebBase, compareVersions } = require('./update-runtime');

const options = { windowsHide: true, timeout: 180000 };
async function docker(...args) {
  return (await exec('docker.exe', args, options)).stdout.trim();
}
const json = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const journal = root => path.join(root, 'updates', 'web-pending.json');
const localTag = 'terrones-pos-app:local';

async function loadImage(feed, root) {
  const dir = fs.mkdtempSync(path.join(root, 'updates', 'web-'));
  try {
    const zip = path.join(dir, 'package.zip');
    await fs.promises.copyFile(feed.packagePath, zip);
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(zip)) hash.update(chunk);
    if (hash.digest('hex') !== feed.manifest.package.sha256) throw new Error('El paquete cambió durante la descarga.');
    const tar = 'images/terrones-pos-app-' + feed.manifest.version + '.tar';
    await exec('tar.exe', ['-xf', zip, '-C', dir, tar], options);
    await docker('load', '-i', path.join(dir, tar));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function target(paths, manifest) {
  const id = await docker('compose', '-p', paths.profile.composeProject, '--env-file', paths.env, '-f', paths.compose, 'ps', '-q', 'app');
  if (!/^[a-f0-9]{12,64}$/.test(id)) throw new Error('No se encontró la aplicación activa.');
  const inspect = format => docker('inspect', '-f', format, id);
  const volume = await inspect('{{range .Mounts}}{{if eq .Destination "/opt/terrones-web"}}{{.Name}}{{end}}{{end}}');
  const base = await inspect('{{index .Config.Labels "mx.terrones.web-base"}}');
  if (base !== manifest.webBase || !/^[a-f0-9]{64}$/.test(volume) || await inspect('{{.Config.Image}}') !== localTag) {
    throw new Error('La aplicación activa no corresponde a la base de esta actualización.');
  }
  const oldImage = await docker('image', 'inspect', '-f', '{{.Id}}', localTag);
  const image = 'terrones-pos-app:' + manifest.version;
  await loadImage({ manifest, packagePath: paths.packagePath }, paths.installRoot);
  const revision = await docker('image', 'inspect', '-f', '{{index .Config.Labels "org.opencontainers.image.revision"}}', image);
  if (revision !== manifest.cloud.revision) throw new Error('La revisión de la imagen no coincide.');
  return { volume, oldImage, image, revision };
}

function step(tx, action) {
  return docker('run', '--rm', '--network', 'none', '-v', tx.volume + ':/opt/terrones-web', tx.image, 'terrones-web', action);
}

async function recover(root, run = step, tag = docker) {
  const file = journal(root);
  if (!fs.existsSync(file)) return;
  const tx = json(file);
  if (!/^sha256:[a-f0-9]{64}$/.test(tx.oldImage) || !/^[a-f0-9]{64}$/.test(tx.volume)
      || !/^terrones-pos-app:\d{4}\.\d{2}\.\d{2}\.\d+$/.test(tx.image)) throw new Error('Registro web inválido.');
  if ('terrones-pos-app:' + json(pathsFor(root).current).version !== tx.image) {
    await run(tx, 'rollback');
    await tag('tag', tx.oldImage, localTag);
  }
  fs.unlinkSync(file);
}

async function verify(revision) {
  const response = await fetch('http://127.0.0.1:8080/EndPoints/utils/ping.php', {
    signal: AbortSignal.timeout(5000), redirect: 'error', cache: 'no-store',
  });
  if (!response.ok || response.headers.get('x-terrones-web') !== revision || (await response.json()).status !== 'ok') {
    throw new Error('El POS no confirmó la nueva versión.');
  }
}

async function activate(root, installed, manifest, tx, { run = step, tag = docker, ping = verify } = {}) {
  // Keep the previous image reachable even after a second consecutive web update.
  await tag('tag', tx.oldImage, 'terrones-pos-app:web-rollback');
  writeJsonAtomic(journal(root), tx);
  try {
    await run(tx, 'activate');
    await ping(tx.revision);
    await tag('tag', tx.image, localTag);
    writeJsonAtomic(pathsFor(root).current, {
      ...installed, version: manifest.version, packageSha256: manifest.package.sha256,
      installedAt: new Date().toISOString(),
    });
  } finally {
    await recover(root, run, tag);
  }
  await run(tx, 'clean').catch(() => {});
}

async function install(paths, status, busy) {
  const root = paths.installRoot;
  const files = pathsFor(root);
  const feed = readVerifiedFeed('pos', root);
  const installed = json(files.current);
  const m = feed.manifest;
  if (!feed.ok || !status.web || m.version !== status.available.pos || !/^\d{4}\.\d{2}\.\d{2}\.\d+$/.test(m.version)
      || !/^[a-f0-9]{40}$/.test(m.cloud?.revision) || !/^[a-f0-9]{64}$/.test(m.webBase)
      || !compatibleWebBase(root, m) || compareVersions(m.version, installed.version) <= 0
      || hasNewMigrations(m, installed) || fs.existsSync(files.request) || fs.existsSync(journal(root))) {
    throw new Error('Cambió la actualización disponible. Vuelve a comprobar la versión.');
  }
  const report = (state, message) => writeJsonAtomic(files.installStatus, {
    state, message, version: m.version, updatedAt: new Date().toISOString(), light: true,
  });
  report('installing', 'Preparando los archivos de la pantalla…');
  try {
    const tx = await target({ ...paths, packagePath: feed.packagePath }, m);
    await step(tx, 'stage');
    if (await busy()) throw new Error('Termina la captura en curso antes de actualizar.');
    await activate(root, installed, m, tx);
    report('completed', 'Actualización web instalada.');
  } catch (error) {
    report('error', error.message);
    throw error;
  }
}

module.exports = { install, recover, activate };
