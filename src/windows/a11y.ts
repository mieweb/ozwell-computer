import type { Logger } from 'pino';
import type { WindowElement } from '@trycua/cua-driver';
import type { AccessibilityBackend } from '../backend.js';
import type { A11yNode, TreeOptions, FindOptions } from '../a11y/atspi.js';
import { ApiError, unsupported } from '../errors.js';
import { WindowsDesktop, windowsWindowId } from './desktop.js';

const ROLES: Record<string, string> = {
  button: 'button', edit: 'text_field', document: 'document', text: 'text', window: 'window',
  checkbox: 'checkbox', radiobutton: 'radio', combobox: 'combobox', list: 'list', listitem: 'row',
  datagrid: 'table', dataitem: 'row', tree: 'tree', treeitem: 'row', tab: 'tablist', tabitem: 'tab',
  menubar: 'menubar', menu: 'menu', menuitem: 'menuitem', hyperlink: 'link', image: 'image',
  pane: 'group', group: 'group', toolbar: 'toolbar', scrollbar: 'scrollbar', slider: 'slider',
  progressbar: 'progressbar', separator: 'separator', spinner: 'spin_button', statusbar: 'statusbar',
};
export function windowsRole(role: string): string {
  const name = role.replace(/^ControlType[.:_]?/i, '').replace(/ControlType$/i, '').replace(/[\s_-]/g, '').toLowerCase();
  return ROLES[name] ?? role.replace(/([a-z])([A-Z])/g, '$1_$2').replace(/\s+/g, '_').toLowerCase();
}
interface ElementRef { pid: number; windowId: bigint; snapshot?: string; token?: string; actions: string[] }
interface Snapshot { id: string; created: number; epoch: number; elements: Map<string, ElementRef> }

/** UIA discovery and exact-token press. Refusals never activate a window or fall back to pixels. */
export class WindowsA11y implements AccessibilityBackend {
  private sequence = 0;
  private snapshots: Snapshot[] = [];
  private latest = new Map<bigint, string | undefined>();
  constructor(private readonly mode: 'auto' | 'on' | 'off', private readonly log: Logger, private readonly desktop: WindowsDesktop) {}

