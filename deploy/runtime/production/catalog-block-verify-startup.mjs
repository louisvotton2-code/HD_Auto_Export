/** Read each sealed artifact in a separate networkless, read-only cgroup. */
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { pathToFileURL } from 'node:url';

const root = '/private/catalog-blocks';
const external = '/app/apps/api/dist/external/';
const locales = ['zh', 'en', 'ru'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const maxReadBytes = 512 * 2 ** 20;

function require(ok, reason) {
  if (!ok) throw Error(reason);
}

export async function requireMissingArtifact(path, reason) {
  try {
    await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw Error(reason);
}

function verifyMount(text) {
  const entries = text.split('\n').map(line => line.split(' '));
  const mounts = entries.filter(entry => entry[4] === root || entry[4]?.startsWith(root + '/'));
  require(mounts.length === 1 && mounts[0][4] === root && mounts[0][5].split(',').includes('ro'),
    'sealed tree mount must be read-only without overlays');
}

async function verify() {
  const deadline = Date.now() + 105_000;
  require(process.platform === 'linux' && process.versions.node.startsWith('24.'), 'unexpected verifier runtime');
  require(Object.values(networkInterfaces()).flat().every(address => address.internal), 'unexpected verifier network');
  verifyMount(await readFile('/proc/self/mountinfo', 'utf8'));
  const { release, epoch, quote } = JSON.parse(process.env.HD_CATALOG_STARTUP_PROOF ?? 'null');
  require(/^[a-f0-9]{40}$/.test(release) && /^[a-f0-9-]{36}$/.test(epoch) &&
    (quote === null || (/^[a-f0-9-]{36}$/.test(quote?.version) && typeof quote.rateCnyPerUsd === 'string')), 'invalid verifier identity');
  const catalogDigest = sha(await readFile(external + 'catalog.js'));
  const { blockCount, blockKey, blockPolicy, readCatalogBlockImages, readCatalogBlockOverviewFile } =
    await import(external + 'catalog-block-files.js');
  const { readFactImage, readOverviewImage } = await import(external + 'catalog-block-image.js');
  const { catalogBlockFxImageMatches } = await import(external + 'catalog-block-engine.js');
  require(blockCount === 1024, 'unexpected bucket count');
  const byLanguage = {};
  let bytesRead = 0;
  for (const locale of locales) {
    const marker = `${root}/overview/${locale}/.registered-epoch`;
    const markerStat = await lstat(marker);
    require(markerStat.isFile() && markerStat.size === 36 && await readFile(marker, 'ascii') === epoch, 'overview epoch differs');
    const h = { facts: createHash('sha256'), usd: createHash('sha256'), overview: createHash('sha256') };
    const vector = createHash('sha256');
    const row = { buckets: 0, rows: 0, factsBytes: 0, usdBytes: 0, overviewBytes: 0, matchingUsdQuote: 0,
      boundUsd: 0, boundOverview: 0 };
    for (let bucket = 0; bucket < blockCount; bucket++) {
      require(Date.now() < deadline && bytesRead <= maxReadBytes, 'verifier read window exhausted');
      const key = blockKey(bucket);
      const { meta, facts, fx } = await readCatalogBlockImages(root, locale, key);
      require(meta.epoch === epoch && meta.locale === locale && meta.key === key && meta.policy === blockPolicy,
        'facts epoch or identity differs');
      const fact = readFactImage(facts, meta);
      const files = { facts };
      if (fx) {
        require(quote && catalogBlockFxImageMatches(meta, facts, quote, fx), 'FX binding differs');
        files.usd = fx;
        row.matchingUsdQuote++;
        row.boundUsd++;
      } else {
        await requireMissingArtifact(`${root}/${locale}/${key}.usd`, 'unreadable FX artifact');
      }
      if (meta.rows) {
        const side = await readCatalogBlockOverviewFile(root, locale, key);
        require(side && readOverviewImage(side.bytes, fact.digest, meta.rows).length === meta.rows, 'overview binding differs');
        files.overview = side.bytes;
        row.boundOverview++;
      } else {
        await requireMissingArtifact(`${root}/overview/${locale}/${key}.overview`, 'empty facts have an unexpected overview file');
      }
      for (const [name, data] of Object.entries(files)) {
        bytesRead += data.length;
        require(bytesRead <= maxReadBytes, 'verifier byte limit exceeded');
        row[name + 'Bytes'] += data.length;
        h[name].update(key + ' ' + sha(data) + '\n');
      }
      vector.update(key + ' ' + meta.version + ' ' + meta.rows + '\n', 'ascii');
      row.buckets++;
      row.rows += meta.rows;
    }
    row.aggregateSha256 = Object.fromEntries(Object.entries(h).map(([name, digest]) => [name, digest.digest('hex')]));
    row.versionVectorSha256 = vector.digest('hex');
    byLanguage[locale] = row;
  }
  return { complete: true, release, epoch, fxVersion: quote?.version ?? null, catalogDigest, readOnlyMounts: [root], byLanguage,
    verifiedBuckets: Object.fromEntries(locales.map(locale => [locale, byLanguage[locale].buckets])),
    sourceRows: Object.fromEntries(locales.map(locale => [locale, byLanguage[locale].rows])) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await verify()));
  } catch {
    process.exitCode = 1;
    console.log('{"complete":false}');
  }
}
