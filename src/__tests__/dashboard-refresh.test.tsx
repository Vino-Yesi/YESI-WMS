import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

const mocks = vi.hoisted(() => ({
  inventoryToArray: vi.fn(),
}));

vi.mock('@/lib/db', () => {
  const makeQuery = (toArray: () => Promise<unknown[]> = async () => [], count: () => Promise<number> = async () => 0) => {
    const query = {
      equals: () => query,
      and: () => query,
      anyOf: () => query,
      reverse: () => query,
      limit: () => query,
      toArray,
      count,
    };
    return query;
  };
  const makeTable = (query = makeQuery()) => ({
    where: () => query,
    count: query.count,
  });

  return {
    db: {
      inventory: makeTable(makeQuery(mocks.inventoryToArray)),
      orders: makeTable(),
      stockBalances: makeTable(),
      returns: makeTable(),
      qcHolds: makeTable(),
      cycleCounts: makeTable(),
      postingRecords: { count: async () => 0 },
      waveBatches: makeTable(),
      workerTasks: makeTable(),
      inventoryMovements: makeTable(),
    },
  };
});

vi.mock('@/lib/stockBalances', () => ({
  getStockScope: async () => ({ tenantCode: 'TENANT', warehouseCode: 'WH' }),
}));

vi.mock('@/lib/supabaseSync', () => ({
  getActiveWarehouseCode: async () => 'WH',
  getSyncState: () => ({
    status: 'offline',
    cloudLatencyMs: null,
    pendingOutbox: 0,
    deadLetterCount: 0,
  }),
  subscribeSyncState: () => () => undefined,
}));

vi.mock('framer-motion', async () => {
  const React = await import('react');
  const cache = new Map<string, unknown>();
  const asTag = (tag: string) => {
    if (!cache.has(tag)) {
      const Component = React.forwardRef(function MotionShim(
        props: Record<string, unknown>,
        ref: unknown,
      ) {
        const { children, ...rest } = props;
        return React.createElement(tag, { ...rest, ref }, children as React.ReactNode);
      });
      cache.set(tag, Component);
    }
    return cache.get(tag);
  };
  return {
    motion: new Proxy({}, { get: (_target, tag: string) => asTag(tag) }),
    AnimatePresence: ({ children }: { children?: React.ReactNode }) => children ?? null,
  };
});

import Dashboard from '@/pages/Dashboard';

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(() => {
  for (const root of roots.splice(0)) root.unmount();
  document.body.innerHTML = '';
  mocks.inventoryToArray.mockReset();
});

describe('dashboard refresh', () => {
  it('coalesces a manual refresh while the initial dashboard load is in flight', async () => {
    let finishInventory!: (rows: unknown[]) => void;
    const inventoryRequest = new Promise<unknown[]>((resolve) => {
      finishInventory = resolve;
    });
    mocks.inventoryToArray.mockReturnValue(inventoryRequest);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    root.render(createElement(MemoryRouter, null, createElement(Dashboard)));

    for (let attempt = 0; attempt < 50 && mocks.inventoryToArray.mock.calls.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(mocks.inventoryToArray).toHaveBeenCalledTimes(1);

    container.querySelector<HTMLButtonElement>('button[title="Refresh now"]')!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.inventoryToArray).toHaveBeenCalledTimes(1);

    finishInventory([]);
    await inventoryRequest;
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});
