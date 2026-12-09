import { isDeepStrictEqual } from 'util';

/** A canvas node as far as its connector settings are concerned. */
interface SettingsNode {
  id: string;
  type?: string;
  data?: { role?: unknown; type?: unknown; config?: unknown; [key: string]: unknown };
}

/** A canvas's connector settings, plaintext (secrets decrypted or restored). */
export interface CanvasSettings {
  nodes: SettingsNode[];
  connectorConfigs: Record<string, unknown>;
}

const HR_POLICY_FIELDS = new Set(['ingestPriority', 'contractTag', 'masteryFields']);
const BRAIN_ID = 'euroid-core';

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** As stored: MongoDB keeps no undefined field. */
const asStored = (value: unknown): unknown =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));

const differs = (a: unknown, b: unknown) => !isDeepStrictEqual(asStored(a), asStored(b));

/**
 * Strips policy-admin-only HR priority/mastery keys on source nodes and collapses empty
 * objects to undefined so adding an empty/mastery-only node does not count as a connection edit.
 */
function connectionConfigOf(node: SettingsNode | undefined): Record<string, unknown> | undefined {
  if (!node || !isPlain(node.data?.config)) return undefined;
  const isSource = node.data?.role === 'source';
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node.data.config)) {
    if (v === undefined) continue;
    if (isSource && HR_POLICY_FIELDS.has(k)) continue;
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Whether a canvas save modifies any connector node's connection/secret config or any
 * non-`euroid-core` `connectorConfigs` entry compared to stored canvas state (excluding HR
 * priority/mastery fields and Brain correlation/mastery fields that belong to `policy-admin`).
 */
export function hasConnectorConnectionChanges(
  before: CanvasSettings,
  after: CanvasSettings,
): boolean {
  const was = new Map(before.nodes.map((n) => [n.id, n]));
  for (const node of after.nodes) {
    if (node.id === BRAIN_ID || node.data?.role === 'brain') continue;
    if (node.type === 'condition' || node.type === 'action') continue;
    const oldCfg = connectionConfigOf(was.get(node.id));
    const newCfg = connectionConfigOf(node);
    if (differs(oldCfg, newCfg)) return true;
  }
  const configKeys = new Set([
    ...Object.keys(before.connectorConfigs),
    ...Object.keys(after.connectorConfigs),
  ]);
  for (const key of configKeys) {
    if (key === BRAIN_ID) continue;
    if (differs(before.connectorConfigs[key], after.connectorConfigs[key])) return true;
  }
  return false;
}

/** Whether nodes, edges, or connectorConfigs changed between stored and incoming canvas state. */
export function hasCanvasContentChanges(
  before: { nodes: unknown[]; edges: unknown[]; connectorConfigs: Record<string, unknown> },
  after: { nodes: unknown[]; edges: unknown[]; connectorConfigs: Record<string, unknown> },
): boolean {
  return (
    differs(before.nodes, after.nodes) ||
    differs(before.edges, after.edges) ||
    differs(before.connectorConfigs, after.connectorConfigs)
  );
}

/**
 * The connectors whose settings a canvas save changes, for its audit entry (the ISO 27001 report
 * counts such a save as a connector configuration change): a node whose `data.config` differs
 * from the stored node's of the same id (a node added or removed with settings too), named by its
 * connector (`data.type`, else the node id), and a `connectorConfigs` entry of a registered
 * connector that differs from the stored one. The Brain's `euroid-core` entry names no connector.
 */
export function changedConnectorSettings(
  before: CanvasSettings,
  after: CanvasSettings,
  isConnector: (id: string) => boolean,
): string[] {
  const changed = new Set<string>();
  const byId = (nodes: SettingsNode[]) => new Map(nodes.map((n) => [n.id, n]));
  const was = byId(before.nodes);
  const is = byId(after.nodes);
  for (const id of new Set([...was.keys(), ...is.keys()])) {
    const node = is.get(id) ?? was.get(id);
    const old = was.get(id)?.data?.config;
    const now = is.get(id)?.data?.config;
    if ((old != null || now != null) && differs(old, now)) {
      changed.add(typeof node?.data?.type === 'string' ? node.data.type : id);
    }
  }
  const keys = new Set([
    ...Object.keys(before.connectorConfigs),
    ...Object.keys(after.connectorConfigs),
  ]);
  for (const key of keys) {
    if (!isConnector(key)) continue;
    if (differs(before.connectorConfigs[key], after.connectorConfigs[key])) {
      changed.add(key);
    }
  }
  return [...changed].sort();
}
