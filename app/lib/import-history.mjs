import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const IMAGE_EXT = /\.(?:png|jpe?g|webp)$/i;

const plain = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value) => typeof value === 'string' ? value : '';
const firstText = (...values) => values.find((value) => typeof value === 'string' && value.trim() !== '') ?? '';
const copy = (value) => structuredClone(value);

function normalizeVerdict(value, { evidence = false } = {}) {
  const verdict = String(value ?? '').trim().toLowerCase();
  if (['adopted', 'kept', 'pending', 'rejected'].includes(verdict)) return verdict;
  if (verdict === 'evidence' || evidence) return 'pending';
  if (['selected', 'approved'].includes(verdict)) return 'kept';
  if (['reject', 'discarded', 'discard', 'deleted'].includes(verdict)) return 'rejected';
  return 'pending';
}

function within(root, target) {
  let from = root;
  let to = target;
  if (process.platform === 'win32') {
    from = from.toLowerCase();
    to = to.toLowerCase();
  }
  const rel = path.relative(from, to);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function makeTree(dir) {
  const lexical = path.resolve(dir);
  let real = null;
  try { real = fs.realpathSync.native(lexical); } catch {}
  return { lexical, real };
}

// A record may name a missing file, but its nearest existing ancestor must
// still resolve inside the same allowed tree. Never touch a path before this.
function locateIn(raw, base, trees) {
  if (typeof raw !== 'string' || !raw || raw.includes('\0')) {
    return { ok: false, reason: 'invalid-path' };
  }
  const absolute = path.resolve(base, raw);
  const tree = trees.find((item) => within(item.lexical, absolute));
  if (!tree) return { ok: false, reason: 'outside-root' };
  if (!tree.real) return { ok: true, path: absolute, real: null, exists: false };
  let real;
  try {
    real = fs.realpathSync.native(absolute);
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
      return { ok: false, reason: 'unsafe-path' };
    }
    let ancestor = path.dirname(absolute);
    while (within(tree.lexical, ancestor)) {
      try {
        const realAncestor = fs.realpathSync.native(ancestor);
        if (!within(tree.real, realAncestor)) return { ok: false, reason: 'outside-root' };
        return { ok: true, path: absolute, real: null, exists: false };
      } catch (ancestorError) {
        if (ancestorError?.code !== 'ENOENT' && ancestorError?.code !== 'ENOTDIR') {
          return { ok: false, reason: 'unsafe-path' };
        }
      }
      const next = path.dirname(ancestor);
      if (next === ancestor) break;
      ancestor = next;
    }
    return { ok: false, reason: 'outside-root' };
  }
  if (!within(tree.real, real)) return { ok: false, reason: 'outside-root' };
  return { ok: true, path: absolute, real, exists: true };
}

function inspectFile(located) {
  if (!located.ok) return { status: located.reason };
  if (!located.exists || !located.real) return { status: 'missing' };
  try {
    const stat = fs.statSync(located.real);
    if (!stat.isFile()) return { status: 'invalid-file' };
    return { status: 'ok' };
  } catch {
    return { status: 'missing' };
  }
}

function readLocated(located) {
  const inspected = inspectFile(located);
  if (inspected.status !== 'ok') return inspected;
  try { return { status: 'ok', text: fs.readFileSync(located.real, 'utf8') }; }
  catch { return { status: 'invalid-file' }; }
}

function readJsonFile(located) {
  const read = readLocated(located);
  if (read.status !== 'ok') return read;
  try { return { status: 'ok', value: JSON.parse(read.text) }; }
  catch { return { status: 'invalid-json' }; }
}

function listDirectory(located) {
  const inspected = inspectFile(located);
  if (inspected.status === 'invalid-file') {
    try {
      if (!fs.statSync(located.real).isDirectory()) return inspected;
      return { status: 'ok', names: fs.readdirSync(located.real).sort() };
    } catch {
      return { status: 'missing' };
    }
  }
  if (inspected.status !== 'ok') return inspected;
  return { status: 'invalid-file' };
}

function digestAt(located) {
  if (inspectFile(located).status !== 'ok') return '';
  try { return crypto.createHash('sha256').update(fs.readFileSync(located.real)).digest('hex'); }
  catch { return ''; }
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!plain(value)) return JSON.stringify(value) ?? 'null';
  return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function sidecarMetadata(sidecar) {
  const generation = plain(sidecar?.sop?.generation) ? sidecar.sop.generation : null;
  const source = plain(sidecar?.vars)
    ? sidecar.vars
    : plain(generation?.effective_vars) ? generation.effective_vars : {};
  const params = copy(source);
  return {
    params,
    prompt: firstText(sidecar?.prompt, params.prompt, generation?.prompt),
    generation,
  };
}

