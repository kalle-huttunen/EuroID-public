/**
 * LDAP utility functions. Pure, no side effects.
 */

/** Escape special characters for LDAP filter values (RFC 4515). */
export function escapeLdapFilter(value: string): string {
  return value
    .replace(/\\/g, '\\5c')
    .replace(/\(/g, '\\28')
    .replace(/\)/g, '\\29')
    .replace(/\*/g, '\\2a')
    .replace(/\0/g, '\\00');
}

/** Whether two DNs name the same entry: case and the spaces around commas do not count. */
export function sameDn(a: string, b: string): boolean {
  const norm = (dn: string) =>
    dn
      .trim()
      .toLowerCase()
      .replace(/\s*,\s*/g, ',');
  return norm(a) === norm(b);
}

/**
 * One attribute type and value of an RDN: a descriptor or a numeric OID, `=`, then a value that is
 * not blank (RFC 4514). The value may itself contain `=`.
 */
const AVA = /^\s*(?:[A-Za-z][A-Za-z0-9-]*|\d+(?:\.\d+)+)\s*=\s*\S/;

/**
 * The parts of `value` between unescaped `,` and `+` (a backslash escapes the next character);
 * null when it holds an unescaped `;`, the separator of RFC 1779 that RFC 4514 dropped and AD
 * never answers (it escapes a `;` inside a value).
 */
function avas(value: string): string[] | null {
  const parts: string[] = [];
  let part = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\') {
      part += ch + (value[i + 1] ?? '');
      i++;
    } else if (ch === ';') {
      return null;
    } else if (ch === ',' || ch === '+') {
      parts.push(part);
      part = '';
    } else {
      part += ch;
    }
  }
  parts.push(part);
  return parts;
}

/**
 * Whether the value has the form of a distinguished name (RFC 4514): RDNs separated by commas,
 * each one or more `type=value` joined by `+`, every value not blank, with `\,`, `\+` and `\;`
 * escaped inside a value. A group's CN or name, AD's `<GUID=...>` form, a part without a value
 * (`CN=,DC=b`) and a `;` separator (`CN=a;DC=b`) are no DN.
 */
export function isDn(value: string): boolean {
  const parts = value.trim() === '' ? null : avas(value);
  return parts !== null && parts.every((ava) => AVA.test(ava));
}
