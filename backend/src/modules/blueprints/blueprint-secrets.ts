/**
 * Connector secrets in Design studio configs never leave the server. Every blueprint response
 * masks them (SECRET_PLACEHOLDER), and a save that sends the mask back keeps the stored value
 * (restoreMaskedSecrets). The UI needs no secret value: forms show the mask and send it back.
 *
 * A secret is a key the node's connector manifest declares `type: 'password'` (the connector is
 * the node's `data.type`, the update's `nodeType`, or the connectorConfigs key). A config that
 * names no registered connector (the Entra node of a canvas saved from the default canvas before
 * plan 2.0da has no `data.type`) has its
 * keys judged by declaration in any registered manifest, or by a credential-like name.
 */

import { BadRequestException } from '@nestjs/common';
import {
  hasMaskedSecret,
  isSecretByName,
  maskSecrets,
  restoreMaskedSecrets,
  SECRET_PLACEHOLDER,
} from '@infrastructure/secrets/config-secret-mask';
import { catalogSystemName } from '@shared/utils/normalize-system-name';
import { changedSecretDestinations } from '../connectors/connector-secret-destinations';
import type { PluginRegistryService } from '../connectors/plugin/plugin-registry.service';

export type SecretPredicate = (key: string) => boolean;

/** A canvas node as far as its config is concerned. */
interface ConfigNode {
  id: string;
  data?: { type?: unknown; config?: unknown; [key: string]: unknown };
}

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Which config keys are secret for the connector a node or config entry names. */
export function secretPredicateFor(
  registry: PluginRegistryService,
  connectorId: unknown,
): SecretPredicate {
  const declared =
    typeof connectorId === 'string' ? registry.getSecretConfigKeys(connectorId) : undefined;
  if (declared) return (key) => declared.has(key);
  let anyDeclared: ReadonlySet<string> | undefined;
  return (key) => {
    anyDeclared ??= registry.getAllSecretConfigKeys();
    return anyDeclared.has(key) || isSecretByName(key);
  };
}

/** Nodes with the secrets of their configs masked. */
export function maskNodeSecrets<N extends ConfigNode>(
  nodes: N[],
  registry: PluginRegistryService,
): N[] {
  return nodes.map((node) => {
    const config = node.data?.config;
    if (!isPlainObject(config)) return node;
    const masked = maskSecrets(config, secretPredicateFor(registry, node.data?.type));
    return { ...node, data: { ...node.data, config: masked } };
  });
}

/** connectorConfigs with the secrets of every object entry masked (by the connector its key names). */
export function maskConnectorConfigSecrets(
  configs: Record<string, unknown>,
  registry: PluginRegistryService,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [connectorId, value] of Object.entries(configs)) {
    out[connectorId] = isPlainObject(value)
      ? maskSecrets(value, secretPredicateFor(registry, connectorId))
      : value;
  }
  return out;
}

function destinationConnectorKey(connectorId: unknown, registry: PluginRegistryService): string {
  if (typeof connectorId !== 'string' || !connectorId.trim()) return '';
  const trimmed = connectorId.trim();
  if (registry.getById(trimmed)) return trimmed;
  return catalogSystemName(trimmed);
}

/**
 * Restores masked secrets from `storedConfigOf()`, refusing destination rebinding when a
 * destination field changed relative to the stored config while a secret holds SECRET_PLACEHOLDER.
 */
export function restoreConfigSecrets(
  connectorId: unknown,
  config: Record<string, unknown>,
  storedConfigOf: () => Record<string, unknown> | undefined,
  registry: PluginRegistryService,
): Record<string, unknown> {
  const isSecret = secretPredicateFor(registry, connectorId);
  if (!hasMaskedSecret(config, isSecret)) {
    return restoreMaskedSecrets(config, undefined, isSecret);
  }
  const stored = storedConfigOf();
  const restorable = Object.entries(config)
    .filter(([key, value]) => value === SECRET_PLACEHOLDER && isSecret(key))
    .map(([key]) => key)
    .filter((key) => stored?.[key] !== undefined && stored[key] !== '');
  if (restorable.length > 0) {
    const destKey = destinationConnectorKey(connectorId, registry);
    const changed = changedSecretDestinations(destKey, config, stored ?? {}, isSecret);
    if (changed.length > 0) {
      throw new BadRequestException(
        `Re-enter ${restorable.join(', ')} after changing ${changed.join(', ')}: ` +
          'a stored secret is only kept for its saved destination',
      );
    }
  }
  return restoreMaskedSecrets(config, stored, isSecret);
}

/**
 * Restores masked secrets without checking changedSecretDestinations, used to compare incoming
 * canvas settings against stored state before role checks run.
 */
export function restoreSecretsForComparison<N extends ConfigNode>(
  nodes: N[],
  connectorConfigs: Record<string, unknown>,
  storedNodeConfigOf: (nodeId: string) => Record<string, unknown> | undefined,
  storedEntryConfigOf: (connectorId: string) => Record<string, unknown> | undefined,
  registry: PluginRegistryService,
): { nodes: N[]; connectorConfigs: Record<string, unknown> } {
  const mappedNodes = nodes.map((node) => {
    const config = node.data?.config;
    if (!isPlainObject(config)) return node;
    const isSecret = secretPredicateFor(registry, node.data?.type);
    const stored = hasMaskedSecret(config, isSecret) ? storedNodeConfigOf(node.id) : undefined;
    return {
      ...node,
      data: { ...node.data, config: restoreMaskedSecrets(config, stored, isSecret) },
    };
  });
  const mappedConfigs: Record<string, unknown> = {};
  for (const [connectorId, value] of Object.entries(connectorConfigs)) {
    if (!isPlainObject(value)) {
      mappedConfigs[connectorId] = value;
      continue;
    }
    const isSecret = secretPredicateFor(registry, connectorId);
    const stored = hasMaskedSecret(value, isSecret) ? storedEntryConfigOf(connectorId) : undefined;
    mappedConfigs[connectorId] = restoreMaskedSecrets(value, stored, isSecret);
  }
  return { nodes: mappedNodes, connectorConfigs: mappedConfigs };
}

/**
 * Configs to store for nodes a client saves: a masked secret takes the stored value of the same
 * node (by id), an emptied one is removed (see restoreMaskedSecrets). `storedConfigOf` is called
 * only for a node that still holds a mask. Throws BadRequestException if a destination field
 * changed while a secret still holds SECRET_PLACEHOLDER.
 */
export function restoreNodeSecrets<N extends ConfigNode>(
  nodes: N[],
  storedConfigOf: (nodeId: string) => Record<string, unknown> | undefined,
  registry: PluginRegistryService,
): N[] {
  return nodes.map((node) => {
    const config = node.data?.config;
    if (!isPlainObject(config)) return node;
    return {
      ...node,
      data: {
        ...node.data,
        config: restoreConfigSecrets(
          node.data?.type,
          config,
          () => storedConfigOf(node.id),
          registry,
        ),
      },
    };
  });
}

/** connectorConfigs to store: the same rule as restoreNodeSecrets, by connectorConfigs key. */
export function restoreConnectorConfigSecrets(
  configs: Record<string, unknown>,
  storedConfigOf: (connectorId: string) => Record<string, unknown> | undefined,
  registry: PluginRegistryService,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [connectorId, value] of Object.entries(configs)) {
    if (!isPlainObject(value)) {
      out[connectorId] = value;
      continue;
    }
    out[connectorId] = restoreConfigSecrets(
      connectorId,
      value,
      () => storedConfigOf(connectorId),
      registry,
    );
  }
  return out;
}
