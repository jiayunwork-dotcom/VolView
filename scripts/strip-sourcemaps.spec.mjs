import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  repoRoot,
  sanitizeDist,
  stripSourceMappingDirectives,
} from './strip-sourcemaps.mjs';

describe('stripSourceMappingDirectives', () => {
  it('removes a trailing file-based JS sourceMappingURL link', () => {
    const code =
      'const answer = 42;\nexport { answer };\n//# sourceMappingURL=index-abc.js.map\n';
    const out = stripSourceMappingDirectives(code);
    expect(out).not.toContain('sourceMappingURL');
    expect(out).toContain('const answer = 42;');
    expect(out).toContain('export { answer };');
  });

  it('removes the legacy //@ form and inline data-URI map bodies', () => {
    const inlineMap =
      'export default 1;\n//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==\n';
    expect(stripSourceMappingDirectives(inlineMap)).not.toContain(
      'sourceMappingURL'
    );

    const legacy = 'var x=1;//@ sourceMappingURL=x.js.map';
    expect(stripSourceMappingDirectives(legacy)).toBe('var x=1;');
  });

  it('removes the block comment form used by stylesheets', () => {
    const css = '.a{color:red}\n/*# sourceMappingURL=index.css.map */\n';
    const stripped = stripSourceMappingDirectives(css);
    expect(stripped).not.toContain('sourceMappingURL');
    expect(stripped).toContain('.a{color:red}');
  });

  it('leaves ordinary code untouched', () => {
    const code = 'export const note = "the source map docs";\n';
    expect(stripSourceMappingDirectives(code)).toBe(code);
  });

  // Regression for the greedy regex that deleted ~68 KB of outer bundle code
  // when a vtk.js ?worker&inline bundle embedded its own mapped worker source
  // inside a template literal. The directive must go, but the closing
  // backtick and the outer bundle code must survive.
  it('removes a directive embedded in an inlined worker string without eating code', () => {
    const embedded = [
      'const jsContent = `',
      '(() => {',
      '  return compute();',
      '})();',
      '//# sourceMappingURL=ComputeHistogram.worker-abc.js.map',
      '`;',
      'const blob = new Blob([jsContent]);',
      'export { blob };',
    ].join('\n');
    const out = stripSourceMappingDirectives(embedded);
    expect(out).not.toContain('sourceMappingURL');
    expect(out).toContain('`;');
    expect(out).toContain('const blob = new Blob([jsContent]);');
    expect(out).toContain('export { blob };');
    expect(out.length).toBeLessThan(embedded.length);
    // The template literal and module still parse as a function body.
    const body = out
      .replace(/^import.*$/gm, '')
      .replace(/^export\s+\{[^}]*\};?/gm, '');
    expect(() => new Function(body)).not.toThrow();
  });
});

