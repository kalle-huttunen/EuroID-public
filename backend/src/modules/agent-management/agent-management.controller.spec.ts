import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RolesGuard } from '@infrastructure/auth/roles.guard';
import { ROLES_KEY } from '@infrastructure/auth/roles.decorator';
import { AgentManagementController } from './agent-management.controller';
import { RegisterAgentSchema } from './agent.dto';

const VALID_TEST_CERT = [
  '-----BEGIN CERTIFICATE-----',
  'MIIC6jCCAdKgAwIBAgIUAkNOHGHg+UA3V+YhxiuGeCZFEx4wDQYJKoZIhvcNAQEL',
  'BQAwFTETMBEGA1UEAwwKYWdlbnQtdGVzdDAeFw0yNjEyMDgyMzA5MjRaFw0yNjEy',
  'MDkyMzA5MjRaMBUxEzARBgNVBAMMCmFnZW50LXRlc3QwggEiMA0GCSqGSIb3DQEB',
  'AQUAA4IBDwAwggEKAoIBAQCb3/MLTtUnsZKSrKHaIys9dIJl3g1YBajN9VlNwHdp',
  'bJaxtQxRG1kPBC5QRTdPysK90NJCtDkmwi5hPno85MvWU88uWAzNMagSWw2zHPD3',
  'IxjdTP64+PiWWZLoQoVc0AA8V0E3v4qzvFYUgASFZM+jkMNvw/1MAO0Z6U5X4VGi',
  'm6QCHIOHIqeQBIUTF3d3VKiitlbAWl0Of87Xifwbkhr/vrRfZvdkOAoJ69ldZJuf',
  '5XYkIDO2mJKLupLtWUZAfeDfqVYibaqisRp6TKBVz4IExvCZY1k+O40rkDpgJJG+',
  'lsqaeysxbiAj3ntESxCQDaJhe40YlvDy0bfSzcPaB06ZAgMBAAGjMjAwMB0GA1Ud',
  'DgQWBBTh40MUGC6r8LEJtvI4CWuWy85paDAPBgNVHRMBAf8EBTADAQH/MA0GCSqG',
  'SIb3DQEBCwUAA4IBAQAQJCy2qVTxKzW6WlUsNfo2w8WrlQgYO98ZfNKieDTr5Rrw',
  'wcbUNema6ZN0xYCBPiYjBLtV3vu4RBXRCAH5aHpfJPx4W31wqoo2Ro5S0JiOqTVj',
  'roU2uMjAYn6VDoj6AWKe60M84qbrEPZUEZmCUsVOL8xgJDj/43RA6jU5L70Cxqwv',
  'yLMnv9VIK78Pq2YYWcUTWQ8cA8g4mBhpmf2W/SUqlisFighEKTEuhD3QRETBspDb',
  'uyo5G6kfCo5JwLFJHiSjHXtBtTngw4nWuLhDZYdDJfhVwZg4YTYAtaspwHLsfFk+',
  '5tKBv/XrxuyqGVtXbMqfd0mdF5U9GumiYGS15hKO',
  '-----END CERTIFICATE-----',
].join('\n');

function contextFor(handler: (...args: unknown[]) => unknown, roles: string[]) {
  return {
    getHandler: () => handler,
    getClass: () => AgentManagementController,
    switchToHttp: () => ({
      getRequest: () => ({ user: { sub: 'u-1', roles } }),
    }),
  } as unknown as Parameters<RolesGuard['canActivate']>[0];
}

describe('AgentManagementController & RegisterAgentDto', () => {
  const guard = new RolesGuard(new Reflector());

  it('requires connector-admin on POST /agents/:agentId/heartbeat and denies operator', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, AgentManagementController.prototype.heartbeat);
    expect(roles).toEqual(['connector-admin']);

    expect(() =>
      guard.canActivate(
        contextFor(
          AgentManagementController.prototype.heartbeat as (...args: unknown[]) => unknown,
          ['operator'],
        ),
      ),
    ).toThrow(ForbiddenException);

    expect(
      guard.canActivate(
        contextFor(
          AgentManagementController.prototype.heartbeat as (...args: unknown[]) => unknown,
          ['connector-admin'],
        ),
      ),
    ).toBe(true);
  });

  it('rejects malformed PEM certificates and accepts a valid PEM X.509 certificate', () => {
    const base = { name: 'OnPrem Agent', connectorTypes: ['ad'], taskQueue: 'agent-t1' };

    expect(RegisterAgentSchema.safeParse(base).success).toBe(true);
    expect(RegisterAgentSchema.safeParse({ ...base, certificate: VALID_TEST_CERT }).success).toBe(
      true,
    );
    expect(RegisterAgentSchema.safeParse({ ...base, certificate: 'not-a-valid-pem' }).success).toBe(
      false,
    );
    expect(RegisterAgentSchema.safeParse({ ...base, certificate: '' }).success).toBe(false);
  });
});
