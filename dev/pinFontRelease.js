// The `version` script in package.json runs this after npm raises the version and before it commits.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';

/**
 * @typedef {object} LinkedFonts
 * @property {string} release - Package version used in CDN font URLs in exported HTML files.
 * @property {string} sha256 - SHA-256 digest of `fonts/all` at that release.
 * @property {string} checkedAt - Package version at which `fonts/all` was last compared with `sha256`.
 */

const root = new URL('../', import.meta.url);

/**
 * Digest the names and bytes of the fonts in `fonts/all`.
 * @returns {string}
 */
export function linkedFontsDigest() {
  const hash = createHash('sha256');
  for (const name of fs.readdirSync(new URL('fonts/all/', root)).filter((file) => file.endsWith('.woff')).sort()) {
    hash.update(name).update(fs.readFileSync(new URL(`fonts/all/${name}`, root)));
  }
  return hash.digest('hex');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === import.meta.filename) {
  const pkgUrl = new URL('package.json', root);
  /** @type {{name: string, version: string, linkedFonts: LinkedFonts}} */
  const pkg = JSON.parse(fs.readFileSync(pkgUrl, 'utf8'));
  const sha256 = linkedFontsDigest();
  // A pinned release that never reached npm would leave every font link dead, whether or not a font has changed since.
  const pinned = await fetch(`https://cdn.jsdelivr.net/npm/${pkg.name}@${pkg.linkedFonts.release}/package.json`, { method: 'HEAD', signal: AbortSignal.timeout(10000) })
    .catch(() => null);

  if (sha256 !== pkg.linkedFonts.sha256 || pinned?.status === 404) {
    const writer = 'js/export/writeHtml.js';
    /** @type {(args: Array<string>, input?: string) => string} */
    const git = (args, input) => execFileSync('git', args, { cwd: root, input, encoding: 'utf8' });
    /** @type {(source: string) => string} */
    const repin = (source) => source.replace(/(const FONTS_RELEASE = ')[^']*/, `$1${pkg.version}`);
    fs.writeFileSync(new URL(writer, root), repin(fs.readFileSync(new URL(writer, root), 'utf8')));
    // Stage this line alone, so other uncommitted edits of the file stay out of the release commit.
    const blob = git(['hash-object', '-w', '--stdin'], repin(git(['show', `:${writer}`]))).trim();
    git(['update-index', '--cacheinfo', `100644,${blob},${writer}`]);
    pkg.linkedFonts.release = pkg.version;
    pkg.linkedFonts.sha256 = sha256;
  }

  pkg.linkedFonts.checkedAt = pkg.version;
  // npm stages package.json itself.
  fs.writeFileSync(pkgUrl, `${JSON.stringify(pkg, null, 2)}\n`);
}
