import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

test('dashboard separates orders placed today from kitchen and completed revenue counts', async () => {
  const calls = [];
  const controller = new AbortController();
  const ordersApi = {
    getDashboardSummary: async (storeId, signal) => {
      calls.push({ storeId, signal });
      return {
        recentOrders: [{ id: 1 }],
        activeKitchenCount: 6,
        todayOrderCount: 12,
        todayCancelledCount: 2,
        openRefundRequestCount: 3,
      };
    },
  };
  const source = readFileSync(new URL('../src/lib/admin-reporting.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const module = { exports: {} };
  vm.runInNewContext(outputText, { exports: module.exports, require: () => ({ ordersApi }) });
  const result = await module.exports.getDashboardOrders(7, controller.signal);
  assert.equal(result.todayOrderCount, 12);
  assert.equal(result.activeKitchenCount, 6);
  assert.equal(result.todayCancelledCount, 2);
  assert.equal(result.openRefundRequestCount, 3);
  assert.equal(result.recent.length, 1);
  assert.deepEqual(calls, [{ storeId: 7, signal: controller.signal }]);
});
