#!/usr/bin/env bash
# check-tenant-guard.sh — fail on patterns that bypass the Mongoose tenant plugin.
# The plugin intercepts Model.find/updateOne/etc. and injects tenantId. A raw driver handle (the
# model's `.collection`, the connection's `.db` or `.collection()`) sidesteps it and is a
# tenant-isolation escape, whatever operation is called on it.
# Legitimate opt-outs use `{ skipTenantScope: true }` on the Model-level call, not collection bypass.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
BACKEND_SRC="$REPO_ROOT/backend/src"

# Files allowed to bypass (infrastructure that operates system-wide or migrations).
# - tenant.plugin.ts itself sets up the plugin
# - migrate-tenant-data.ts is the one-shot migration tool
# - migrations/ are DB migrations that run outside request context
# - scripts/ are operator command-line tools (seeds, index fixes, key rotation) that run outside
#   request context, as does key-rotation.ts, which re-encrypts the secrets of every tenant
# - testing/ holds the test helpers (an in-memory database per suite); only specs import them
# - national-id-cleanup.ts runs in a request too, but shares its driver queries with migration
#   20261125000000; each reads with the tenant in its filter and each write names an identity
#   such a read returned (the file's header says so)
ALLOWED=(
  "backend/src/infrastructure/multi-tenancy/tenant.plugin.ts"
  "backend/src/infrastructure/multi-tenancy/migrate-tenant-data.ts"
  "backend/src/migrations/"
  "backend/src/scripts/"
  "backend/src/infrastructure/secrets/key-rotation.ts"
  "backend/src/testing/"
  "backend/src/modules/identity/national-id-cleanup.ts"
)

build_prune() {
  local args=()
  for p in "${ALLOWED[@]}"; do
    args+=(-not -path "*/$p*")
  done
  printf '%s ' "${args[@]}"
}

# What the guard looks for is the reach for a raw handle, whatever is done with it afterwards (an
# operation, a call, an alias, an argument):
# 1. a `.collection` member followed by a call (`db.collection('x')`, `connection.collection('x')`)
#    or by any member other than `name` / `collectionName` (`model.collection.bulkWrite(`);
# 2. `.collection`, `.collections` or `.getClient` on a model, connection or database: a receiver
#    named `model`, `connection`, `conn`, `db` or `mongoose`, a name ending in `Model`,
#    `Connection`, `Conn` or `Db`, or a call or index result; this catches
#    `const col = this.model.collection;` and `this.connection.collections`;
# 3. a `.db` member or call (`model.db`, `client.db()`), unless only `models`, `model` or
#    `startSession` of the connection follow it;
# 4. a computed member `['collection']`, `['collections']` or `['db']`;
# 5. `collection`, `collections`, `db` or `getClient` destructured from a receiver as in 2.
# A `collection:` schema option or a `collection` property of plain data (`t.collection`) is no
# hit. Between the parts may stand whitespace (line breaks included), comments, `?.` for a dot,
# non-null assertions (`db!.`) and type arguments before a call (`collection<Doc>(`).
#
# What the guard cannot see: a handle passed in from an allowed file (a `db` parameter whose value
# an allowed file reached for); a model or connection held under a name 2 does not know (`m`),
# when it is aliased with no member or call after `.collection`; a member named at run time
# (`model[key]`, `Reflect.get(model, 'collection')`); and code outside backend/src.
GAP='(?:\s|//[^\n]*|/\*[\s\S]*?\*/)*'
BANG="(?:!${GAP})*"
DOT="${GAP}${BANG}\\??\\.${GAP}"
CALL="${GAP}${BANG}(?:\\?\\.${GAP})?(?:(?&TYPEARGS)${GAP})?\\("
INDEX="${GAP}${BANG}(?:\\?\\.${GAP})?\\["
# A model, connection or database by its name, or the result of a call or an index
RECV='(?:(?<![\w$])(?:[\w$]*(?:Model|Connection|Conn|Db)|model|connection|conn|db|mongoose)(?![\w$])|(?<=[)\]]))'
META='(?:name|collectionName)\b'
CONN_SAFE='(?:models|model|startSession)\b'
KEYS='(?:collections?|db)'
QUOTED="(?:'${KEYS}'|\"${KEYS}\"|\`${KEYS}\`)"
# TYPEARGS: `<...>` with nested `<...>`, no parentheses
DEFINE='(?(DEFINE)(?<TYPEARGS><(?:[^<>()]++|(?&TYPEARGS))*>))'
PATTERN="${DOT}collection\\b(?:${CALL}|${INDEX}|${DOT}(?!${META})[\\w\$])"
PATTERN+="|${RECV}${DOT}(?:collections?|getClient)\\b(?!${DOT}${META})"
PATTERN+="|${DOT}db\\b(?!${DOT}${CONN_SAFE})"
PATTERN+="|(?:(?<=[\\w\$)\\]!])|\\?\\.)\\[${GAP}${QUOTED}${GAP}\\]"
PATTERN+="|\\{[^{}]*(?<![\\w\$.])(?:collections?|db|getClient)(?![\\w\$])[^{}]*\\}${GAP}=${GAP}"
PATTERN+="(?:this${DOT})?(?:[\\w\$]+${DOT})*${RECV}(?!${DOT}|[\\w\$])"
PATTERN+="${DEFINE}"

# Each file is read whole, so a match may span lines; a hit prints as `file:line:text`, where
# line is the line the match starts on, once per line.
HITS=$(eval "find \"$BACKEND_SRC\" -type f -name '*.ts' -not -name '*.spec.ts' -not -name '*.test.ts' $(build_prune) -print0" |
  PATTERN="$PATTERN" xargs -0 -r perl -0777 -ne '
    my %seen;
    while (/$ENV{PATTERN}/g) {
      my $line = 1 + (substr($_, 0, $-[0]) =~ tr/\n//);
      next if $seen{$line}++;
      my $start = rindex($_, "\n", $-[0]) + 1;
      my $end = index($_, "\n", $-[0]);
      $end = length($_) if $end < 0;
      print "$ARGV:$line:", substr($_, $start, $end - $start), "\n";
    }')

if [[ -n "$HITS" ]]; then
  echo "$HITS"
  echo "" >&2
  echo "ERROR: raw MongoDB collection access found. These bypass the tenant plugin." >&2
  echo "Fix: use the Mongoose Model (model.find(), model.updateOne(), etc.). For intentional" >&2
  echo "system-wide queries, pass { skipTenantScope: true } in the options object." >&2
  exit 1
fi

echo "OK: no tenant-plugin bypasses found"
