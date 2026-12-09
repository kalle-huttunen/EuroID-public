/**
 * isDn decides whether the mover's baseline check compares an AD candidate with the DNs memberOf
 * answers or reports it unreadable (MoverHeldAccessService.held). A value taken for a DN that is
 * none is compared, never matches and reads as "not held", so the identity could end verified
 * while it holds the access: every DN AD returns must pass, and a value that is no DN must not.
 */
import { isDn } from './ad-utils';

describe('isDn', () => {
  it.each([
    ['a plain DN', 'CN=Sales,OU=Groups,DC=acme,DC=test'],
    ['an escaped comma inside a value', 'CN=Smith\\, Ada,OU=Groups,DC=acme,DC=test'],
    ['a hex-escaped comma', 'CN=Smith\\2C Ada,OU=Groups,DC=acme,DC=test'],
    ['an escaped semicolon inside a value', 'CN=R\\;D,OU=Groups,DC=acme,DC=test'],
    ['lower-case attribute types', 'cn=sales,ou=groups,dc=acme,dc=test'],
    ['an attribute type given as an OID', '2.5.4.3=Engineering,DC=acme,DC=test'],
    ['a value that contains =', 'CN=a=b,OU=Groups,DC=acme,DC=test'],
    ['spaces around types and values', ' CN = Sales , OU = Groups , DC = acme , DC = test '],
    ['a multi-valued RDN', 'CN=Ops+OU=IT,DC=acme,DC=test'],
    ['a one-RDN DN', 'CN=Finance'],
  ])('passes %s', (_label, value) => {
    expect(isDn(value)).toBe(true);
  });

  it.each([
    ['a group name', 'Sales'],
    ['an empty value', ''],
    ['blanks only', '   '],
    ["AD's GUID form", '<GUID=5b1e6a2c-0000-4000-8000-000000000001>'],
    ['a part without a value', 'CN=,DC=acme'],
    ['a part whose value is blank', 'CN= ,DC=acme'],
    ['a trailing separator', 'CN=Sales,'],
    ['a semicolon as the separator', 'CN=a;DC=b'],
    ['a semicolon between RDNs with spaces', 'CN=Sales ; OU=Groups,DC=acme'],
    ['a part with no type', 'CN=Sales,Finance'],
  ])('refuses %s', (_label, value) => {
    expect(isDn(value)).toBe(false);
  });
});
