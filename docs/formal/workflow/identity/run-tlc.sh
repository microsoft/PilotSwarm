#!/usr/bin/env bash
# Writes each case's .cfg (cfg files are git-ignored), runs TLC, and prints
# "<case> <PASS|VIOLATED|ERROR> expected=<...> <states>". Needs java and tla2tools.jar (TLA2TOOLS).
set -u
cd "$(dirname "$0")"
JAR=${TLA2TOOLS:-tla2tools.jar}
SAFE="TypeOK NoClusterCredsInIdentityTree LookupFailureNeverRegular IdentityStepsScoped"
# case | FailOpen | WrongStepRow | invariants | expected
CASES="
main|FALSE|FALSE|$SAFE|PASS
wrongrow|FALSE|TRUE|$SAFE|PASS
failopen|TRUE|FALSE|LookupFailureNeverRegular|VIOLATED
failopen_creds|TRUE|FALSE|NoClusterCredsInIdentityTree|VIOLATED
witness_NoLookupRefusal|FALSE|TRUE|NoLookupRefusal|VIOLATED
witness_NoOwnerAgentStep|FALSE|TRUE|NoOwnerAgentStep|VIOLATED
witness_NoRegularStep|FALSE|TRUE|NoRegularStep|VIOLATED
witness_NoSandboxRefusal|FALSE|TRUE|NoSandboxRefusal|VIOLATED
witness_NoSandboxedScript|FALSE|TRUE|NoSandboxedScript|VIOLATED
"
fails=0
while IFS='|' read -r n fo wr inv want; do
  [ -n "$n" ] || continue
  cfg="WorkflowIdentity_$n.cfg"
  printf 'SPECIFICATION Spec\nCONSTANTS FailOpen = %s\n          WrongStepRow = %s\n          MaxRuns = 3\nINVARIANTS %s\n' "$fo" "$wr" "$inv" > "$cfg"
  out=$(java -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -deadlock -workers auto -metadir "/tmp/tlc-$n" -config "$cfg" WorkflowIdentity.tla 2>&1)
  if grep -q "No error has been found" <<<"$out"; then got=PASS
  elif grep -q "is violated" <<<"$out"; then got=VIOLATED
  else got=ERROR; fi
  st=$(grep -o '[0-9,]* distinct states found' <<<"$out" | head -1)
  [ "$got" = "$want" ] || fails=$((fails+1))
  echo "$n $got expected=$want $st"
done <<<"$CASES"
# SEC-WF-001: WorkflowMessaging.tla | CheckOnDelivery | IgnoreRoot | invariants | expected
MCASES="
msg_main|TRUE|FALSE|TypeOK NoCrossTreeDelivery|PASS
msg_entryonly|FALSE|FALSE|NoCrossTreeDelivery|VIOLATED
msg_ignoreroot|TRUE|TRUE|NoCrossTreeDelivery|VIOLATED
msg_witness_NoSameTreeDelivery|TRUE|FALSE|NoSameTreeDelivery|VIOLATED
msg_witness_NoManagedDelivery|TRUE|FALSE|NoManagedDelivery|VIOLATED
msg_witness_NoCrossTreeRefusal|TRUE|FALSE|NoCrossTreeRefusal|VIOLATED
"
while IFS='|' read -r n cd ir inv want; do
  [ -n "$n" ] || continue
  cfg="WorkflowMessaging_$n.cfg"
  printf 'SPECIFICATION Spec\nCONSTANTS CheckOnDelivery = %s\n          IgnoreRoot = %s\n          MaxMsgs = 2\nINVARIANTS %s\n' "$cd" "$ir" "$inv" > "$cfg"
  out=$(java -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -deadlock -workers auto -metadir "/tmp/tlc-$n" -config "$cfg" WorkflowMessaging.tla 2>&1)
  if grep -q "No error has been found" <<<"$out"; then got=PASS
  elif grep -q "is violated" <<<"$out"; then got=VIOLATED
  else got=ERROR; fi
  st=$(grep -o '[0-9,]* distinct states found' <<<"$out" | head -1)
  [ "$got" = "$want" ] || fails=$((fails+1))
  echo "$n $got expected=$want $st"
done <<<"$MCASES"
echo "unexpected=$fails"; exit $fails
