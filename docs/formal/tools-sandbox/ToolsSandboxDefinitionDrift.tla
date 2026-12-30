-------------------- MODULE ToolsSandboxDefinitionDrift --------------------
(* Refines Start of ToolsSandboxMembers for the tool definitions of
   an image. A turn opens with the class (read or write) and the input of a
   tool. A sandbox that starts later in the turn can run a newer image.
   One tool, one call at a time, one checkout that another session can lock.
   Not modelled: a call that is lost, and the retry of a recorded call (it
   needs the same startId, so the same image). *)
EXTENDS Naturals
CONSTANTS
    CheckClass,    (* a tool that writes in the running image makes the call a writer *)
    CheckInput,    (* other input in the running image refuses the call *)
    CheckReader,   (* a read-only caller never becomes a writer *)
    CheckAgain,    (* the checks run for every start of the sandbox in one call *)
    ReopenFresh,   (* every turn opens with new definitions *)
    SendRunning,   (* the provider gets the tool list of the image that runs *)
    CompareDigest, (* images are told apart by their definitions, not only by the revision that the operator gives *)
    Images
ASSUME {CheckClass, CheckInput, CheckReader, CheckAgain, ReopenFresh, SendRunning, CompareDigest} \subseteq BOOLEAN /\ Images \in 2..4
VARIABLES
    image,    (* class and input of the tool in every image, and whether the image has the other tools of the first one *)
    current,  (* the image that a sandbox gets when it starts *)
    box,      (* the running image; 0: stopped *)
    starts,   (* how often the sandbox started: names the allocation *)
    turn,     (* the image that the turn opened with; 0: no turn *)
    known,    (* the image that the last turn opened with; 0: none yet *)
    call,
    lease,    (* holder of the checkout *)
    refused,  (* a call was refused, and no later call ran yet *)
    wrongList (* the provider refused the tool list, whatever the called tool is *)
vars == <<image, current, box, starts, turn, known, call, lease, refused, wrongList>>

(* The operator forgets to raise the revision after the second image. *)
Revision(i) == IF i = 1 THEN 1 ELSE 2
Same(i, j) == IF CompareDigest THEN i = j ELSE Revision(i) = Revision(j)

NoCall == [step |-> "none", class |-> "read", reader |-> FALSE, box |-> 0, start |-> 0, checked |-> FALSE]
Init ==
    /\ image \in [1..Images -> [class : {"read", "write"}, input : {"a", "b"}, others : BOOLEAN]]
    /\ current = 1 /\ box = 0 /\ starts = 0 /\ turn = 0 /\ known = 0
    /\ call = NoCall /\ lease = "free" /\ refused = FALSE /\ wrongList = FALSE

Rollout ==
    /\ current < Images /\ current' = current + 1
    /\ UNCHANGED <<image, box, starts, turn, known, call, lease, refused, wrongList>>

(* Sandboxes stop only while no recorded call runs. *)
Stop ==
    /\ box # 0 /\ call.step # "running" /\ starts < Images + 1
    /\ box' = 0 /\ UNCHANGED <<image, current, starts, turn, known, call, lease, refused, wrongList>>

(* A stopped sandbox opens with the current image, a running one with its own. *)
OpenTurn ==
    /\ turn = 0
    /\ turn' = IF ~ReopenFresh /\ known # 0 THEN known ELSE IF box # 0 THEN box ELSE current
    /\ known' = turn'
    /\ UNCHANGED <<image, current, box, starts, call, lease, refused, wrongList>>
EndTurn ==
    /\ turn # 0 /\ call.step = "none"
    /\ turn' = 0 /\ UNCHANGED <<image, current, box, starts, known, call, lease, refused, wrongList>>

BeginCall ==
    /\ turn # 0 /\ call.step = "none"
    /\ \E reader \in (IF image[turn].class = "read" THEN BOOLEAN ELSE {FALSE}) :   (* the opening refuses the other case *)
          call' = [NoCall EXCEPT !.step = "acquire", !.class = image[turn].class, !.reader = reader]
    /\ UNCHANGED <<image, current, box, starts, turn, known, lease, refused, wrongList>>
(* A provider refuses a list with a tool that the running image does not have. *)
Acquire ==
    /\ call.step = "acquire"
    /\ box' = IF box = 0 THEN current ELSE box
    /\ starts' = IF box = 0 THEN starts + 1 ELSE starts
    /\ wrongList' = (~(SendRunning /\ ~Same(box', turn)) /\ image[turn].others /\ ~image[box'].others)
    /\ call' = IF wrongList' THEN NoCall ELSE [call EXCEPT !.step = "check", !.box = box', !.start = starts']
    /\ refused' = (refused \/ wrongList')
    /\ UNCHANGED <<image, current, turn, known, lease>>