function sameDirectory(left, right) {
  const a = path.dirname(path.resolve(left));
  const b = path.dirname(path.resolve(right));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Read legacy history without changing any source file.
 * The DSH shared tree is derived from the documented SOP layout
 * (<DSH>/docs/生图SOP), so a supplied root can be redirected for tests.
 */
export function scanHistory({ studioRoot, sopRoot, communityRoot } = {}) {
  studioRoot = path.resolve(studioRoot ?? '');
  sopRoot = path.resolve(sopRoot ?? '');
  communityRoot = path.resolve(communityRoot ?? path.join(os.homedir(), '.dsh-comfyui-workbench'));
  const dshRoot = path.resolve(sopRoot, '..', '..');
  const studioTree = makeTree(studioRoot);
  const sopTree = makeTree(sopRoot);
  const dshTree = makeTree(dshRoot);
  const communityTree = makeTree(communityRoot);

  const report = {
    counts: Object.fromEntries(['studio', 'sop', 'community'].map((source) => [
      source, { scanned: 0, imported: 0, missing: 0, skipped: 0, duplicates: 0, conflicts: 0 },
    ])),
    missing: [],
    duplicates: [],
    conflicts: [],
    skipped: [],
    removed: [],
  };
  const rows = [];
  const byId = new Map();

  const missing = (source, field, ref) => {
    report.counts[source].missing += 1;
    report.missing.push(ref === undefined ? { source, field } : { source, ref, field });
  };
  const skip = (source, field, reason, ref) => {
    report.counts[source].skipped += 1;
    report.skipped.push(ref === undefined ? { source, field, reason } : { source, ref, field, reason });
  };
  const conflict = (source, sourceId, field, reason) => {
    report.counts[source].conflicts += 1;
    report.conflicts.push(reason ? { source, sourceId, field, reason } : { source, sourceId, field });
  };
  const accept = (row) => {
    const previous = byId.get(row.sourceId);
    if (previous) {
      if (previous.source === row.source && canonical(previous) === canonical(row)) {
        report.counts[row.source].duplicates += 1;
        report.duplicates.push({ source: row.source, sourceId: row.sourceId, kind: 'exact' });
      } else {
        if (previous.source === row.source) {
          report.counts[row.source].duplicates += 1;
          report.duplicates.push({ source: row.source, sourceId: row.sourceId, kind: 'value' });
        }
        conflict(row.source, row.sourceId, 'record', previous.source === row.source ? undefined : 'source-id');
      }
      return;
    }
    byId.set(row.sourceId, row);
    rows.push(row);
    report.counts[row.source].imported += 1;
  };

  // ── Studio jobs and their render sidecars ────────────────────────────────
  const jobsLocated = locateIn('jobs.json', studioRoot, [studioTree]);
  const jobsRead = readJsonFile(jobsLocated);
  let jobs = [];
  if (jobsRead.status === 'missing') missing('studio', 'jobs.json');
  else if (jobsRead.status !== 'ok') skip('studio', 'jobs.json', jobsRead.status);
  else {
    jobs = Array.isArray(jobsRead.value) ? jobsRead.value : jobsRead.value?.jobs;
    if (!Array.isArray(jobs)) {
      jobs = [];
      skip('studio', 'jobs.json', 'invalid-schema');
    }
  }

  for (const [jobIndex, job] of jobs.entries()) {
    if (!plain(job) || !Array.isArray(job.images)) {
      skip('studio', 'job', 'invalid-record', `job:${jobIndex}`);
      continue;
    }
    const jobId = text(job.id);
    const safeJobId = jobId && !path.isAbsolute(jobId) && path.basename(jobId) === jobId && jobId !== '.' && jobId !== '..';
    const folderPath = safeJobId ? path.join(studioRoot, 'renders', jobId) : '';
    const folder = safeJobId ? locateIn(folderPath, studioRoot, [studioTree]) : null;
    let names = [];
    if (!folder) {
      skip('studio', 'render-dir', 'invalid-path', `job:${jobIndex}`);
    } else {
      const listing = listDirectory(folder);
      if (listing.status === 'missing') missing('studio', 'render-dir', `job:${jobIndex}`);
      else if (listing.status !== 'ok') skip('studio', 'render-dir', listing.status, `job:${jobIndex}`);
      else names = listing.names;
    }
    const matchesImage = (name, image) => {
      if (!plain(image) || typeof image.image_id !== 'string' || !image.image_id.trim()) return false;
      const stem = name.replace(/\.[^.]+$/, '');
      if (stem === image.image_id) return true;
      const batchId = text(image.batch_id);
      const tail = image.image_id.split('-').at(-1);
      return Boolean(batchId && tail && stem.startsWith(`${batchId}_`) && stem.endsWith(`_${tail.padStart(2, '0')}`));
    };
    const candidates = [];
    for (const [entryIndex, name] of names.entries()) {
      if (!IMAGE_EXT.test(name) || !folder || !job.images.some((image) => matchesImage(name, image))) continue;
      const located = locateIn(path.join(folder.path, name), studioRoot, [studioTree]);
      if (!located.ok) {
        skip('studio', 'image', located.reason, `job:${jobIndex}/entry:${entryIndex}`);
        continue;
      }
      if (!located.exists) continue;
      if (inspectFile(located).status !== 'ok') {
        skip('studio', 'image', 'invalid-file', `job:${jobIndex}/entry:${entryIndex}`);
        continue;
      }
      const sidecarLocated = locateIn(`${located.path}.json`, studioRoot, [studioTree]);
      const sidecar = sidecarLocated.ok ? readJsonFile(sidecarLocated) : sidecarLocated;
      candidates.push({ name, located, sidecar });
    }
    for (const [imageIndex, image] of job.images.entries()) {
      report.counts.studio.scanned += 1;
      if (!plain(image) || typeof image.image_id !== 'string' || !image.image_id.trim()) {
        skip('studio', 'image', 'missing-id', `job:${jobIndex}/image:${imageIndex}`);
        continue;
      }
      const imageId = image.image_id;
      const matches = candidates.filter((candidate) => {
        if (candidate.sidecar?.status === 'ok' && candidate.sidecar.value?.sop?.image_id === imageId) return true;
        return matchesImage(candidate.name, image);
      });
      if (matches.length > 1) conflict('studio', imageId, 'image', 'ambiguous');
      const chosen = matches[0] ?? null;
      let sidecarRead = chosen?.sidecar;
      if (!chosen) {
        missing('studio', 'image', imageId);
        sidecarRead = null;
      } else {
        if (sidecarRead?.status !== 'ok') {
          if (sidecarRead?.status === 'missing') missing('studio', 'sidecar', imageId);
          else skip('studio', 'sidecar', sidecarRead?.status ?? 'missing', imageId);
          sidecarRead = null;
        }
        if (!sidecarRead) sidecarRead = { status: 'ok', value: null };
      }
      const sidecar = sidecarRead?.value ?? null;
      const metadata = sidecarMetadata(sidecar);
      const params = metadata.params;
      const jobParams = {
        negative: job.negative,
        template: job.template,
        loras: job.loras,
        count: job.count,
      };
      for (const [key, value] of Object.entries(jobParams)) {
        if (params[key] === undefined && value !== undefined) params[key] = copy(value);
      }
      const available = Boolean(chosen) && sidecarRead?.status === 'ok';
      const pathValue = available ? chosen.located.path : '';
      accept({
        source: 'studio',
        sourceId: imageId,
        imageId,
        project: firstText(job.project, job.project_slug, image.project) || 'studio',
        prompt: firstText(job.prompt, sidecar?.prompt, params.prompt),
        workflow: firstText(sidecar?.workflowId, sidecar?.workflow?.id, job.template),
        recipe: firstText(sidecar?.sop?.recipe_id, sidecar?.recipe_id, job.recipe_id, image.recipe_id, job.recipe),
        verdict: job.verdict !== undefined || image.verdict !== undefined
          ? normalizeVerdict(job.verdict ?? image.verdict)
          : (image.selected === true || job.selected === true ? 'adopted' : 'pending'),
        note: firstText(job.notes, job.note, image.notes, sidecar?.notes),
        path: pathValue,
        digest: available ? digestAt(chosen.located) : '',
        seed: sidecar?.seed ?? params.seed ?? params.noise_seed ?? image.seed ?? job.seed ?? null,
        params,
      });
    }
  }

  // ── SOP registry, batches, artifacts and their associated sidecars ───────
  const registryLocated = locateIn('registry.json', sopRoot, [sopTree]);
  const registryRead = readJsonFile(registryLocated);
  const recipes = new Map();
  if (registryRead.status === 'missing') missing('sop', 'registry.json');
  else if (registryRead.status !== 'ok') skip('sop', 'registry.json', registryRead.status);
  else if (!plain(registryRead.value) || !Array.isArray(registryRead.value.recipes)) {
    skip('sop', 'registry.json', 'invalid-schema');
  } else {
    for (const recipe of registryRead.value.recipes) {
      if (plain(recipe) && typeof recipe.id === 'string' && recipe.id && !recipes.has(recipe.id)) {
        recipes.set(recipe.id, recipe);
      }
    }
  }

  const batchesLocated = locateIn('batches', sopRoot, [sopTree]);
  const batchesDir = listDirectory(batchesLocated);
  if (batchesDir.status === 'missing') missing('sop', 'batches');
  else if (batchesDir.status !== 'ok') skip('sop', 'batches', batchesDir.status);
  for (const [fileIndex, name] of (batchesDir.names ?? []).entries()) {
    if (!name.toLowerCase().endsWith('.json')) continue;
    const batchLocated = locateIn(path.join(batchesLocated.path, name), sopRoot, [sopTree]);
    const batchRead = readJsonFile(batchLocated);
    if (batchRead.status !== 'ok') {
      if (batchRead.status === 'missing') missing('sop', 'batch', `file:${fileIndex}`);
      else skip('sop', 'batch', batchRead.status, `file:${fileIndex}`);
      continue;
    }
    const batch = batchRead.value;
    if (!plain(batch) || !Array.isArray(batch.artifacts)) {
      skip('sop', 'batch', 'invalid-schema', `file:${fileIndex}`);
      continue;
    }
    for (const [artifactIndex, artifact] of batch.artifacts.entries()) {
      report.counts.sop.scanned += 1;
      if (!plain(artifact) || typeof artifact.image_id !== 'string' || !artifact.image_id.trim()) {
        skip('sop', 'artifact', 'missing-id', `file:${fileIndex}/artifact:${artifactIndex}`);
        continue;
      }
      const imageId = artifact.image_id;
      const sourceId = `sop:${imageId}`;
      const disposition = String(artifact.disposition ?? '').toLowerCase();
      if (artifact.removed_at != null
        || ['quarantined', 'deleted'].includes(disposition)
        || artifact.quarantine_path || artifact.permanent_deleted === true) {
        report.counts.sop.skipped += 1;
        report.removed.push({ source: 'sop', imageId, reason: ['quarantined', 'deleted'].includes(disposition) ? disposition : 'removed' });
        continue;
      }
      const imageLocated = locateIn(artifact.path, sopRoot, [dshTree]);
      if (!imageLocated.ok) {
        skip('sop', 'image', imageLocated.reason, imageId);
        continue;
      }
      if (!IMAGE_EXT.test(imageLocated.path)) {
        skip('sop', 'image', 'invalid-type', imageId);
        continue;
      }
      const imageInspection = inspectFile(imageLocated);
      if (imageInspection.status !== 'ok' && imageInspection.status !== 'missing') {
        skip('sop', 'image', imageInspection.status, imageId);
        continue;
      }
      const available = imageInspection.status === 'ok';
      if (!available) {
        missing('sop', 'image', imageId);
        missing('sop', 'sidecar', imageId);
      }

      let sidecar = null;
      if (available) {
        const rawSidecar = firstText(artifact.sidecar, `${imageLocated.path}.json`);
        const resolvedSidecar = path.resolve(sopRoot, rawSidecar);
        if (path.extname(resolvedSidecar).toLowerCase() !== '.json' || !sameDirectory(resolvedSidecar, imageLocated.path)) {
          skip('sop', 'sidecar', 'invalid-association', imageId);
        } else {
          const sidecarLocated = locateIn(rawSidecar, sopRoot, [dshTree]);
          if (!sidecarLocated.ok) skip('sop', 'sidecar', sidecarLocated.reason, imageId);
          else {
            const sidecarRead = readJsonFile(sidecarLocated);
            if (sidecarRead.status === 'missing') missing('sop', 'sidecar', imageId);
            else if (sidecarRead.status !== 'ok') skip('sop', 'sidecar', sidecarRead.status, imageId);
            else sidecar = sidecarRead.value;
          }
        }
      }
      const metadata = sidecarMetadata(sidecar);
      const recipeId = firstText(artifact.recipe_id, sidecar?.sop?.recipe_id, sidecar?.recipe_id);
      const registryRecipe = recipes.get(recipeId);
      const originalVerdict = String(artifact.verdict ?? '').trim();
      let note = text(artifact.notes);
      if (originalVerdict.toLowerCase() === 'evidence') {
        note = `${note ? `${note}\n` : ''}original_verdict:${originalVerdict}`;
      }
      accept({
        source: 'sop',
        sourceId,
        imageId,
        project: firstText(batch.project_slug, artifact.project_slug) || 'legacy',
        prompt: firstText(sidecar?.prompt, metadata.params.prompt, metadata.prompt, artifact.prompt),
        workflow: firstText(sidecar?.workflowId, sidecar?.workflow?.id, registryRecipe?.template_id, artifact.workflowId),
        recipe: recipeId,
        verdict: normalizeVerdict(artifact.verdict, { evidence: true }),
        note,
        path: available ? imageLocated.path : '',
        digest: firstText(artifact.image_sha256) || (available ? digestAt(imageLocated) : ''),
        seed: artifact.seed ?? sidecar?.seed ?? metadata.params.seed ?? metadata.params.noise_seed ?? metadata.generation?.seed ?? null,
        params: metadata.params,
      });
    }
  }

  // ── Community JSONL index; records are events, not unique images ─────────
  const assetsLocated = locateIn('assets.jsonl', communityRoot, [communityTree]);
  const assetsRead = assetsLocated.ok ? inspectFile(assetsLocated) : { status: assetsLocated.reason };
  if (assetsRead.status === 'missing') missing('community', 'assets.jsonl');
  else if (assetsRead.status !== 'ok') skip('community', 'assets.jsonl', assetsRead.status);
  else {
    let contents = '';
    try { contents = fs.readFileSync(assetsLocated.real, 'utf8'); }
    catch { skip('community', 'assets.jsonl', 'invalid-file'); }
    if (contents) {
      const lines = contents.split(/\r?\n/);
      for (const [lineIndex, line] of lines.entries()) {
        if (!line.trim()) continue;
        const lineNumber = lineIndex + 1;
        const ref = `line:${lineNumber}`;
        report.counts.community.scanned += 1;
        let record;
        try { record = JSON.parse(line); }
        catch {
          skip('community', 'record', 'invalid-json', ref);
          continue;
        }
        if (!plain(record)) {
          skip('community', 'record', 'invalid-record', ref);
          continue;
        }
        const fingerprint = crypto.createHash('sha256').update(canonical(record)).digest('hex');
        const sourceId = `community:${fingerprint}`;
        const imageLocated = locateIn(record.path, communityRoot, [communityTree, dshTree]);
        if (!imageLocated.ok) {
          skip('community', 'image', imageLocated.reason, ref);
          continue;
        }
        if (!IMAGE_EXT.test(imageLocated.path)) {
          skip('community', 'image', 'invalid-type', ref);
          continue;
        }
        const imageInspection = inspectFile(imageLocated);
        if (imageInspection.status !== 'ok' && imageInspection.status !== 'missing') {
          skip('community', 'image', imageInspection.status, ref);
          continue;
        }
        const available = imageInspection.status === 'ok';
        if (!available) {
          missing('community', 'image', sourceId);
          missing('community', 'sidecar', sourceId);
        }
        let sidecar = null;
        if (available) {
          const sidecarLocated = locateIn(`${imageLocated.path}.json`, path.dirname(imageLocated.path), [communityTree, dshTree]);
          if (!sidecarLocated.ok) skip('community', 'sidecar', sidecarLocated.reason, ref);
          else {
            const sidecarRead = readJsonFile(sidecarLocated);
            if (sidecarRead.status === 'missing') missing('community', 'sidecar', sourceId);
            else if (sidecarRead.status !== 'ok') skip('community', 'sidecar', sidecarRead.status, ref);
            else if (!plain(sidecarRead.value)) skip('community', 'sidecar', 'invalid-schema', ref);
            else sidecar = sidecarRead.value;
          }
        }
        const metadata = sidecarMetadata(sidecar);
        const params = metadata.params;
        if (Object.keys(params).length === 0 && plain(record.vars)) {
          Object.assign(params, copy(record.vars));
        }
        accept({
          source: 'community',
          sourceId,
          imageId: firstText(record.promptId, record.digest, sidecar?.comfy?.promptId, fingerprint),
          project: 'community',
          prompt: firstText(sidecar?.prompt, params.prompt, record.prompt),
          workflow: firstText(sidecar?.workflowId, sidecar?.workflow?.id, record.workflowId),
          recipe: firstText(sidecar?.sop?.recipe_id, sidecar?.recipe_id, record.recipe_id, record.recipe),
          verdict: normalizeVerdict(record.verdict),
          note: firstText(record.notes, record.note, sidecar?.notes),
          path: available ? imageLocated.path : '',
          digest: firstText(record.digest) || (available ? digestAt(imageLocated) : ''),
          seed: sidecar?.seed ?? params.seed ?? params.noise_seed ?? record.seed ?? null,
          params,
        });
      }
    }
  }

  return { rows, report };
}
