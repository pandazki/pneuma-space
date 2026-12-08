import { CAPABILITIES, MAX_PACKAGE_MIB, type Actor, type AppPackage, type AppRow, type AppSnapshot, type Artifact, type Manifest, type PackageFile, fail, packageBytes } from './model.ts';
import { authorizeApp } from './auth.ts';
import { cellValue, audit, usedStorage } from './directory.ts';
import { nextSchedule } from './cron.ts';
import { expectKind, statedEphemeral } from './ephemeral.ts';
import { managerChange, mustName } from './manager.ts';
import { signR2 } from './s3.ts';
import { id, integer, record, safePath, sha, text } from './util.ts';

const MiB = 1024 * 1024;
/** runner/package.mjs refuses a larger package, and ADR 0054 keeps that runner image. */
const BOOT_LIMIT = 4 * MiB;
function packageLimit(env: Env): number {
  return packageBytes(env) ?? fail(503, 'package_config', 'PNEUMA_SPACE_PACKAGE_MIB must be a whole number from 1 to ' + MAX_PACKAGE_MIB + '.');
}
function fits(bytes: number, limit: number, what: string): void {
  if (bytes > limit) fail(413, 'package_too_large', what + ' is ' + Math.ceil(bytes / MiB * 10) / 10 + ' MiB; the limit is ' + limit / MiB + ' MiB.');
}
/** A Node app boots its files outside the static directory, and its whole package without one (ADR 0050). */
function bootFits(bytes: number, dir: string | undefined): void {
  fits(bytes, BOOT_LIMIT, dir ? 'The code outside ' + dir + '/, which the runner boots,' : 'The package, which the runner boots whole without a static directory,');
}
export function parseManifest(value: unknown): Manifest {
  const input = record(value);
  if (Object.keys(input).some(k => !['contract', 'runtime', 'entry', 'capabilities'].includes(k))) fail(400, 'manifest', 'Unknown manifest field.');
  if (input.contract !== 'pneuma-space.cf/1' || !['node', 'static'].includes(String(input.runtime))) fail(400, 'manifest', 'Unsupported application contract or runtime.');
  const runtime = input.runtime === 'node' ? 'node' : 'static';
  const entry = safePath(input.entry ?? (runtime === 'node' ? 'app.mjs' : 'public/index.html'));
  const raw = record(input.capabilities ?? {});
  const capabilities: Manifest['capabilities'] = {};
  for (const [name, declaration] of Object.entries(raw)) {
    if (!Object.hasOwn(CAPABILITIES, name)) fail(400, 'capability', 'Unknown capability: ' + name);
    const config = record(declaration);
    if (name === 'static') {
      if (Object.keys(config).some(k => k !== 'dir')) fail(400, 'static', 'Unknown static option.');
      capabilities.static = { dir: safePath(config.dir ?? 'public') };
    } else if (name === 'cron') {
      if (Object.keys(config).some(k => k !== 'triggers')) fail(400, 'cron', 'Unknown trigger option.');
      const triggers: Record<string, { schedule?: string }> = {};
      const entries = Object.entries(record(config.triggers));
      if (entries.length > 16) fail(400, 'cron', 'At most 16 triggers are allowed.');
      for (const [trigger, options] of entries) {
        if (!/^[a-z][a-z0-9-]{0,39}$/.test(trigger)) fail(400, 'cron', 'Invalid trigger name.');
        const item = record(options);
        if (Object.keys(item).some(k => k !== 'schedule')) fail(400, 'cron', 'Unknown trigger option.');
        if (item.schedule === undefined) triggers[trigger] = {};
        else {
          const schedule = text(item.schedule, 'schedule', 100);
          nextSchedule(schedule, Date.now());
          triggers[trigger] = { schedule };
        }
      }
      capabilities.cron = { triggers };
    } else if (name === 'identity') {
      if (Object.keys(config).some(k => k !== 'required') || (config.required !== undefined && typeof config.required !== 'boolean')) fail(400, 'identity', 'Invalid identity declaration.');
      capabilities.identity = config.required === undefined ? {} : { required: config.required };
    } else {
      if (Object.keys(config).length) fail(400, 'capability', 'Capability declaration must be empty.');
      Object.assign(capabilities, { [name]: {} });
    }
  }
  if (runtime === 'static' && (Object.keys(capabilities).some(k => k !== 'static') || !capabilities.static)) fail(400, 'runtime', 'Static sites declare only static assets.');
  const manifest: Manifest = { contract: 'pneuma-space.cf/1', runtime, entry, capabilities };
  if (JSON.stringify(manifest).length > 4096) fail(400, 'manifest', 'Manifest is too large.');
  return manifest;
}
export function parsePackage(value: unknown): AppPackage {
  const input = record(value), manifest = parseManifest(input.manifest);
  if (Object.keys(input).some(k => !['manifest', 'files'].includes(k)) || !Array.isArray(input.files) || !input.files.length || input.files.length > 256) fail(400, 'package', 'Package must contain 1–256 files.');
  const seen = new Set<string>(), files: PackageFile[] = [];
  for (const value of input.files) {
    const file = record(value), path = safePath(file.path);
    if (seen.has(path)) fail(400, 'package', 'Duplicate package path.');
    seen.add(path);
    // Not /^(?:[A-Za-z0-9+/]{4})*…$/: its backtracking overflows V8's stack on a body of about 5 MiB.
    if (typeof file.body !== 'string' || file.body.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.body)) fail(400, 'package', 'File body must be base64.');
    files.push({ path, body: file.body, contentType: text(file.contentType ?? 'application/octet-stream', 'content type', 150) });
  }
  if (manifest.runtime === 'node' && !seen.has(manifest.entry)) fail(400, 'entry', 'Application entry file is missing.');
  if (manifest.capabilities.static && !files.some(file => file.path.startsWith(manifest.capabilities.static!.dir + '/'))) fail(400, 'static', 'No static files were found.');
  return { manifest, files };
}
export async function readPackage(env: Env, artifact: Artifact): Promise<AppPackage> {
  fits(artifact.bytes, packageLimit(env), 'The package');
  return checkPackage(await env.PNEUMA_SPACE_ARTIFACTS.get(artifact.key), artifact);
}
/** The bytes are unreachable once decoded and the text once parsed, so at most two copies of the package are alive. */
async function packageValue(object: R2ObjectBody, digest: string): Promise<unknown> {
  const json = await packageText(object, digest);
  try { return JSON.parse(json); } catch { return fail(400, 'package', 'Package is not valid JSON.'); }
}
async function packageText(object: R2ObjectBody, digest: string): Promise<string> {
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (await sha(bytes) !== digest) fail(409, 'digest', 'Package checksum does not match.');
  return new TextDecoder().decode(bytes);
}
async function checkPackage(object: R2ObjectBody | null, artifact: Artifact): Promise<AppPackage> {
  if (!object || object.size !== artifact.bytes) fail(409, 'artifact', 'Application package is missing or has changed.');
  const parsed = parsePackage(await packageValue(object, artifact.digest));
  if (JSON.stringify(parsed.manifest) !== JSON.stringify(artifact.manifest)) fail(409, 'manifest', 'Package manifest does not match its release.');
  return parsed;
}
export async function beginUpload(env: Env, actor: Actor, app: AppRow, body: Record<string, unknown>, named: string | null): Promise<unknown> {
  const manifest = parseManifest(body.manifest), digest = text(body.digest, 'digest', 64);
  if (!/^[a-f0-9]{64}$/.test(digest)) fail(400, 'digest', 'Use a SHA-256 digest.');
  const bytes = integer(body.bytes, 'package size', 1, Number.MAX_SAFE_INTEGER), ephemeral = statedEphemeral(body.ephemeral);
  fits(bytes, packageLimit(env), 'The package');
  if (manifest.runtime === 'node' && !manifest.capabilities.static) bootFits(bytes, undefined);
  if (manifest.capabilities.rtc && (!env.PNEUMA_SPACE_TURN_KEY_ID || !env.PNEUMA_SPACE_TURN_API_TOKEN)) fail(409, 'rtc_unconfigured', 'TURN has not been configured.');
  // Here and not in parseManifest, which also reads releases published before ADR 0050; they boot their whole package.
  if (manifest.runtime === 'node' && manifest.capabilities.static && manifest.entry.startsWith(manifest.capabilities.static.dir + '/')) fail(400, 'entry', 'The entry must lie outside the static directory: its files are served from storage and are not in the container.');
  const snapshot = await cellValue<AppSnapshot>(env, app.id, '/inspect');
  mustName(snapshot, named);
  expectKind(snapshot, ephemeral);
  if (snapshot.status === 'purging' || snapshot.status === 'purged') fail(409, 'purging', 'Application is being purged.');
  const uploadId = id('up'), key = 'apps/' + app.id + '/uploads/' + uploadId + '.json';
  const ticket = await signR2(env, env.PNEUMA_SPACE_ARTIFACT_BUCKET, key, 'PUT', { contentType: 'application/json', contentLength: bytes, expiresSeconds: 180 });
  const now = Date.now();
  const result = await env.PNEUMA_SPACE_DB.prepare('INSERT INTO uploads(id,app_id,actor_hash,digest,bytes,manifest_json,generation,object_key,created_at,expires_at,ticket_expires_at) SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM uploads WHERE app_id=? AND expires_at>?)<20 AND EXISTS(SELECT 1 FROM apps WHERE id=? AND purged_at IS NULL) AND ' + usedStorage('?') + '+?<=(SELECT storage_limit FROM tenants WHERE id=?)').bind(uploadId, app.id, actor.hash, digest, bytes, JSON.stringify(manifest), snapshot.generation, key, now, now + 600000, ticket.expiresAt, app.id, now, app.id, app.tenant_id, app.tenant_id, bytes, app.tenant_id).run();
  if (!result.meta.changes) {
    const live = await env.PNEUMA_SPACE_DB.prepare('SELECT count(*) AS count FROM uploads WHERE app_id=? AND expires_at>?').bind(app.id, now).first<{ count: number }>();
    if ((live?.count ?? 0) >= 20) fail(429, 'upload_limit', 'Too many pending uploads. Wait for older tickets to expire.');
    fail(409, 'storage_quota', 'The space has reached its storage limit.');
  }
  const current = await cellValue<AppSnapshot>(env, app.id, '/inspect');
  if (current.generation !== snapshot.generation || current.status === 'purging' || current.status === 'purged') fail(409, 'app_changed', 'Application changed while preparing this upload.');
  return { uploadId, ...ticket };
}
export async function artifactPurgeDeadline(env: Env, appId: string): Promise<number | null> {
  const row = await env.PNEUMA_SPACE_DB.prepare('SELECT max(ticket_expires_at) AS expires FROM uploads WHERE app_id=?').bind(appId).first<{ expires: number | null }>();
  return row?.expires ? row.expires + 2000 : null;
}
export async function artifactUsage(env: Env, appId: string) {
  const row = await env.PNEUMA_SPACE_DB.prepare('SELECT (SELECT coalesce(sum(bytes),0) FROM uploads WHERE app_id=a.id) AS bytes,(SELECT count(*) FROM uploads WHERE app_id=a.id) AS uploads FROM apps a WHERE a.id=?').bind(appId).first<{ bytes: number; uploads: number }>();
  if (!row) fail(404, 'app_not_found', 'Application not found.');
  return { bytes: row.bytes, uploads: row.uploads };
}
/**
 * Deletes what neither a kept release nor an upload still in its publication window uses (ADR 0056): upload
 * records past that window, their staged packages, and the R2 directories of other digests. Objects go before
 * the rows that count them, so a failure leaves nothing uncounted, and the next publication deletes the rest.
 */