(* The class only rises. A refused call ends before it is recorded. *)
Reclassify ==
    /\ call.step = "check"
    /\ LET skip == Same(call.box, turn) \/ (~CheckAgain /\ call.checked)
           raised == ~skip /\ CheckClass /\ image[call.box].class = "write"
           refuse == \/ ~skip /\ CheckInput /\ image[call.box].input # image[turn].input
                     \/ raised /\ CheckReader /\ call.reader
       IN /\ call' = IF refuse THEN NoCall
                     ELSE [call EXCEPT !.step = "record", !.checked = ~skip \/ @, !.class = IF raised THEN "write" ELSE @]
          /\ refused' = (refused \/ refuse)
    /\ UNCHANGED <<image, current, box, starts, turn, known, lease, wrongList>>

(* One transaction: the allocation must still run, and a writer needs the checkout. *)
Record ==
    /\ call.step = "record" /\ box # 0 /\ call.start = starts
    /\ call.class = "write" => lease = "free"
    /\ call' = [call EXCEPT !.step = "running"]
    /\ lease' = IF call.class = "write" THEN "call" ELSE lease
    /\ UNCHANGED <<image, current, box, starts, turn, known, refused, wrongList>>
AcquireAgain ==
    /\ call.step \in {"check", "record"} /\ (box = 0 \/ call.start # starts)
    /\ call' = [call EXCEPT !.step = "acquire"]
    /\ UNCHANGED <<image, current, box, starts, turn, known, lease, refused, wrongList>>
Finish ==
    /\ call.step = "running" /\ call' = NoCall
    /\ lease' = IF lease = "call" THEN "free" ELSE lease
    /\ refused' = FALSE
    /\ UNCHANGED <<image, current, box, starts, turn, known, wrongList>>

OtherLocks == /\ lease = "free" /\ lease' = "other" /\ UNCHANGED <<image, current, box, starts, turn, known, call, refused, wrongList>>
OtherReleases == /\ lease = "other" /\ lease' = "free" /\ UNCHANGED <<image, current, box, starts, turn, known, call, refused, wrongList>>

Progress == OpenTurn \/ EndTurn \/ BeginCall \/ Acquire \/ Reclassify \/ Record \/ AcquireAgain \/ Finish
Next == Rollout \/ Stop \/ Progress \/ OtherLocks \/ OtherReleases
Spec == Init /\ [][Next]_vars
(* The agent calls the tool again and again: a turn without a call proves nothing. *)
FairSpec == Spec /\ WF_vars(OpenTurn) /\ SF_vars(EndTurn) /\ SF_vars(BeginCall) /\ WF_vars(Acquire) /\ WF_vars(Reclassify)
                 /\ SF_vars(Record) /\ WF_vars(AcquireAgain) /\ WF_vars(Finish) /\ WF_vars(OtherReleases)

TypeOK ==
    /\ current \in 1..Images /\ {box, turn, known, call.box} \subseteq 0..Images
    /\ {starts, call.start} \subseteq 0..(Images + 2)
    /\ call.step \in {"none", "acquire", "check", "record", "running"} /\ call.class \in {"read", "write"}
    /\ lease \in {"free", "call", "other"} /\ {refused, wrongList, call.checked, call.reader} \subseteq BOOLEAN
Inv_Drift_WriterHoldsCheckout == call.step = "running" /\ image[box].class = "write" => lease = "call"
Inv_Drift_InputFitsImage == call.step = "running" => image[box].input = image[turn].input
Inv_Drift_ReaderNeverWrites == call.step = "running" /\ call.reader => call.class = "read"
(* Another tool that is gone never stops this call. *)
Inv_Drift_ListFitsImage == ~wrongList
(* A refused call never freezes the session: a later call runs. *)
Live_Drift_SessionGoesOn == refused ~> ~refused
W_NoRaisedClass == ~(call.step = "running" /\ image[turn].class = "read" /\ call.class = "write")
W_NoReaderRefused == [][~(call.reader /\ call.step = "check" /\ image[call.box].input = image[turn].input /\ call'.step = "none")]_vars
W_NoRefusalThenRun == [][~(refused /\ ~refused')]_vars
=============================================================================
