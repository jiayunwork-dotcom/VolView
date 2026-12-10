#!/usr/bin/env node
// Build-output hygiene for the shipped `dist` tree.
//
// The build generates source maps (`build.sourcemap: 'hidden'`) so the Sentry
// Vite plugin can upload them for symbolication. The maps themselves must
// never reach the public site or the npm tarball (the package's `files`
// allowlist ships `dist` verbatim), and no delivered script or stylesheet may
// carry a `sourceMappingURL` link or inline map body -- not even the
// precompiled ITK image processing workers and pipelines copied in by
// vite-plugin-static-copy.
//
// This runs after `vite build` has fully finished, so the Sentry upload (a
// `writeBundle` hook) has already consumed the maps. Directive removal uses a
// URL body bounded by whitespace and string/comment delimiters: a greedy
// line regex would also match the directive text inside worker sources that
// bundles inline as template strings (vtk.js' ComputeHistogram ships such a
// blob string) and delete surrounding code. Generated bundles already omit
// the directive thanks to `sourcemap: 'hidden'`; this pass additionally
// cleans verbatim-copied precompiled assets and any surviving embedded link.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(scriptDir, '..');

const MAP_EXTENSION = '.map';
// Text assets a browser executes or applies. Binaries such as `.wasm` are
// untouched (a source-map custom section inside a wasm is not a text link).
const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.css', '.html']);

// A line-oriented directive (`//# sourceMappingURL=...`, legacy `//@ ...`).
// The URL body stops at whitespace or any JS string/comment delimiter, so when
// the directive text lives inside an inlined worker template literal (vtk.js
// ships its ComputeHistogram worker as a blob string) the match ends at the
// closing backtick/quote instead of swallowing the surrounding bundle code.
// A trailing `data:application/json` inline map body is consumed in full
// (its alphabet and `:;,=` characters are all outside the stop set).
const LINE_SOURCE_MAP_DIRECTIVE = /\/\/[@#][ \t]*sourceMappingURL=[^\s"'`*)]*/g;

// A block directive (`/*# sourceMappingURL=... */`, as emitted in CSS). The
// non-greedy body spans inline data URIs too; base64 payloads never contain
// the `*/` terminator.
const BLOCK_SOURCE_MAP_DIRECTIVE =
  /\/\*[@#][ \t]*sourceMappingURL=[\s\S]*?\*\//g;

const SOURCE_MAP_MARKER = 'sourceMappingURL';

/**
 * Remove every source-map directive from `content` without touching code
 * around a directive that appears inside a string literal.
 * @param {string} content
 * @returns {string}
 */
export function stripSourceMappingDirectives(content) {
  return content
    .replace(BLOCK_SOURCE_MAP_DIRECTIVE, '')
    .replace(LINE_SOURCE_MAP_DIRECTIVE, '');
}

/**
 * Recursively list files under `dir`.
 * @param {string} dir
 * @returns {string[]}
 */
function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return listFiles(fullPath);
    return [fullPath];
  });
}

/**
 * Remove all `*.map` files and strip source-map directives from every
 * script/style/HTML file under `distDir`. Throws if any text asset still
 * mentions `sourceMappingURL` afterwards (an unexpected reference), so the
 * build fails rather than shipping a mapping link or map body.
 * @param {string} distDir
 * @returns {{ mapFilesRemoved: number, textFilesSanitized: number }}
 */
export function sanitizeDist(distDir) {
  const absoluteDist = path.resolve(distDir);
  if (
    !fs.existsSync(absoluteDist) ||
    !fs.statSync(absoluteDist).isDirectory()
  ) {
    throw new Error(
      `Cannot sanitize build output: ${absoluteDist} is not a directory`
    );
  }

  const files = listFiles(absoluteDist);
  let mapFilesRemoved = 0;
  let textFilesSanitized = 0;

  for (const file of files) {
    if (path.extname(file) === MAP_EXTENSION) {
      fs.rmSync(file, { force: true });
      mapFilesRemoved += 1;
      continue;
    }

    if (!TEXT_EXTENSIONS.has(path.extname(file))) continue;

    const original = fs.readFileSync(file, 'utf8');
    const sanitized = stripSourceMappingDirectives(original);
    if (sanitized !== original) {
      fs.writeFileSync(file, sanitized);
      textFilesSanitized += 1;
    }

    if (sanitized.includes(SOURCE_MAP_MARKER)) {
      throw new Error(
        `${path.relative(repoRoot, file)} still contains a sourceMappingURL reference after hygiene; ` +
          'map links must be suppressed at build time (build.sourcemap = "hidden") or removed safely'
      );
    }
  }

  const leftoverMaps = listFiles(absoluteDist).filter(
    (file) => path.extname(file) === MAP_EXTENSION
  );
  if (leftoverMaps.length > 0) {
    throw new Error(
      `Source maps remain in ${absoluteDist}: ${leftoverMaps
        .map((file) => path.relative(absoluteDist, file))
        .join(', ')}`
    );
  }

  return { mapFilesRemoved, textFilesSanitized };
}

function main() {
  const distDir = process.argv[2] ?? path.join(repoRoot, 'dist');
  const result = sanitizeDist(distDir);
  console.log(
    `source-map hygiene: removed ${result.mapFilesRemoved} .map file(s) and stripped mapping directives from ${result.textFilesSanitized} delivered script/style file(s) in ${path.relative(repoRoot, distDir) || '.'}`
  );
}

// Run as a CLI only when executed directly (not when imported by tests).
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main();
}