  async capability() {
    if (this.mode === 'off') return { available: false, limitation: 'disabled by OZWELL_COMPUTER_A11Y=off' };
    try {
      await this.desktop.accessibilityAvailable();
      return { available: true, limitation: 'UI Automation tree and token-based press; app and integrity limits apply. No hidden traversal, generic set_value or focus, and no foreground fallback.' };
    } catch (error) { return { available: false, limitation: error instanceof Error ? error.message : String(error) }; }
  }
  private async enabled() {
    if (this.mode === 'off') throw unsupported('a11y', 'accessibility is disabled (OZWELL_COMPUTER_A11Y=off)');
    await this.desktop.accessibilityAvailable();
  }
  private actions(element: WindowElement) {
    return element.elementToken && element.actions?.some(action => /^(?:UIA[.:_])?(?:invoke|press|click|activate)$/i.test(action)) ? ['press'] : [];
  }
  async tree(options: TreeOptions = {}): Promise<{ snapshot_id: string; truncated: boolean; nodes: A11yNode[] }> {
    await this.enabled();
    if (options.hidden) throw unsupported('a11y', 'Windows hidden-node traversal is not implemented');
    const maxNodes = Math.min(options.max_nodes ?? 5000, 20000), maxDepth = options.max_depth ?? 64;
    if (!Number.isInteger(maxNodes) || maxNodes <= 0 || !Number.isInteger(maxDepth) || maxDepth < 0) throw new ApiError('invalid_request', 'max_nodes must be positive and max_depth must be a nonnegative integer');
    return this.desktop.runInput(async () => {
      await this.desktop.requireAvailable();
      const snapshot: Snapshot = { id: `win${++this.sequence}`, created: Date.now(), epoch: this.desktop.sessionEpoch, elements: new Map() };
      const nodes: A11yNode[] = [];
      let truncated = false;
      const windows = options.window ? [await this.desktop.nativeWindow(windowsWindowId(options.window))] : await this.desktop.nativeCall(client => client.windows());
      for (const window of windows) {
        if (nodes.length >= maxNodes) { truncated = true; break; }
        if (window.pid === undefined) {
          if (options.window) throw new ApiError('target_unavailable', 'window has no accessible owning process');
          truncated = true;
          continue;
        }
        let state;
        try { state = await this.desktop.nativeCall(client => client.windowState(window.pid!, window.windowId, { maxElements: maxNodes - nodes.length, maxDepth })); }
        catch (error) {
          if (!options.window && error instanceof ApiError && error.reason === 'target_unavailable') { truncated = true; continue; }
          throw error;
        }
        if (state.pid !== window.pid || state.windowId !== window.windowId) throw new ApiError('target_unavailable', 'Cua returned UI Automation data for a different window');
        if (state.degraded && !state.elements?.length) throw unsupported('a11y', state.degradedReason ?? 'Windows accessibility observation is unavailable');
        this.latest.set(window.windowId, state.snapshotId);
        const elements = (state.elements ?? []).filter(element => element.depth <= maxDepth).slice(0, maxNodes - nodes.length);
        truncated ||= !!state.truncated || state.elementsComplete === false || (state.elements?.length ?? 0) > elements.length;
        const idFor = (index: bigint) => `${snapshot.id}.${window.windowId.toString(16)}.${index}`;
        const present = new Set(elements.map(element => element.elementIndex));
        for (const element of elements) {
          const id = idFor(element.elementIndex), actions = this.actions(element);
          snapshot.elements.set(id, { pid: window.pid, windowId: window.windowId, snapshot: state.snapshotId, token: element.elementToken, actions });
          nodes.push({ element_id: id, parent_id: element.parentIndex !== undefined && present.has(element.parentIndex) ? idFor(element.parentIndex) : null,
            depth: element.depth, role: windowsRole(element.role), native_role: element.role, name: element.label ?? '', value: element.value ?? null, description: element.valueDescription ?? '',
            bounds: element.frame ? { x: element.frame.x, y: element.frame.y, width: element.frame.w, height: element.frame.h } : null,
            states: [element.enabled === true ? 'enabled' : null, element.selected === true ? 'selected' : null].filter((value): value is string => value !== null), actions, app: state.appName ?? window.appName });
        }
      }
      await this.desktop.requireAvailable();
      if (snapshot.epoch !== this.desktop.sessionEpoch) throw new ApiError('stale_snapshot', 'Windows session changed during observation; fetch the tree again');
      this.snapshots.push(snapshot);
      while (this.snapshots.length > 8) this.snapshots.shift();
      return { snapshot_id: snapshot.id, truncated, nodes };
    });
  }
  async find(options: FindOptions) {
    const { snapshot_id, nodes, truncated } = await this.tree({ window: options.window, max_nodes: 20000 });
    const name = options.name_contains?.toLowerCase(), description = options.description_contains?.toLowerCase(), value = options.value_contains?.toLowerCase();
    const matches = nodes.filter(node => (!options.role || node.role === options.role || node.native_role === options.role) && (!options.name || node.name === options.name) && (!options.name_empty || node.name === '') && (!name || node.name.toLowerCase().includes(name)) && (!options.description || node.description === options.description) && (!description || node.description.toLowerCase().includes(description)) && (!value || (node.value ?? '').toLowerCase().includes(value)) && (!options.states || options.states.every(state => node.states.includes(state))));
    return { snapshot_id, truncated, matches: matches.slice(0, options.max_results ?? 50), total: matches.length };
  }
  async act(snapshotId: string, elementId: string, action: string, _value?: string) {
    await this.enabled();
    return this.desktop.runInput(async () => {
      await this.desktop.requireAvailable();
      const snapshot = this.snapshots.find(candidate => candidate.id === snapshotId);
      if (!snapshot || Date.now() - snapshot.created > 120_000 || snapshot.epoch !== this.desktop.sessionEpoch) throw new ApiError('stale_snapshot', 'Windows accessibility snapshot expired or its session changed; fetch the tree again');
      const element = snapshot.elements.get(elementId);
      if (!element) throw new ApiError('target_unavailable', 'element does not belong to this snapshot');
      if (!element.snapshot || this.latest.get(element.windowId) !== element.snapshot) throw new ApiError('stale_snapshot', 'Windows native snapshot was superseded; fetch the tree again');
      if (action !== 'press' || !element.actions.includes('press') || !element.token) throw unsupported('a11y', `Windows element does not support action "${action}"; token-based press is supported where exposed`);
      const window = await this.desktop.nativeWindow(element.windowId);
      if (window.pid !== element.pid) throw new ApiError('stale_snapshot', 'the owning Windows process changed');
      try { await this.desktop.nativeCall(client => client.pressElement(element.pid, element.windowId, element.token!, element.snapshot!)); }
      finally { this.latest.delete(element.windowId); }
      this.log.debug({ window: String(element.windowId), snapshot: snapshotId }, 'Windows UIA press delivered');
      return { ok: true, action: 'press' };
    });
  }
  async close() { this.snapshots = []; this.latest.clear(); }
}
