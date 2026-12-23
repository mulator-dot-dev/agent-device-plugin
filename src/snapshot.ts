import {
  flattenIosTree,
  type IosTreeNode,
  resolveIosAxTreeViewport,
} from '@agent-device/capture-kit/ios-ax-tree';
import { interpretIosNode } from '@agent-device/capture-kit/ios-node-interpretation';
import { createIosSnapshotAcquisition } from '@agent-device/capture-kit/ios-snapshot-acquisition';
import type { SnapshotRuntimeResult } from '@agent-device/contracts/interactor-types';
import {
  stampSnapshotIdentity,
  type ThirdPartySnapshotProducer,
} from '@agent-device/contracts/snapshot-producers';
import { acquireProviderKeyboard } from '@agent-device/contracts/tap-keyboard-occlusion';
import { snapshotViewportSizeFrom } from '@agent-device/kernel/rect';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import type { MulatorPlatform } from './device.ts';
import type { MulatorScreenSize } from './phone-state.ts';

/**
 * The snapshot is built from Mulator's look: the elements on the screen, each with its kind, label,
 * id, value, state and frame in the screen's points (dp on Android), as `ui_look` answers them. It is
 * a third-party producer to agent-device, which then holds it to no facts it does not have: no
 * traversal depth, no hittability and no truncation evidence.
 */
export const MULATOR_SNAPSHOT_PRODUCER = 'mulator-look' as ThirdPartySnapshotProducer;

/** One element of a look, as `ui_look`'s structured answer has it. */
export type MulatorLookElement = Readonly<{
  ref?: string | null;
  kind?: string | null;
  label?: string | null;
  id?: string | null;
  value?: string | null;
  state?: readonly string[] | null;
  x?: number;
  y?: number;
  frame?: Readonly<{ x: number; y: number; width: number; height: number }> | null;
}>;

/** The parts of a look a snapshot reads. */
export type MulatorLook = Readonly<{
  app?: Readonly<{ name?: string | null; bundle_id?: string | null }> | null;
  title?: string | null;
  elements?: readonly MulatorLookElement[] | null;
}>;

/** Mulator's element kinds as iOS's XCUIElementType names, which agent-device reads. */
const IOS_TYPES: Readonly<Record<string, string>> = {
  button: 'Button',
  back: 'Button',
  tab: 'Button',
  segment: 'Button',
  link: 'Link',
  cell: 'Cell',
  switch: 'Switch',
  checkbox: 'CheckBox',
  radio: 'RadioButton',
  slider: 'Slider',
  stepper: 'Stepper',
  popup: 'PopUpButton',
  menu: 'MenuItem',
  picker: 'PickerWheel',
  textfield: 'TextField',
  securefield: 'SecureTextField',
  searchfield: 'SearchField',
  textview: 'TextView',
  text: 'StaticText',
  heading: 'StaticText',
  image: 'Image',
  progress: 'ProgressIndicator',
  alert: 'Alert',
  element: 'Other',
};

/** Mulator's element kinds as Android's widget classes, which agent-device reads. */
const ANDROID_TYPES: Readonly<Record<string, string>> = {
  button: 'android.widget.Button',
  back: 'android.widget.ImageButton',
  tab: 'android.widget.Button',
  segment: 'android.widget.Button',
  link: 'android.widget.Button',
  cell: 'android.view.ViewGroup',
  switch: 'android.widget.Switch',
  checkbox: 'android.widget.CheckBox',
  radio: 'android.widget.RadioButton',
  slider: 'android.widget.SeekBar',
  stepper: 'android.widget.NumberPicker',
  popup: 'android.widget.Spinner',
  menu: 'android.widget.Button',
  picker: 'android.widget.NumberPicker',
  textfield: 'android.widget.EditText',
  securefield: 'android.widget.EditText',
  searchfield: 'android.widget.EditText',
  textview: 'android.widget.EditText',
  text: 'android.widget.TextView',
  heading: 'android.widget.TextView',
  image: 'android.widget.ImageView',
  progress: 'android.widget.ProgressBar',
  alert: 'android.widget.FrameLayout',
  element: 'android.view.View',
};

const FIELDS = new Set(['textfield', 'securefield', 'searchfield', 'textview']);
const CHECKABLE = new Set(['switch', 'checkbox', 'radio']);
const PRESSABLE = new Set([
  'button',
  'back',
  'tab',
  'segment',
  'link',
  'cell',
  'switch',
  'checkbox',
  'radio',
  'popup',
  'menu',
]);

/** The element whose frame holds a point, the smallest one first; for a fill, a field. */
export function elementAt(
  look: MulatorLook,
  x: number,
  y: number,
  fieldsOnly = false,
): MulatorLookElement | undefined {
  const hits = (look.elements ?? []).filter((e) => {
    const f = e.frame;
    if (!f || (fieldsOnly && !FIELDS.has(e.kind ?? ''))) return false;
    return x >= f.x && x <= f.x + f.width && y >= f.y && y <= f.y + f.height;
  });
  return hits.sort((a, b) => area(a) - area(b))[0];
}

const area = (e: MulatorLookElement) => (e.frame ? e.frame.width * e.frame.height : Infinity);

