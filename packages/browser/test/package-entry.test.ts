import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

// Node reads a CommonJS default import the way Vite 8 does in a "type": "module" project, so it stands in for the bundler.
// The adapters listen on the page as soon as they are imported.
const PAGE = 'globalThis.window = globalThis.document = { addEventListener() {} };';

const runInNode = (code: string, inputType: 'module' | 'commonjs') =>
  JSON.parse(execFileSync(process.execPath, [`--input-type=${inputType}`, '-e', PAGE + code], { cwd: __dirname, encoding: 'utf8' }));

describe('package entry', () => {
  it('gives an ES module the Shipbook class as the default and the named import', () => {
    const result = runInNode(
      `const { default: Shipbook, ...named } = await import('@shipbook/browser');
      console.log(JSON.stringify({ start: typeof Shipbook.start, same: Shipbook === named.Shipbook }));`,
      'module'
    );

    expect(result).toEqual({ start: 'function', same: true });
  });

  it('gives require() the same class', () => {
    const result = runInNode(
      `const { default: Shipbook, Shipbook: named } = require('@shipbook/browser');
      import('@shipbook/browser').then(esm =>
        console.log(JSON.stringify({ start: typeof Shipbook.start, same: Shipbook === named, sameAsEsm: Shipbook === esm.default })));`,
      'commonjs'
    );

    expect(result).toEqual({ start: 'function', same: true, sameAsEsm: true });
  });

  it('exports the same names from both entries', () => {
    const { esm, cjs } = runInNode(
      `import { createRequire } from 'module';
      const esm = Object.keys(await import('@shipbook/browser'));
      const cjs = Object.keys(createRequire(process.cwd() + '/')('@shipbook/browser'));
      console.log(JSON.stringify({ esm, cjs }));`,
      'module'
    );

    expect(esm.sort()).toEqual(cjs.sort());
  });

  it.each([
    ['an ES module under NodeNext', 'consumer.mts', ts.ModuleKind.NodeNext, ts.ModuleResolutionKind.NodeNext],
    ['a CommonJS module under NodeNext', 'consumer.cts', ts.ModuleKind.NodeNext, ts.ModuleResolutionKind.NodeNext],
    ['a bundler project', 'consumer.ts', ts.ModuleKind.ESNext, ts.ModuleResolutionKind.Bundler],
    ['the old node resolution', 'consumer.ts', ts.ModuleKind.CommonJS, ts.ModuleResolutionKind.Node10]
  ])('has types for the default and the named import in %s', (_name, file, module, moduleResolution) => {
    const consumer = path.join(__dirname, file);
    const source = `import Shipbook, { Shipbook as Named, type User } from '@shipbook/browser';
      export const starts: Promise<string | undefined>[] = [Shipbook.start('id', 'key'), Named.start('id', 'key')];
      export const user: User = { userId: 'id' };`;
    const options: ts.CompilerOptions = { module, moduleResolution, target: ts.ScriptTarget.ES2022, lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'], types: [], strict: true, esModuleInterop: true, noEmit: true };
    const host = ts.createCompilerHost(options);
    host.fileExists = name => name === consumer || fs.existsSync(name);
    host.readFile = name => name === consumer ? source : ts.sys.readFile(name);
    const getSourceFile = host.getSourceFile;
    host.getSourceFile = (name, target, ...rest) =>
      name === consumer ? ts.createSourceFile(name, source, target) : getSourceFile.call(host, name, target, ...rest);

    const errors = ts.getPreEmitDiagnostics(ts.createProgram([consumer], options, host))
      .map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, '\n'));

    expect(errors).toEqual([]);
  });
});