describe('sanitizeDist', () => {
  it('deletes map files and strips directives from copied precompiled JS', () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'volview-strip-dist-')
    );
    try {
      const assets = path.join(tempRoot, 'assets');
      const itk = path.join(tempRoot, 'itk', 'pipelines');
      fs.mkdirSync(assets, { recursive: true });
      fs.mkdirSync(itk, { recursive: true });

      fs.writeFileSync(
        path.join(assets, 'app.js'),
        'console.log(1);\n//# sourceMappingURL=app.js.map\n'
      );
      fs.writeFileSync(
        path.join(assets, 'app.js.map'),
        JSON.stringify({ version: 3, sources: ['../src/app.ts'] })
      );
      fs.writeFileSync(
        path.join(assets, 'style.css'),
        '.x{}\n/*# sourceMappingURL=style.css.map */'
      );
      // A precompiled image-processing pipeline with a trailing inline map.
      fs.writeFileSync(
        path.join(itk, 'dicom.js'),
        'export default function(){}\n//# sourceMappingURL=data:application/json;base64,AAAA\n'
      );
      fs.writeFileSync(path.join(itk, 'dicom.wasm'), Buffer.from([0, 1, 2, 3]));

      const result = sanitizeDist(tempRoot);

      expect(result.mapFilesRemoved).toBe(1);
      expect(result.textFilesSanitized).toBe(3);
      expect(fs.existsSync(path.join(assets, 'app.js.map'))).toBe(false);
      expect(
        fs.readFileSync(path.join(assets, 'app.js'), 'utf8')
      ).not.toContain('sourceMappingURL');
      expect(
        fs.readFileSync(path.join(assets, 'style.css'), 'utf8')
      ).not.toContain('sourceMappingURL');
      expect(fs.readFileSync(path.join(itk, 'dicom.js'), 'utf8')).not.toContain(
        'sourceMappingURL'
      );
      // Non-text processing binaries are preserved.
      expect(fs.existsSync(path.join(itk, 'dicom.wasm'))).toBe(true);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('neutralizes a mapping link inside an inlined worker string', () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'volview-strip-inline-')
    );
    try {
      fs.writeFileSync(
        path.join(tempRoot, 'vtk.js'),
        [
          'const js = `worker code',
          '//# sourceMappingURL=histogram-worker-deadbeef.js.map',
          '`;',
          'const outer = 1;',
          'export { outer };',
        ].join('\n')
      );
      const result = sanitizeDist(tempRoot);
      expect(result.mapFilesRemoved).toBe(0);
      expect(result.textFilesSanitized).toBe(1);
      const cleaned = fs.readFileSync(path.join(tempRoot, 'vtk.js'), 'utf8');
      expect(cleaned).not.toContain('sourceMappingURL');
      expect(cleaned).toContain('`;');
      expect(cleaned).toContain('export { outer };');
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('fails loudly when a bare mapping reference survives', () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'volview-strip-residual-')
    );
    try {
      // A plain mention without a directive prefix cannot be removed safely;
      // the final scan must reject the tree instead of shipping it.
      fs.writeFileSync(
        path.join(tempRoot, 'bundle.js'),
        'const note = "see sourceMappingURL in the docs";\nexport { note };\n'
      );
      expect(() => sanitizeDist(tempRoot)).toThrow(
        /still contains a sourceMappingURL/
      );
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('is idempotent on an already clean tree', () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'volview-strip-clean-')
    );
    try {
      fs.writeFileSync(path.join(tempRoot, 'app.js'), 'export const x = 1;\n');
      expect(sanitizeDist(tempRoot)).toEqual({
        mapFilesRemoved: 0,
        textFilesSanitized: 0,
      });
      expect(sanitizeDist(tempRoot)).toEqual({
        mapFilesRemoved: 0,
        textFilesSanitized: 0,
      });
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

// The real build output is only present after `npm run build`; the build
// script itself runs sanitizeDist as its final step, so this audit turns the
// shipped-artifact requirement into a repeatable regression check.
const builtDist = path.join(repoRoot, 'dist');
const walkFiles = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    return entry.isDirectory() ? walkFiles(fullPath) : [fullPath];
  });

describe.skipIf(!fs.existsSync(builtDist))(
  'built dist artifact hygiene',
  () => {
    it('ships no .map files and no mapping links in any delivered script/style', () => {
      const files = walkFiles(builtDist);

      const mapFiles = files.filter((file) => file.endsWith('.map'));
      expect(mapFiles, mapFiles.join('\n')).toEqual([]);

      const textAssets = files.filter((file) =>
        ['.js', '.mjs', '.cjs', '.css', '.html'].includes(path.extname(file))
      );
      const offenders = textAssets.filter((file) =>
        fs.readFileSync(file, 'utf8').includes('sourceMappingURL')
      );
      expect(offenders.map((f) => path.relative(builtDist, f))).toEqual([]);

      // The homepage and the image-processing Worker assets must survive.
      expect(fs.existsSync(path.join(builtDist, 'index.html'))).toBe(true);
      expect(
        fs.existsSync(
          path.join(builtDist, 'itk', 'itk-wasm-pipeline.min.worker.js')
        )
      ).toBe(true);
      expect(
        textAssets.some((f) => path.basename(f).startsWith('index-'))
      ).toBe(true);
    });
  }
);