/** A look as agent-device's snapshot, placed on the screen it was read on. */
export function mulatorSnapshotFromLook(
  platform: MulatorPlatform,
  look: MulatorLook,
  phoneId: string,
  screen: MulatorScreenSize,
): SnapshotRuntimeResult {
  return platform === 'ios'
    ? iosSnapshot(look, phoneId, screen)
    : androidSnapshot(look, screen);
}

/**
 * iOS: the elements under one application root the size of the screen, so the root's points are the
 * screen's and agent-device can press an element by its frame.
 */
function iosSnapshot(
  look: MulatorLook,
  phoneId: string,
  screen: MulatorScreenSize,
): SnapshotRuntimeResult {
  const tree: IosTreeNode[] = [
    {
      type: 'Application',
      role: 'AXApplication',
      ...text('AXLabel', look.app?.name),
      ...text('AXUniqueId', look.app?.bundle_id),
      frame: { x: 0, y: 0, width: screen.width, height: screen.height },
      children: (look.elements ?? []).filter((e) => e.frame).map(iosNode),
    },
  ];
  const viewport = resolveIosAxTreeViewport(tree, screen);
  const nodes = flattenIosTree(tree).map((node) => interpretIosNode(node));
  return createIosSnapshotAcquisition({
    producer: MULATOR_SNAPSHOT_PRODUCER,
    ...acquireProviderKeyboard({
      nodes,
      viewport: viewport.kind === 'missing' ? null : viewport.rect,
    }),
    viewport,
    lineage: { targetId: phoneId },
  });
}

function iosNode(e: MulatorLookElement): IosTreeNode {
  const kind = e.kind ?? 'element';
  const state = e.state ?? [];
  const checkable = CHECKABLE.has(kind);
  const value = checkable
    ? state.includes('on')
      ? '1'
      : state.includes('off')
        ? '0'
        : (e.value ?? undefined)
    : (e.value ?? undefined);
  return {
    type: IOS_TYPES[kind] ?? 'Other',
    ...text('AXLabel', e.label),
    ...text('AXUniqueId', e.id),
    ...text('AXValue', value),
    frame: { ...e.frame! },
    enabled: !state.includes('disabled'),
    selected: state.includes('selected'),
    ...(kind === 'heading' ? { traits: ['Header'] } : {}),
    ...(kind === 'securefield' ? { subrole: 'AXSecureTextField' } : {}),
  };
}

/**
 * Android: the elements under one root the size of the screen, with the facts a uiautomator dump
 * gives (class, text or description, resource id, the states), stamped as an Android capture.
 */
function androidSnapshot(look: MulatorLook, screen: MulatorScreenSize): SnapshotRuntimeResult {
  const viewport = { x: 0, y: 0, width: screen.width, height: screen.height };
  const pkg = look.app?.bundle_id ?? undefined;
  const nodes: RawSnapshotNode[] = [
    {
      index: 0,
      type: 'android.widget.FrameLayout',
      role: 'android.widget.FrameLayout',
      rect: viewport,
      enabled: true,
      selected: false,
      focused: false,
      visibleToUser: true,
      hittable: false,
      ...(pkg ? { bundleId: pkg } : {}),
      depth: 0,
    },
  ];
  for (const e of look.elements ?? []) {
    if (!e.frame) continue;
    const kind = e.kind ?? 'element';
    const state = e.state ?? [];
    const type = ANDROID_TYPES[kind] ?? 'android.view.View';
    const enabled = !state.includes('disabled');
    const field = FIELDS.has(kind);
    const rect = { ...e.frame };
    nodes.push({
      index: nodes.length,
      type,
      role: type,
      ...(e.label ? { label: e.label } : {}),
      ...(e.value && (field || !CHECKABLE.has(kind)) ? { value: e.value } : {}),
      ...(e.id ? { identifier: e.id } : {}),
      ...(pkg ? { bundleId: pkg } : {}),
      rect,
      enabled,
      selected: state.includes('selected'),
      focused: false,
      visibleToUser: true,
      hittable: enabled && rect.width > 0 && rect.height > 0,
      clickable: PRESSABLE.has(kind),
      ...(CHECKABLE.has(kind) && (state.includes('on') || state.includes('off'))
        ? { checked: state.includes('on') }
        : {}),
      ...(field ? { editable: true, password: kind === 'securefield' } : {}),
      ...(kind === 'heading' ? { heading: true } : {}),
      depth: 1,
      parentIndex: 0,
    });
  }
  const { keyboard, nodes: withKeyboard } = acquireProviderKeyboard({ nodes, viewport });
  const size = snapshotViewportSizeFrom(viewport);
  return stampSnapshotIdentity(
    { nodes: withKeyboard, keyboard, ...(size ? { viewport: size } : {}) },
    { backend: 'android', producer: MULATOR_SNAPSHOT_PRODUCER },
  ) satisfies SnapshotRuntimeResult;
}

function text<Key extends string>(
  key: Key,
  value: string | null | undefined,
): Partial<Record<Key, string>> {
  return value ? ({ [key]: value } as Record<Key, string>) : {};
}
