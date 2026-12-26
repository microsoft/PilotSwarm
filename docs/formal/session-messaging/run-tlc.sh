#!/usr/bin/env bash
# Writes each case's .cfg (cfg files are git-ignored), runs TLC, and prints
# "<case> <PASS|VIOLATED|ERROR> expected=<...> <states>". Needs java and tla2tools.jar (TLA2TOOLS).
set -u
cd "$(dirname "$0")"
JAR=${TLA2TOOLS:-tla2tools.jar}
SAFE="TypeOK NoUnauthorizedExposure NoFreshLegacy NoRecipientTrace NoLostWake NoOlderCompositeRelease"
# Constants, in order: CheckArrival CheckRelease ReuseAllow RecheckRetry TrustFreshLegacy LegacyCarried FinalCheck
# RecheckStash CheckWorkflow TrustNoOrigin NoOriginCarried KeepWake DedupFirst WindowOnRefusal OldRecipient FenceWorkflow
# KeepDerivedNote SplitDecision OlderComposite TrustOlderComposite OlderWake HoldAllowAcrossReport.
# case | 22 constants (T/F) | invariants | expected
CASES="
main|T T F T F F T T T F F T F F F T F F F F T F|$SAFE|PASS
main_legacy|T T F T F T T T T F T T F F F T F F T F T F|$SAFE|PASS
main_old_recipient|T T F T F F T T T F F T F F T T F F F F T F|$SAFE|PASS
arrival_only|T F F T F F F T T F F T F F F T F F F F T F|NoUnauthorizedExposure|VIOLATED
v1088_nocheck|F F F F F T F F F F F T F F F T F F F F T F|NoUnauthorizedExposure|VIOLATED
reuse_allow|T T T T F F T T T F F T F F F T F F F F T F|NoUnauthorizedExposure|VIOLATED
retry_unchecked|T T F F F F T T T F F T F F F T F F F F T F|NoUnauthorizedExposure|VIOLATED
trust_fresh_legacy|T T F T T F T T T F F T F F F T F F F F T F|NoFreshLegacy|VIOLATED
final_unchecked|T T F T F F F T T F F T F F F T F F F F T F|NoUnauthorizedExposure|VIOLATED
stash_unchecked|T T F T F F T F T F F T F F F T F F F F T F|NoUnauthorizedExposure|VIOLATED
workflow_enqueue_only|T T F T F F T T F F F T F F F T F F F F T F|NoUnauthorizedExposure|VIOLATED
trust_no_origin|T T F T F F T T T T T T F F F T F F F F T F|NoUnauthorizedExposure|VIOLATED
drop_wake|T T F T F F T T T F F F F F F T F F F F T F|NoLostWake|VIOLATED
dedup_first|T T F T F F T T T F F T T F F T F F F F T F|NoRecipientTrace|VIOLATED
window_on_refusal|T T F T F F T T T F F T F T F T F F F F T F|NoRecipientTrace|VIOLATED
workflow_no_fence|T T F T F F T T T F F T F F T F F F F F T F|NoUnauthorizedExposure|VIOLATED
keep_derived_note|T T F T F F T T T F F T F F F T T F F F T F|NoUnauthorizedExposure|VIOLATED
split_decision|T T F T F F T T T F F T F F F T F T F F T F|NoUnauthorizedExposure|VIOLATED
hold_allow_across_report|T T F T F F T T T F F T F F F T F F F F T T|NoUnauthorizedExposure|VIOLATED
trust_older_composite|T T F T F T T T T F T T F F F T F F T T T F|NoOlderCompositeRelease|VIOLATED
no_older_wake|T T F T F T T T T F T T F F F T F F T F F F|NoLostWake|VIOLATED
witness_NoExposure|T T F T F T T T T F T T F F F T F F T F T F|NoExposure|VIOLATED
witness_NoDropAfterChange|T T F T F T T T T F T T F F F T F F T F T F|NoDropAfterChange|VIOLATED
witness_NoLegacyReleased|T T F T F T T T T F T T F F F T F F T F T F|NoLegacyReleased|VIOLATED
witness_NoRetryReleased|T T F T F T T T T F T T F F F T F F T F T F|NoRetryReleased|VIOLATED
witness_NoStashReleased|T T F T F T T T T F T T F F F T F F T F T F|NoStashReleased|VIOLATED
witness_NoWorkflowReleased|T T F T F T T T T F T T F F F T F F T F T F|NoWorkflowReleased|VIOLATED
witness_NoWakeDelivered|T T F T F T T T T F T T F F F T F F T F T F|NoWakeDelivered|VIOLATED
witness_NoReportRound|T T F T F T T T T F T T F F F T F F T F T F|NoReportRound|VIOLATED
"
NAMES="CheckArrival CheckRelease ReuseAllow RecheckRetry TrustFreshLegacy LegacyCarried FinalCheck RecheckStash CheckWorkflow TrustNoOrigin NoOriginCarried KeepWake DedupFirst WindowOnRefusal OldRecipient FenceWorkflow KeepDerivedNote SplitDecision OlderComposite TrustOlderComposite OlderWake HoldAllowAcrossReport"
fails=0
while IFS='|' read -r n flags inv want; do
  [ -n "$n" ] || continue
  cfg="QueuedSessionMessage_$n.cfg"
  {
    printf 'SPECIFICATION Spec\nCONSTANTS\n'
    set -- $flags
    for name in $NAMES; do v=$1; shift; [ "$v" = T ] && v=TRUE || v=FALSE; printf '  %s = %s\n' "$name" "$v"; done
    printf '  MaxMsgs = %s\n  MaxChanges = %s\nINVARIANTS %s\n' "${MAX_MSGS:-2}" "${MAX_CHANGES:-2}" "$inv"
  } > "$cfg"
  out=$(java -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -deadlock -workers auto -metadir "/tmp/tlc-qsm-$n" -config "$cfg" QueuedSessionMessage.tla 2>&1)
  if grep -q "No error has been found" <<<"$out"; then got=PASS
  elif grep -q "is violated" <<<"$out"; then got=VIOLATED
  else got=ERROR; echo "$out" | tail -15; fi
  st=$(grep -o '[0-9,]* distinct states found' <<<"$out" | tail -1)
  [ "$got" = "$want" ] || fails=$((fails+1))
  echo "$n $got expected=$want $st"
done <<<"$CASES"
echo "unexpected=$fails"; exit $fails
