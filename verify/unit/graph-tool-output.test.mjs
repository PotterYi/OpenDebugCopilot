import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleGraph, endpointNodeId, methodNodeId, classNodeId, sqlNodeId, tableNodeId } from '../../src/graph/schema.mjs';
import { findEndpoints, findEntries, traceSymbol } from '../../src/graph/query.mjs';
import { compressGraphToolResult } from '../../src/graph/tool-payload.mjs';

function graphFixture() {
  const startId = methodNodeId('com.demo.service.OrderService', 'page', 10);
  const handlerId = methodNodeId('com.demo.web.OrderController', 'page', 20);
  const resultClassId = classNodeId('com.demo.common.ResultModel');
  const resultMethodId = methodNodeId('com.demo.common.ResultModel', 'success', 5);
  const managerId = methodNodeId('com.demo.manager.OrderManager', 'findPage', 30);
  const sqlId = sqlNodeId('com.demo.mapper.OrderMapper', 'selectPage', 3);
  const tableId = tableNodeId('biz_order');
  const nodes = [
    { id: startId, kind: 'method', name: 'com.demo.service.OrderService#page', file: 'src/main/java/com/demo/service/OrderService.java', line: 10, meta: { stereotype: 'service' } },
    { id: handlerId, kind: 'method', name: 'com.demo.web.OrderController#page', file: 'src/main/java/com/demo/web/OrderController.java', line: 20, meta: { stereotype: 'controller' } },
    { id: resultClassId, kind: 'class', name: 'com.demo.common.ResultModel', file: 'src/main/java/com/demo/common/ResultModel.java', line: 1, meta: { stereotype: 'other' } },
    { id: resultMethodId, kind: 'method', name: 'com.demo.common.ResultModel#success', file: 'src/main/java/com/demo/common/ResultModel.java', line: 5, meta: { stereotype: 'other' } },
    { id: managerId, kind: 'method', name: 'com.demo.manager.OrderManager#findPage', file: 'src/main/java/com/demo/manager/OrderManager.java', line: 30, meta: { stereotype: 'service' } },
    { id: sqlId, kind: 'sql', name: 'com.demo.mapper.OrderMapper.selectPage', file: 'src/main/resources/mapper/OrderMapper.xml', line: 3, meta: { tables: ['biz_order'] } },
    { id: tableId, kind: 'table', name: 'biz_order' },
    { id: endpointNodeId('GET', '/order/page'), kind: 'endpoint', name: 'GET /order/page', file: 'src/main/java/com/demo/web/OrderController.java', line: 20, meta: { http: 'GET', path: '/order/page', controller: 'com.demo.web.OrderController', handler: 'page' } },
  ];
  const edges = [
    { from: endpointNodeId('GET', '/order/page'), to: handlerId, kind: 'handled-by', confidence: 'high', reason: 'GetMapping' },
    { from: handlerId, to: startId, kind: 'calls', confidence: 'high', reason: 'typed-call' },
    { from: startId, to: resultMethodId, kind: 'calls', confidence: 'high', reason: 'static-call' },
    { from: startId, to: managerId, kind: 'calls', confidence: 'high', reason: 'typed-call' },
    { from: managerId, to: sqlId, kind: 'sql-of', confidence: 'high', reason: 'mybatis-xml' },
    { from: sqlId, to: tableId, kind: 'reads', confidence: 'high', reason: 'mybatis-xml' },
  ];
  return assembleGraph(nodes, edges, { roots: { backendRoot: '/repo' } });
}

test('noise classes are filtered and business calls sort before wrappers', () => {
  const graph = graphFixture();
  const traced = traceSymbol(graph, { className: 'OrderService', method: 'page' });
  const names = traced.items[0].forward.map((item) => item.node.name);
  assert.ok(names.some((name) => name.includes('OrderManager')), names.join(' | '));
  assert.ok(!names.some((name) => name.includes('ResultModel')), names.join(' | '));
  assert.ok(names.some((name) => name === 'biz_order'));
});

test('graph tool payload uses short handles and is smaller than raw node objects', () => {
  const graph = graphFixture();
  const raw = findEndpoints(graph, { method: 'GET', path: '/order/page' });
  const compressed = compressGraphToolResult(raw);
  assert.ok(compressed.nodes && Object.keys(compressed.nodes).length > 0);
  const step = compressed.items[0].chain[0];
  assert.ok(step.node.h);
  assert.equal(step.node.id, undefined);
  assert.ok(JSON.stringify(compressed).length < JSON.stringify(raw).length);
});

test('find_entries defaults to 3 items but reports the full total', () => {
  const graph = graphFixture();
  // Add four extra endpoints so the default limit is exercised.
  for (let i = 0; i < 4; i += 1) {
    graph.nodes.push({ id: endpointNodeId('GET', `/extra/${i}`), kind: 'endpoint', name: `GET /extra/${i}`, file: 'x', line: 1, meta: { http: 'GET', path: `/extra/${i}` } });
  }
  const result = findEntries(graph, {});
  assert.equal(result.count, 3);
  assert.equal(result.total, result.count + result.remaining);
  assert.ok(result.total >= 4);
  assert.ok(result.remaining > 0);
});
