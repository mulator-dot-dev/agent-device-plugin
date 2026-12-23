import { expect, test } from 'vitest';
import { SIGN_IN_LOOK } from './fake-mulator.fixtures.ts';
import { elementAt, MULATOR_SNAPSHOT_PRODUCER, mulatorSnapshotFromLook } from './snapshot.ts';

const IPHONE = { width: 402, height: 874 };

type Node = Record<string, any>;
const nodesOf = (result: unknown): Node[] => {
  const r = result as { nodes?: Node[]; acquisition?: { nodes?: Node[] } };
  return r.nodes ?? r.acquisition?.nodes ?? [];
};

test("an iPhone's look becomes an iOS capture: a root the size of the screen, its elements as XCUI types", () => {
  const result = mulatorSnapshotFromLook('ios', SIGN_IN_LOOK, 'ses_1', IPHONE) as unknown as Node;
  expect(JSON.stringify(result)).toContain(MULATOR_SNAPSHOT_PRODUCER);
  const nodes = nodesOf(result);
  expect(nodes[0]).toMatchObject({ type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } });
  const byLabel = (label: string, type: string) => nodes.find((n) => n.label === label && n.type === type);
  expect(byLabel('Email', 'TextField')).toMatchObject({ identifier: 'email', editable: true, password: false, parentIndex: 0 });
  expect(byLabel('Password', 'SecureTextField')).toMatchObject({ password: true });
  expect(byLabel('Remember me', 'Switch')).toMatchObject({ checked: false });
  expect(byLabel('Sign In', 'Button')).toMatchObject({ identifier: 'signIn', enabled: true, rect: { x: 16, y: 324, width: 370, height: 52 } });
  expect(byLabel('Help', 'Button')).toMatchObject({ enabled: false });
  expect(nodes).toHaveLength(7);
});

test("an Android phone's look becomes an Android capture with widget classes and the app's package", () => {
  const result = mulatorSnapshotFromLook('android', SIGN_IN_LOOK, 'ses_2', { width: 411, height: 914 }) as unknown as Node;
  expect(result).toMatchObject({ backend: 'android', producer: MULATOR_SNAPSHOT_PRODUCER, viewport: { width: 411, height: 914 } });
  const nodes = nodesOf(result);
  expect(nodes[0]).toMatchObject({ type: 'android.widget.FrameLayout', rect: { width: 411, height: 914 }, bundleId: 'dev.sample.demo' });
  expect(nodes.find((n) => n.identifier === 'email')).toMatchObject({ type: 'android.widget.EditText', editable: true, password: false, hittable: true });
  expect(nodes.find((n) => n.identifier === 'remember')).toMatchObject({ type: 'android.widget.Switch', checked: false, clickable: true });
  expect(nodes.find((n) => n.label === 'Help')).toMatchObject({ enabled: false, hittable: false });
});

test('the element at a point is the smallest one there, and a fill looks at fields only', () => {
  expect(elementAt(SIGN_IN_LOOK, 201, 194)?.ref).toBe('e2');
  expect(elementAt(SIGN_IN_LOOK, 201, 350)?.ref).toBe('e5');
  expect(elementAt(SIGN_IN_LOOK, 201, 350, true)).toBeUndefined();
  expect(elementAt(SIGN_IN_LOOK, 1, 1)).toBeUndefined();
});
