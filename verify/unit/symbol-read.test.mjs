import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { readSource } from '../../src/evidence/source.mjs';
import { toolSpecs } from '../../src/tools/index.mjs';
import { tempDir } from './tmp.mjs';

const TMP = tempDir('symbol-read-test');

async function write(root, relative, text) {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, 'utf8');
}

test('reads a Java method by Class#method and file+method with exact lines', async (t) => {
  await rm(TMP, { recursive: true, force: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(TMP, 'com/demo/OrderService.java', `package com.demo;

public class OrderService {
    private String field = "}";

    @Transactional
    @Override
    public void create(Order order) {
        if (order.getQty() <= 0) {
            String text = "}";
            /* } */
            throw new IllegalArgumentException("qty");
        }
        inventory.check(order);
    }

    public int count() {
        return 1;
    }
}
`);
  const byTarget = await readSource({ sourceRoot: TMP, target: 'com.demo.OrderService#create' });
  assert.equal(byTarget.found, true);
  assert.equal(byTarget.method, 'create');
  assert.equal(byTarget.className, 'OrderService');
  assert.equal(byTarget.signature, 'create(Order)');
  assert.equal(byTarget.startLine, 6);
  assert.equal(byTarget.endLine, 15);
  assert.match(byTarget.content, /@Transactional/);
  assert.match(byTarget.content, /inventory\.check\(order\)/);
  assert.doesNotMatch(byTarget.content, /public class OrderService/);

  const byFile = await readSource({ sourceRoot: TMP, target: 'com/demo/OrderService.java', method: 'count' });
  assert.equal(byFile.found, true);
  assert.equal(byFile.startLine, 17);
  assert.equal(byFile.endLine, 19);
  assert.match(byFile.content, /return 1;/);
});

test('overloaded methods return candidates and signature disambiguates', async (t) => {
  await rm(TMP, { recursive: true, force: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(TMP, 'Overloaded.java', `public class Overloaded {
    public void list() {
        run();
    }
    public void list(String name, int size) {
        run();
    }
}
`);
  const ambiguous = await readSource({ sourceRoot: TMP, target: 'Overloaded', method: 'list' });
  assert.equal(ambiguous.found, false);
  assert.equal(ambiguous.reason, 'ambiguous-method');
  assert.equal(ambiguous.candidates.length, 2);
  assert.deepEqual(ambiguous.candidates.map((item) => item.signature), ['list()', 'list(String, int)']);

  const exact = await readSource({ sourceRoot: TMP, target: 'Overloaded', method: 'list(String, int)' });
  assert.equal(exact.found, true);
  assert.equal(exact.signature, 'list(String, int)');
  assert.equal(exact.startLine, 5);
  assert.equal(exact.endLine, 7);
});

test('supports interfaces, TS arrow functions and explicit unsupported languages', async (t) => {
  await rm(TMP, { recursive: true, force: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(TMP, 'Contract.java', `public interface Contract {
    void run(String id);
}
`);
  const abstractMethod = await readSource({ sourceRoot: TMP, target: 'Contract', method: 'run' });
  assert.equal(abstractMethod.found, true);
  assert.equal(abstractMethod.hasBody, false);
  assert.equal(abstractMethod.startLine, 2);
  assert.equal(abstractMethod.endLine, 2);

  await write(TMP, 'loader.ts', `export class Loader {
  load(query: string): Promise<any> {
    return run(query);
  }
}
const refresh = async (id: string): Promise<any> => {
  return loader.load(id);
};
`);
  const classMethod = await readSource({ sourceRoot: TMP, target: 'loader.ts', method: 'load' });
  assert.equal(classMethod.found, true);
  assert.equal(classMethod.signature, 'load(string)');
  assert.equal(classMethod.startLine, 2);
  assert.equal(classMethod.endLine, 4);
  const arrow = await readSource({ sourceRoot: TMP, target: 'loader.ts', method: 'refresh' });
  assert.equal(arrow.found, true);
  assert.equal(arrow.startLine, 6);
  assert.equal(arrow.endLine, 8);

  await write(TMP, 'legacy.rb', 'def run\n  1\nend\n');
  const unsupported = await readSource({ sourceRoot: TMP, target: 'legacy.rb', method: 'run' });
  assert.equal(unsupported.found, false);
  assert.equal(unsupported.reason, 'symbol-unsupported');

  const missing = await readSource({ sourceRoot: TMP, target: 'loader.ts', method: 'missing' });
  assert.equal(missing.found, false);
  assert.equal(missing.reason, 'method-not-found');
});

test('read_source tool schema exposes method and forbids path escapes', async (t) => {
  const spec = toolSpecs({}).find((item) => item.name === 'read_source');
  assert.ok(spec);
  assert.ok(spec.input_schema.properties.method);
  assert.match(spec.description, /Class#method/);

  await rm(TMP, { recursive: true, force: true });
  t.after(async () => { await rm(TMP, { recursive: true, force: true }); });
  await write(TMP, 'com/demo/Service.java', 'public class Service { void run() {} }\n');
  await assert.rejects(
    readSource({ sourceRoot: TMP, target: '../outside.java#run' }),
    (error) => error.code === 'PATH_OUT_OF_SCOPE',
  );
});