export async function pruneArtifacts(env: Env, appId: string, kept: ReadonlySet<string>): Promise<void> {
  const now = Date.now(), bucket = env.PNEUMA_SPACE_ARTIFACTS, keptJson = JSON.stringify([...kept]);
  const rows = (await env.PNEUMA_SPACE_DB.prepare('SELECT digest,object_key,expires_at FROM uploads WHERE app_id=?').bind(appId).all<{ digest: string; object_key: string; expires_at: number }>()).results;
  const used = new Set([...kept, ...rows.filter(row => row.expires_at >= now).map(row => row.digest)]);
  const staged = rows.filter(row => row.expires_at < now && !kept.has(row.digest)).map(row => row.object_key);
  for (let i = 0; i < staged.length; i += 1000) await bucket.delete(staged.slice(i, i + 1000));
  const root = 'apps/' + appId + '/artifacts/';
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix: root, delimiter: '/', cursor });
    for (const prefix of listed.delimitedPrefixes) if (!used.has(prefix.slice(root.length, -1))) await deleteUnder(bucket, prefix);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  await env.PNEUMA_SPACE_DB.prepare('DELETE FROM uploads WHERE app_id=? AND expires_at<? AND digest NOT IN (SELECT value FROM json_each(?))').bind(appId, now, keptJson).run();
}
async function deleteUnder(bucket: R2Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor });
    if (listed.objects.length) await bucket.delete(listed.objects.map(object => object.key));
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}
export async function publishUpload(env: Env, actor: Actor, app: AppRow, body: Record<string, unknown>, named: string | null, operation: string): Promise<unknown> {
  const uploadId = text(body.uploadId, 'upload', 80), ephemeral = statedEphemeral(body.ephemeral), manager = managerChange(body.manager);
  const result = await cellValue<AppSnapshot>(env, app.id, '/publish-upload', { actor, uploadId, ephemeral, manager, named, idempotencyKey: operation });
  await audit(env, actor, 'app.publish', app.tenant_id, app.id, 'ok', { release: result.current?.number, ...(manager && { manager }), ...(named && { namedManager: named }) });
  return result;
}
/** `admit` runs once the upload is known and before anything is written, so a refusal changes nothing. */
export async function prepareUploadArtifact(env: Env, actor: Actor, appId: string, uploadInput: unknown, generation: number, admit: () => void): Promise<Artifact> {
  const uploadId = text(uploadInput, 'upload', 80);
  const upload = await env.PNEUMA_SPACE_DB.prepare('SELECT * FROM uploads WHERE id=? AND app_id=? AND actor_hash=?').bind(uploadId, appId, actor.hash).first<{ digest: string; bytes: number; manifest_json: string; object_key: string; generation: number; expires_at: number }>();
  if (!upload) fail(404, 'upload', 'Upload not found.');
  if (upload.generation !== generation) fail(409, 'retired', 'Application changed after this upload began.');
  admit();
  const manifest = parseManifest(JSON.parse(upload.manifest_json)), dir = manifest.capabilities.static?.dir;
  fits(upload.bytes, packageLimit(env), 'The package');
  if (manifest.runtime === 'node' && !dir) bootFits(upload.bytes, undefined);
  const key = 'apps/' + appId + '/artifacts/' + upload.digest + '/package.json';
  const artifact: Artifact = { digest: upload.digest, bytes: upload.bytes, key, manifest };
  const stored = await env.PNEUMA_SPACE_ARTIFACTS.get(key);
  let pkg: AppPackage;
  if (stored) pkg = await checkPackage(stored, artifact);
  else {
    if (upload.expires_at < Date.now()) fail(409, 'upload_expired', 'Upload has expired.');
    const object = await env.PNEUMA_SPACE_ARTIFACTS.get(upload.object_key);
    if (!object || object.size !== upload.bytes) fail(409, 'upload_missing', 'Package upload is missing or has an unexpected size.');
    pkg = parsePackage(await packageValue(object, upload.digest));
    if (JSON.stringify(pkg.manifest) !== JSON.stringify(manifest)) fail(409, 'manifest', 'Uploaded manifest does not match.');
    await authorizeApp(env, actor, appId, 'publish');
  }
  let code: Promise<unknown> | null = null;
  if (dir && manifest.runtime === 'node') {
    const files = pkg.files.filter(file => !file.path.startsWith(dir + '/'));
    // The bodies alone are a lower bound, so an oversized code package is refused before it is serialized beside the parsed one.
    bootFits(files.reduce((sum, file) => sum + file.body.length, 0), dir);
    const bytes = new TextEncoder().encode(JSON.stringify({ manifest: pkg.manifest, files }));
    bootFits(bytes.length, dir);
    const digest = await sha(bytes);
    // Named by its own digest: the same upload published again after its encoding changed gets a new object, not a stale one.
    artifact.code = { key: 'apps/' + appId + '/artifacts/' + artifact.digest + '/code/' + digest + '.json', digest };
    code = env.PNEUMA_SPACE_ARTIFACTS.put(artifact.code.key, bytes, { httpMetadata: { contentType: 'application/json' }, onlyIf: { etagDoesNotMatch: '*' } });
  }
  // The writes are create-only under the digest, so their order does not matter, and in sequence their R2 round trips add up. All settle before a failure answers.
  // The package is copied as a stream, so its bytes are not held beside the parsed files; R2 refuses a body whose SHA-256 is not the verified digest.
  // Not Uint8Array.from(atob(body), fn): it first builds a JavaScript array with one element per byte, about 25 MiB of heap for a 3 MiB file.
  const writes = await Promise.allSettled([
    stored ? null : env.PNEUMA_SPACE_ARTIFACTS.get(upload.object_key).then(object => env.PNEUMA_SPACE_ARTIFACTS.put(key, (object ?? fail(409, 'upload_missing', 'Package upload is missing or has an unexpected size.')).body, { httpMetadata: { contentType: 'application/json' }, onlyIf: { etagDoesNotMatch: '*' }, sha256: upload.digest })),
    code, ...(dir ? pkg.files.filter(file => file.path.startsWith(dir + '/')).map(file =>
      env.PNEUMA_SPACE_ARTIFACTS.put('apps/' + appId + '/artifacts/' + artifact.digest + '/static/' + file.path.slice(dir.length + 1), Uint8Array.fromBase64(file.body), { httpMetadata: { contentType: file.contentType }, onlyIf: { etagDoesNotMatch: '*' } })) : [])]);
  for (const write of writes) if (write.status === 'rejected') throw write.reason;
  return artifact;
}
/** If-None-Match compares weakly (RFC 9110 13.1.2): Cloudflare weakens the ETag of a response it compresses, so browsers send it back as W/"…". */
function notModified(tags: string | null, etag: string): boolean {
  const opaque = (tag: string) => tag.trim().replace(/^W\//, '');
  return tags !== null && (tags.trim() === '*' || tags.split(',').some(tag => opaque(tag) === opaque(etag)));
}
export async function staticResponse(env: Env, appId: string, artifact: Artifact, request: Request, pathname: string): Promise<Response | null> {
  let path: string;
  try { path = decodeURIComponent(pathname).slice(1); } catch { return null; }
  path = path.endsWith('/') || path === '' ? path + 'index.html' : path;
  if (!path || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..')) return null;
  const key = 'apps/' + appId + '/artifacts/' + artifact.digest + '/static/' + path;
  const plain = request.method === 'GET' && !request.headers.has('range');
  const whole = plain ? await env.PNEUMA_SPACE_ARTIFACTS.get(key) : null;
  const metadata = plain ? whole : await env.PNEUMA_SPACE_ARTIFACTS.head(key);
  if (!metadata) return null;
  const headers = new Headers({ 'cache-control': 'private, no-cache', 'etag': metadata.httpEtag, 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff' });
  metadata.writeHttpMetadata(headers);
  if (notModified(request.headers.get('if-none-match'), metadata.httpEtag)) { await whole?.body.cancel(); return new Response(null, { status: 304, headers }); }
  if (whole) { headers.set('content-length', String(whole.size)); return new Response(whole.body, { headers }); }
  let offset = 0, length = metadata.size, status = 200;
  const range = request.headers.get('range');
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) return new Response(null, { status: 416, headers: { 'content-range': 'bytes */' + metadata.size } });
    offset = match[1] ? Number(match[1]) : Math.max(0, metadata.size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(metadata.size - 1, Number(match[2])) : metadata.size - 1;
    if (offset >= metadata.size || end < offset) return new Response(null, { status: 416, headers: { 'content-range': 'bytes */' + metadata.size } });
    length = end - offset + 1; status = 206;
    headers.set('content-range', 'bytes ' + offset + '-' + end + '/' + metadata.size);
  }
  headers.set('content-length', String(length));
  if (request.method === 'HEAD') return new Response(null, { status, headers });
  const object = await env.PNEUMA_SPACE_ARTIFACTS.get(key, { range: { offset, length } });
  return object ? new Response(object.body, { status, headers }) : null;
}
