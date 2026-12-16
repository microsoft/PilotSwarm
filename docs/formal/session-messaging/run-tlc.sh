#!/usr/bin/env bash
# Writes each case's .cfg (cfg files are git-ignored), runs TLC, and prints
# "<case> <PASS|VIOLATED|ERROR> expected=<...> <states>". Needs java and tla2tools.jar (TLA2TOOLS).
set -u
cd "$(dirname "$0")"
JAR=${TLA2TOOLS:-tla2tools.jar}
SAFE="TypeOK NoUnauthorizedExposure NoFreshLegacy"
# case | CheckArrival | CheckRelease | ReuseAllow | RecheckRetry | TrustFreshLegacy | LegacyCarried | invariants | expected
CASES="
main|TRUE|TRUE|FALSE|TRUE|FALSE|FALSE|$SAFE|PASS
main_legacy|TRUE|TRUE|FALSE|TRUE|FALSE|TRUE|$SAFE|PASS
arrival_only|TRUE|FALSE|FALSE|TRUE|FALSE|FALSE|NoUnauthorizedExposure|VIOLATED
v1088_nocheck|FALSE|FALSE|FALSE|FALSE|FALSE|TRUE|NoUnauthorizedExposure|VIOLATED
reuse_allow|TRUE|TRUE|TRUE|TRUE|FALSE|FALSE|NoUnauthorizedExposure|VIOLATED
retry_unchecked|TRUE|TRUE|FALSE|FALSE|FALSE|FALSE|NoUnauthorizedExposure|VIOLATED
trust_fresh_legacy|TRUE|TRUE|FALSE|TRUE|TRUE|FALSE|NoFreshLegacy|VIOLATED
witness_NoExposure|TRUE|TRUE|FALSE|TRUE|FALSE|TRUE|NoExposure|VIOLATED
witness_NoDropAfterChange|TRUE|TRUE|FALSE|TRUE|FALSE|TRUE|NoDropAfterChange|VIOLATED
witness_NoLegacyReleased|TRUE|TRUE|FALSE|TRUE|FALSE|TRUE|NoLegacyReleased|VIOLATED
witness_NoRetryReleased|TRUE|TRUE|FALSE|TRUE|FALSE|TRUE|NoRetryReleased|VIOLATED
"
fails=0
while IFS='|' read -r n ca cr ra rr tf lc inv want; do
  [ -n "$n" ] || continue
  cfg="QueuedSessionMessage_$n.cfg"
  printf 'SPECIFICATION Spec\nCONSTANTS CheckArrival = %s\n          CheckRelease = %s\n          ReuseAllow = %s\n          RecheckRetry = %s\n          TrustFreshLegacy = %s\n          LegacyCarried = %s\n          MaxMsgs = 2\n          MaxChanges = 2\nINVARIANTS %s\n' "$ca" "$cr" "$ra" "$rr" "$tf" "$lc" "$inv" > "$cfg"
  out=$(java -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -deadlock -workers auto -metadir "/tmp/tlc-qsm-$n" -config "$cfg" QueuedSessionMessage.tla 2>&1)
  if grep -q "No error has been found" <<<"$out"; then got=PASS
  elif grep -q "is violated" <<<"$out"; then got=VIOLATED
  else got=ERROR; echo "$out" | tail -15; fi
  st=$(grep -o '[0-9,]* distinct states found' <<<"$out" | head -1)
  [ "$got" = "$want" ] || fails=$((fails+1))
  echo "$n $got expected=$want $st"
done <<<"$CASES"
echo "unexpected=$fails"; exit $fails
