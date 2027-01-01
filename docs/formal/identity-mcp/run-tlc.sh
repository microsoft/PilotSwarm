#!/usr/bin/env bash
# Writes each case's .cfg (cfg files are git-ignored), runs TLC, and prints
# "<case> <PASS|VIOLATED|ERROR> expected=<...> <states>". Needs java and tla2tools.jar (TLA2TOOLS).
set -u
cd "$(dirname "$0")"
JAR=${TLA2TOOLS:-tla2tools.jar}
SAFE="TypeOK SendOnlyUnderLiveGrant NoSendAfterEnd PublicNoCredential OneLiveHost AuthorizationFirst NoStaleForward HttpNoStaleSend"
# case | NoGrantCheck | KeepGrantOnEnd | PublicGrant | NoForwardRecheck | NoCoalesce | invariants | expected
CASES="
main|FALSE|FALSE|FALSE|FALSE|FALSE|$SAFE|PASS
nogrant|TRUE|FALSE|FALSE|FALSE|FALSE|SendOnlyUnderLiveGrant|VIOLATED
nogrant_order|TRUE|FALSE|FALSE|FALSE|FALSE|AuthorizationFirst|VIOLATED
keepgrant|FALSE|TRUE|FALSE|FALSE|FALSE|NoSendAfterEnd|VIOLATED
publicgrant|FALSE|FALSE|TRUE|FALSE|FALSE|PublicNoCredential|VIOLATED
norecheck|FALSE|FALSE|FALSE|TRUE|FALSE|NoStaleForward|VIOLATED
norecheck_http|FALSE|FALSE|FALSE|TRUE|FALSE|HttpNoStaleSend|VIOLATED
nocoalesce|FALSE|FALSE|FALSE|FALSE|TRUE|OneLiveHost|VIOLATED
witness_NoCredentialedSend|FALSE|FALSE|FALSE|FALSE|FALSE|NoCredentialedSend|VIOLATED
witness_NoPublicForward|FALSE|FALSE|FALSE|FALSE|FALSE|NoPublicForward|VIOLATED
witness_NoOverlap|FALSE|FALSE|FALSE|FALSE|FALSE|NoOverlap|VIOLATED
witness_NoJoinedStart|FALSE|FALSE|FALSE|FALSE|FALSE|NoJoinedStart|VIOLATED
witness_NoForwardRefusal|FALSE|FALSE|FALSE|FALSE|FALSE|NoForwardRefusal|VIOLATED
witness_NoHttpSend|FALSE|FALSE|FALSE|FALSE|FALSE|NoHttpSend|VIOLATED
witness_NoHttpStaleRefusal|FALSE|FALSE|FALSE|FALSE|FALSE|NoHttpStaleRefusal|VIOLATED
"
fails=0
while IFS='|' read -r n ng kg pg nr nc inv want; do
  [ -n "$n" ] || continue
  cfg="McpDispatch_$n.cfg"
  printf 'SPECIFICATION Spec\nCONSTANTS NoGrantCheck = %s\n          KeepGrantOnEnd = %s\n          PublicGrant = %s\n          NoForwardRecheck = %s\n          NoCoalesce = %s\n          MaxGen = 2\nINVARIANTS %s\n' "$ng" "$kg" "$pg" "$nr" "$nc" "$inv" > "$cfg"
  out=$(java -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -deadlock -workers auto -metadir "/tmp/tlc-mcp-$n" -config "$cfg" McpDispatch.tla 2>&1)
  if grep -q "No error has been found" <<<"$out"; then got=PASS
  elif grep -q "is violated" <<<"$out"; then got=VIOLATED
  else got=ERROR; echo "$out" | tail -20; fi
  st=$(grep -o '[0-9,]* distinct states found' <<<"$out" | head -1)
  [ "$got" = "$want" ] || fails=$((fails+1))
  echo "$n $got expected=$want $st"
done <<<"$CASES"
echo "unexpected=$fails"; exit $fails
