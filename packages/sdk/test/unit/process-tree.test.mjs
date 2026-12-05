/**
 * Session workspaces: process-tree.ts, the helpers that stop background
 * shells the Copilot CLI will not cancel (docs/proposals/session-workspaces.md
 * 4.5). The kill itself is tested in session-workspace-release.test.mjs.
 *
 * The first tests run the kill rules on an injected process table, so they
 * run the same on every platform; the rest use real processes on Linux.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import {
    AUXV_WORD_BYTES, auxvClockTicks, bindShellProcess, defaultProcessHost, killListedShells, killListedShellsEach, killProcessTree,
    killShellProcessScope, killShellProcessScopes, linuxStartClock, processIds, processStartTimeMs, readProcess, shellProcessScope,
    taskProcessAlive,
} from "../../dist/process-tree.js";
import { ManagedSession } from "../../dist/managed-session.js";
import { cancelBackgroundTasksWithin } from "../../dist/session-manager.js";
import { fakeProcessHost, fakeTaskSession } from "../helpers/fake-process-host.mjs";

/** A task's start, in epoch milliseconds. */
const T = 1_700_000_000_000;

/**
 * The layout the CLI makes (probed on SDK 1.0.34), as a process table: this
 * process, the CLI below it, a wrapper that leads a new session and group,
 * the shell the task reports with a child, and a daemon the shell started
 * that left its tree (re-parented to PID 1) and leads a group of its own.
 */
function cliLayout({ selfPid = 1000, platform = "linux", now, ...modes } = {}) {
    return fakeProcessHost({
        platform, selfPid, now, ...modes,
        processes: [
            { pid: selfPid, ppid: selfPid === 1 ? 0 : 1, pgid: selfPid, sid: selfPid, start: T - 60_000 },
            { pid: 100, ppid: selfPid, pgid: selfPid, sid: selfPid, start: T - 30_000 },
            { pid: 200, ppid: 100, pgid: 200, sid: 200, start: T - 5 },
            { pid: 201, ppid: 200, pgid: 200, sid: 200, start: T - 4 },
            { pid: 210, ppid: 201, pgid: 200, sid: 200, start: T + 100 },
            { pid: 202, ppid: 1, pgid: 202, sid: 200, start: T + 50 },
        ],
    });
}
const pids = (host) => [...host.table.keys()].sort((a, b) => a - b);
const cancelTasks = (session, options) => ManagedSession.prototype.cancelBackgroundTasks.call(session, options);

test("when this process is PID 1 (a container without an init), a shell's own session is still its scope (review 377 SF-1)", () => {
    const host = cliLayout({ selfPid: 1 });
    // A session led by a direct child of this process: nothing sits between them, so it could be the CLI's own.
    host.add({ pid: 300, ppid: 1, pgid: 300, sid: 300, start: T - 3 });
    host.add({ pid: 301, ppid: 300, pgid: 300, sid: 300, start: T - 2 });

    const scope = shellProcessScope(201, T, { host });
    assert.deepEqual(scope, { kind: "session", id: 200, leader: { pid: 200, start: T - 5 } });
    assert.equal(shellProcessScope(301, T, { host }), undefined, "a session a direct child leads");
    assert.equal(shellProcessScope(100, T, { host }), undefined, "the CLI shares this process's session");

    assert.equal(killShellProcessScope(scope, { host }), true);
    assert.deepEqual(host.kills, [-200, 202], "the shell's group, then the daemon that left it");
    assert.deepEqual(pids(host), [1, 100, 300, 301]);
});

test("a raw-pid kill signals only the process bound, by its exact start, and each child as listed (review 377 SF-2)", () => {
    const host = cliLayout();
    const { identity } = bindShellProcess(201, T, { host });
    assert.deepEqual(identity, { pid: 201, start: T - 4 });
    // The pid now runs another process that started one tick later.
    host.remove(201);
    host.add({ pid: 201, ppid: 200, pgid: 200, sid: 200, start: T - 3 });
    assert.equal(killProcessTree(201, { identity, host }), false);
    assert.equal(killListedShells([{ pid: 201, identity }], { host }), 0);
    assert.deepEqual(host.kills, []);

    // A child that changed between the listing and its signal is spared; the rest of the tree is not.
    const other = cliLayout();
    const bound = bindShellProcess(201, T, { host: other }).identity;
    const snapshot = other.snapshot();
    other.remove(210);
    other.add({ pid: 210, ppid: 1, pgid: 210, sid: 210, start: T + 900 });
    assert.equal(killProcessTree(201, { identity: bound, host: other, snapshot }), true);
    assert.deepEqual(other.kills, [201]);
    assert.equal(other.table.has(210), true, "the process that took the child's pid lives");
});

test("nothing is signalled once the caller's deadline has passed, even part way through a kill (review 377 SF-2)", () => {
    let clock = 0;
    // Each deadline check moves the clock on by 1 ms: the table read, then the shell's read and signal take 0-2.
    const host = cliLayout({ now: () => clock++ });
    const { identity, scope } = bindShellProcess(201, T, { host });
    assert.equal(killProcessTree(201, { identity, host, deadline: 3 }), true);
    assert.deepEqual(host.kills, [201], "the child's check came after the deadline");
    assert.equal(host.table.has(210), true);

    clock = 10;
    assert.deepEqual(killShellProcessScopes([scope], { host, deadline: 5 }), [false]);
    assert.equal(killListedShells([{ pid: 210, identity: { pid: 210, start: T + 100 }, scope }], { host, deadline: 5 }), 0);
    assert.deepEqual(host.kills, [201]);
});

test("a listed shell's kill is confirmed only when every read and signal it needed ran in time (#385)", () => {
    const host = cliLayout();
    const { identity, scope } = bindShellProcess(201, T, { host });
    assert.deepEqual(killListedShellsEach([{ pid: 201, identity, scope }, { pid: 999 }], { host }),
        [{ killed: true, confirmed: true }, { killed: false, confirmed: true }], "a shell bound to nothing has nothing to confirm");
    assert.deepEqual(pids(host), [100, 1000], "the shell, its group and the daemon in its session");

    const unreadable = cliLayout();
    const bound = bindShellProcess(201, T, { host: unreadable });
    unreadable.snapshot = () => undefined;
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...bound }], { host: unreadable }), [{ killed: false, confirmed: false }]);

    const late = cliLayout({ now: () => 10 });
    const lateBound = bindShellProcess(201, T, { host: late });
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...lateBound }], { host: late, deadline: 5 }), [{ killed: false, confirmed: false }]);
    assert.deepEqual([...unreadable.kills, ...late.kills], []);
});

test("#385 (review V-2): a process signalled once is not signalled again while its exit completes, and the kill is confirmed", () => {
    const host = cliLayout({ lingerOnKill: true });
    const { identity, scope } = bindShellProcess(201, T, { host });
    assert.ok(scope);
    assert.deepEqual(killListedShellsEach([{ pid: 201, identity, scope }], { host }), [{ killed: true, confirmed: true }]);
    for (const pid of [200, 201, 210, 202]) {
        assert.equal(host.kills.filter((target) => target === pid).length, 1, `${pid} is signalled by itself once`);
    }
    host.reap();
    assert.deepEqual(pids(host), [100, 1000]);
});

test("#385 (review V-2): a kill is not confirmed when a process it had to check could not be read or signalled", () => {
    // A child whose row cannot be read now: it may still run.
    const unread = cliLayout({ unknownReads: [210] });
    const bound = bindShellProcess(201, T, { host: unread });
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...bound }], { host: unread }),
        [{ killed: true, confirmed: false, pending: [{ pid: 210, start: T + 100 }] }], "the child is kept for the next kill");
    assert.ok(unread.kills.includes(201));

    // A shell whose start can no longer be read is not signalled, and its kill is not confirmed.
    const undated = cliLayout();
    const { identity } = bindShellProcess(201, T, { host: undated });
    undated.table.get(201).start = Number.NaN;
    assert.deepEqual(killListedShellsEach([{ pid: 201, identity }], { host: undated }), [{ killed: false, confirmed: false }]);
    assert.deepEqual(undated.kills, []);

    // A signal that fails (EPERM) leaves the process; the other targets are still killed.
    const denied = cliLayout({ killError: [[210, "EPERM"]] });
    const deniedBound = bindShellProcess(201, T, { host: denied });
    assert.deepEqual(killListedShellsEach([{ pid: 201, identity: deniedBound.identity }], { host: denied }),
        [{ killed: true, confirmed: false, pending: [{ pid: 210, start: T + 100 }] }]);
    assert.deepEqual(denied.kills, [201]);
    assert.equal(denied.table.has(210), true);

    // A scope leader that cannot be read: nothing in the scope is signalled.
    const leader = cliLayout({ unknownReads: [200] });
    const leaderBound = bindShellProcess(201, T, { host: leader });
    assert.ok(leaderBound.scope);
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...leaderBound }], { host: leader }), [{ killed: true, confirmed: false }]);
    assert.deepEqual(leader.kills, [201, 210], "the tree is killed by identity; the scope is left");
    assert.equal(leader.table.has(202), true);
});

test("#385 (PR review): a child the first kill could not signal is kept, and a later kill reaches it by its identity once its shell is gone", () => {
    const host = cliLayout({ unknownReads: [210] });
    // Bound without a scope, as a shell still in the CLI's session is: only the shell's tree reaches the child.
    const { identity } = bindShellProcess(201, T, { host });
    const [first] = killListedShellsEach([{ pid: 201, identity }], { host });
    assert.deepEqual(first, { killed: true, confirmed: false, pending: [{ pid: 210, start: T + 100 }] });
    assert.deepEqual(host.kills, [201]);
    // The child is re-parented once its shell is gone.
    host.table.get(210).ppid = 1;
    assert.deepEqual(killListedShellsEach([{ pid: 201, identity }], { host }), [{ killed: false, confirmed: true }],
        "from the shell alone, the next kill finds nothing to do");
    const shell = { pid: 201, identity, pending: first.pending };
    assert.deepEqual(killListedShellsEach([shell], { host }), [{ killed: false, confirmed: false, pending: first.pending }],
        "a child still unreadable stays kept");
    host.unknownReads.delete(210);
    assert.deepEqual(killListedShellsEach([shell], { host }), [{ killed: true, confirmed: true }]);
    assert.deepEqual(host.kills, [201, 210]);
    assert.equal(host.table.has(210), false);

    // A kept pid that now runs another process is spared, and the shell is confirmed.
    const reused = cliLayout({ unknownReads: [210] });
    const reusedBound = bindShellProcess(201, T, { host: reused });
    const [kept] = killListedShellsEach([{ pid: 201, identity: reusedBound.identity }], { host: reused });
    reused.remove(210);
    reused.add({ pid: 210, ppid: 1, pgid: 210, sid: 210, start: T + 900 });
    assert.deepEqual(killListedShellsEach([{ pid: 201, identity: reusedBound.identity, pending: kept.pending }], { host: reused }),
        [{ killed: false, confirmed: true }]);
    assert.deepEqual(reused.kills, [201]);
    assert.equal(reused.table.has(210), true);
});

test("#385 (PR review): when a later kill follows, a partial process table signals nothing, so a child it left out is not lost with its shell", () => {
    // The shell's child is left out of the table. Killing the shell now would leave the child re-parented, and no
    // later table would tie it to the shell.
    const host = cliLayout({ unknown: [210] });
    // Bound without a scope, as a shell still in the CLI's session is: only the shell's tree reaches the child.
    const { identity } = bindShellProcess(201, T, { host });
    const shell = { pid: 201, identity };
    assert.deepEqual(killListedShellsEach([shell, { pid: 999 }], { host, retryLater: true }),
        [{ killed: false, confirmed: false, deferred: true }, { killed: false, confirmed: true }]);
    assert.deepEqual(host.kills, []);
    host.unknown.delete(210);
    assert.deepEqual(killListedShellsEach([shell], { host, retryLater: true }), [{ killed: true, confirmed: true }]);
    assert.deepEqual(host.kills, [201, 210]);

    // The last kill signals what the table shows, and the child left out of it survives the shell.
    const last = cliLayout({ unknown: [210] });
    const lastBound = bindShellProcess(201, T, { host: last });
    assert.deepEqual(killListedShellsEach([{ pid: 201, identity: lastBound.identity }], { host: last }),
        [{ killed: true, confirmed: false }]);
    assert.deepEqual(last.kills, [201]);

    // A scoped shell waits too, keeping what earlier kills kept, and the next kill ends its session.
    const scoped = cliLayout({ unknown: [555] });
    scoped.add({ pid: 555, ppid: 1, start: T });
    const bound = bindShellProcess(201, T, { host: scoped });
    assert.ok(bound.identity && bound.scope);
    const pending = [{ pid: 777, start: T + 1 }];
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...bound, pending }], { host: scoped, retryLater: true }),
        [{ killed: false, confirmed: false, deferred: true, pending }]);
    assert.deepEqual(scoped.kills, []);
    scoped.unknown.delete(555);
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...bound, pending }], { host: scoped, retryLater: true }),
        [{ killed: true, confirmed: true }]);
    assert.deepEqual(pids(scoped), [100, 555, 1000]);

    // A table that cannot be read at all waits the same way.
    const failed = cliLayout();
    const failedBound = bindShellProcess(201, T, { host: failed });
    failed.snapshot = () => undefined;
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...failedBound }], { host: failed, retryLater: true }),
        [{ killed: false, confirmed: false, deferred: true }]);
    assert.deepEqual(failed.kills, []);
});

test("#385 (review C10-1): when a later kill follows only some shells, a partial table defers only those; the others are killed as far as it shows", () => {
    const host = cliLayout({ unknown: [555] });
    host.add({ pid: 555, ppid: 1, start: T });
    // A second shell still in the CLI's session, with a child the table shows.
    host.add({ pid: 301, ppid: 100, pgid: 1000, sid: 1000, start: T + 6 });
    host.add({ pid: 310, ppid: 301, pgid: 1000, sid: 1000, start: T + 200 });
    const first = { pid: 201, ...bindShellProcess(201, T, { host }) };
    const second = { pid: 301, ...bindShellProcess(301, T + 10, { host }) };
    assert.ok(first.identity && second.identity);
    assert.deepEqual(killListedShellsEach([first, second], { host, retryLater: (shell) => shell.pid === 201 }),
        [{ killed: false, confirmed: false, deferred: true }, { killed: true, confirmed: false }]);
    assert.deepEqual(host.kills, [301, 310]);
    assert.ok(host.table.has(201) && host.table.has(210), "the deferred shell and its child are left for the next kill");
});

test("#385 (review C4-2): kept processes nested in one another are each walked once, and once the deadline has passed they are kept without a walk", () => {
    // A chain below the shell whose rows cannot be read: 210 -> 211 -> 212.
    const host = cliLayout({ unknownReads: [210, 211, 212] });
    host.add({ pid: 211, ppid: 210, pgid: 200, sid: 200, start: T + 110 });
    host.add({ pid: 212, ppid: 211, pgid: 200, sid: 200, start: T + 120 });
    const { identity } = bindShellProcess(201, T, { host });
    const chain = [{ pid: 210, start: T + 100 }, { pid: 211, start: T + 110 }, { pid: 212, start: T + 120 }];
    const [first] = killListedShellsEach([{ pid: 201, identity }], { host });
    assert.deepEqual(first, { killed: true, confirmed: false, pending: chain });
    host.table.get(210).ppid = 1;

    // Count the process reads and the scans of the table (one per index of the children).
    const reads = [];
    const read = host.read;
    host.read = (pid, deadline) => { reads.push(pid); return read(pid, deadline); };
    let scans = 0;
    const snapshot = host.snapshot;
    host.snapshot = (deadline) => {
        const rows = snapshot(deadline);
        const values = rows.values.bind(rows);
        rows.values = () => { scans++; return values(); };
        return rows;
    };
    const shell = { pid: 201, identity, pending: first.pending };
    assert.deepEqual(killListedShellsEach([shell], { host }), [{ killed: false, confirmed: false, pending: chain }]);
    assert.deepEqual(reads, [210, 211, 212], "each kept process is read once, not again from each one above it");
    assert.equal(scans, 1, "the table is indexed once");

    // The table read uses the whole budget: the kept processes are kept, unwalked and unread.
    reads.length = 0;
    scans = 0;
    let clock = 0;
    host.now = () => clock;
    const timed = host.snapshot;
    host.snapshot = (deadline) => { const rows = timed(deadline); clock = 100; return rows; };
    assert.deepEqual(killListedShellsEach([shell], { host, deadline: 50 }), [{ killed: false, confirmed: false, pending: chain }]);
    assert.deepEqual(reads, []);
    assert.equal(scans, 0, "nothing is walked: the shell is gone and the kept processes are past the deadline");
    assert.deepEqual(host.kills, [201]);
});

test("#385 (testing review C4-1): a kept process whose start was unknown is never signalled, and its shell is unconfirmed while its pid runs", () => {
    const host = cliLayout();
    const { identity } = bindShellProcess(201, T, { host });
    host.table.get(210).start = Number.NaN;
    const [first] = killListedShellsEach([{ pid: 201, identity }], { host });
    assert.deepEqual(first, { killed: true, confirmed: false, pending: [{ pid: 210, start: Number.NaN }] });
    // Its start can be read again, but nothing tells whether it is still the process the first kill saw.
    host.table.get(210).ppid = 1;
    host.table.get(210).start = T + 100;
    const shell = { pid: 201, identity, pending: first.pending };
    assert.deepEqual(killListedShellsEach([shell], { host }), [{ killed: false, confirmed: false, pending: first.pending }]);
    assert.deepEqual(host.kills, [201]);
    host.remove(210);
    assert.deepEqual(killListedShellsEach([shell], { host }), [{ killed: false, confirmed: true }], "confirmed once its pid is gone");
});

test("#385 (review V-2): a partial process table still binds and kills, but does not confirm; a hidden process is not found", () => {
    // An unrelated process whose row cannot be read.
    const partial = cliLayout({ unknown: [555] });
    partial.add({ pid: 555, ppid: 1, start: T });
    const bound = bindShellProcess(201, T, { host: partial });
    assert.ok(bound.identity && bound.scope, "the shell is bound from the rows that could be read");
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...bound }], { host: partial }), [{ killed: true, confirmed: false }]);
    assert.deepEqual(pids(partial), [100, 555, 1000], "every readable target was killed");

    // An unrelated process this one may not read (a /proc that hides it).
    const hidden = cliLayout({ hidden: [555] });
    hidden.add({ pid: 555, ppid: 1, start: T });
    const hiddenBound = bindShellProcess(201, T, { host: hidden });
    assert.ok(hiddenBound.identity && hiddenBound.scope);
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...hiddenBound }], { host: hidden }), [{ killed: true, confirmed: true }]);
    assert.deepEqual(pids(hidden), [100, 555, 1000]);
});

test("#385 (review V-2): a group signal proves nothing about one member: the fresh sweep reaches every member, or the kill is not confirmed", () => {
    // A member of the group whose signal fails: the group signal still succeeds for the others.
    const spared = cliLayout({ killError: [[203, "EPERM"]] });
    spared.add({ pid: 203, ppid: 200, pgid: 200, sid: 200, start: T + 10 });
    const sparedBound = bindShellProcess(201, T, { host: spared });
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...sparedBound }], { host: spared }), [{ killed: true, confirmed: false }]);
    assert.ok(spared.kills.includes(-200));
    assert.equal(spared.table.has(203), true);

    // A member that moves to another group of the session between the table read and the group signal.
    const moved = cliLayout();
    moved.add({ pid: 203, ppid: 200, pgid: 200, sid: 200, start: T + 10 });
    const movedBound = bindShellProcess(201, T, { host: moved });
    const kill = moved.kill;
    moved.kill = (target, signal) => {
        if (target === -200) moved.table.get(203).pgid = 203;
        return kill(target, signal);
    };
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...movedBound }], { host: moved }), [{ killed: true, confirmed: true }]);
    assert.ok(moved.kills.includes(203), "the sweep after the group signal found it");
    assert.deepEqual(pids(moved), [100, 1000]);

    // Without session ids (macOS), a group scope is swept member by member too.
    const group = cliLayout({
        platform: "darwin", freshReads: false,
        onKill: (target, h) => { if (target === -200) h.add({ pid: 204, ppid: 1, pgid: 200, start: T + 20 }); },
    });
    const groupBound = bindShellProcess(201, T, { host: group });
    assert.equal(groupBound.scope?.kind, "group");
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...groupBound }], { host: group }), [{ killed: true, confirmed: true }]);
    assert.ok(group.kills.includes(204), "a member that joined the group as it was signalled");
    assert.equal(group.table.has(204), false);
});

test("#385 (review F-1): on a host without /proc, each signal and leader check reads its target again, so a pid that changed hands since the table read is spared", () => {
    // A tree kill from a table read before a child's pid passed to another process.
    const tree = cliLayout({ platform: "darwin", freshReads: false });
    const treeBound = bindShellProcess(201, T, { host: tree });
    const table = tree.snapshot();
    tree.remove(210);
    tree.add({ pid: 210, ppid: 1, pgid: 210, start: T + 900 });
    assert.equal(killProcessTree(201, { identity: treeBound.identity, snapshot: table, host: tree }), true);
    assert.equal(tree.kills.includes(210), false, "the pid's new process is not signalled");
    assert.equal(tree.table.get(210)?.start, T + 900);

    // A group sweep whose table still lists a member after its pid passed to another process.
    let grouped = false;
    const group = cliLayout({
        platform: "darwin", freshReads: false,
        onKill: (target, h) => { if (target === -200) { grouped = true; h.add({ pid: 205, ppid: 1, pgid: 205, start: T + 900 }); } },
    });
    group.add({ pid: 205, ppid: 1, pgid: 200, start: T + 30 });
    const groupBound = bindShellProcess(201, T, { host: group });
    const groupSnapshot = group.snapshot;
    group.snapshot = () => {
        const rows = groupSnapshot();
        if (grouped) rows.set(205, { pid: 205, ppid: 1, pgid: 200, zombie: false, start: T + 30 });
        return rows;
    };
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...groupBound }], { host: group }), [{ killed: true, confirmed: true }]);
    assert.equal(group.kills.includes(205), false, "the stale member's pid is not signalled");
    assert.equal(group.table.get(205)?.start, T + 900);

    // A scope whose group emptied and whose id a new leader took, while the table still lists the old leader.
    const reused = cliLayout({ platform: "darwin", freshReads: false });
    const reusedBound = bindShellProcess(201, T, { host: reused });
    for (const pid of [200, 201, 210]) reused.remove(pid);
    reused.add({ pid: 200, ppid: 1, pgid: 200, start: T + 900 });
    reused.add({ pid: 206, ppid: 200, pgid: 200, start: T + 901 });
    const reusedSnapshot = reused.snapshot;
    reused.snapshot = () => {
        const rows = reusedSnapshot();
        rows.set(200, { pid: 200, ppid: 100, pgid: 200, zombie: false, start: T - 5 });
        return rows;
    };
    assert.deepEqual(killShellProcessScopes([reusedBound.scope], { host: reused }), [false]);
    assert.deepEqual(reused.kills, [], "neither the new group nor its members are signalled");
});

/**
 * Issue 453: two shells bound on cliLayout, A (201, session 200) and B (301, session 300, with daemon 302). Then A's
 * session ends and its id passes to a new session whose leader exited, leaving members 206 (group 200) and 207.
 */
function reusedScopeLayout(modes) {
    const host = cliLayout(modes);
    host.add({ pid: 300, ppid: 100, pgid: 300, sid: 300, start: T - 3 });
    host.add({ pid: 301, ppid: 300, pgid: 300, sid: 300, start: T - 2 });
    host.add({ pid: 302, ppid: 1, pgid: 302, sid: 300, start: T + 60 });
    const shells = [201, 301].map((pid) => ({ pid, ...bindShellProcess(pid, T, { host }) }));
    assert.deepEqual(shells.map((shell) => shell.scope?.id), [200, 300]);
    for (const pid of [200, 201, 210, 202]) host.remove(pid);
    host.add({ pid: 206, ppid: 1, pgid: 200, sid: 200, start: T + 900 });
    host.add({ pid: 207, ppid: 1, pgid: 207, sid: 200, start: T + 901 });
    return { host, shells };
}

test("#453: a listed-shell kill does not sweep a scope whose leader it did not see, and still sweeps the others", () => {
    // When the kill starts, A's id is led by a new leader (another start), which exits during the kill.
    const { host, shells } = reusedScopeLayout({ onKill: (target, h) => { if (target === 301) h.remove(200); } });
    host.add({ pid: 200, ppid: 1, pgid: 200, sid: 200, start: T + 800 });
    assert.deepEqual(killListedShellsEach(shells, { host }), [{ killed: false, confirmed: false }, { killed: true, confirmed: true }]);
    assert.deepEqual(host.kills, [301, -300, 302], "B's shell, group and daemon only");
    assert.ok(host.table.has(206) && host.table.has(207), "the new session's members are not signalled");
});

test("#453: a leader the first table left out is read by itself before the kill", () => {
    // B's wrapper exits once its shell is killed. Every table leaves the wrapper out, but a read by pid finds it. A
    // shell deferred to the next kill, whose leader runs, comes first, so the kill runs on a shorter list.
    const { host, shells } = reusedScopeLayout({ onKill: (target, h) => { if (target === 301) h.remove(300); } });
    host.add({ pid: 400, ppid: 100, pgid: 400, sid: 400, start: T - 1 });
    host.add({ pid: 401, ppid: 400, pgid: 400, sid: 400, start: T - 1 });
    const deferred = { pid: 401, ...bindShellProcess(401, T, { host }) };
    assert.equal(deferred.scope?.id, 400);
    const snapshot = host.snapshot;
    host.snapshot = (deadline) => {
        const rows = snapshot(deadline);
        rows.delete(300);
        rows.partial = true;
        return rows;
    };
    assert.deepEqual(killListedShellsEach([deferred, ...shells], { host, retryLater: (shell) => shell === deferred }), [
        { killed: false, confirmed: false, deferred: true },
        { killed: false, confirmed: false },
        { killed: true, confirmed: false },
    ]);
    assert.deepEqual(host.kills, [301, 302], "B's daemon is swept; A's reused session and the deferred shell are not");
    assert.ok(host.table.has(206) && host.table.has(207) && host.table.has(401));
});

test("#453: a leader that is a zombie when the kill starts counts as seen", () => {
    // B's wrapper has exited but is not reaped yet; a reaping init reaps it once B's shell is killed.
    const { host, shells } = reusedScopeLayout({ onKill: (target, h) => { if (target === 301) h.remove(300); } });
    host.table.get(300).zombie = true;
    assert.deepEqual(killListedShellsEach(shells, { host }), [{ killed: false, confirmed: false }, { killed: true, confirmed: true }]);
    assert.deepEqual(host.kills, [301, 302], "B's daemon is swept");
});

test("#453: a shell with only a scope reads its leader by itself, and an emptied scope stays confirmed", () => {
    const host = cliLayout();
    const bound = bindShellProcess(201, T, { host });
    // No table is read before the scope kill, whose group signal ends the leader; the daemon is still swept.
    assert.deepEqual(killListedShellsEach([{ pid: 201, scope: bound.scope }], { host }), [{ killed: true, confirmed: true }]);
    assert.deepEqual(host.kills, [-200, 202]);
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...bound }], { host }), [{ killed: false, confirmed: true }]);
});

test("#385 (review F-1 deadline): once a read takes the rest of the budget, no process or table read starts", () => {
    // A shell's tree kill whose first read runs past the deadline.
    const tree = cliLayout({ platform: "darwin", freshReads: false });
    const bound = bindShellProcess(201, T, { host: tree });
    const reads = [];
    const read = tree.read;
    tree.read = (pid) => { reads.push(pid); tree.setClock(2_000); return read(pid); };
    const snapshots = tree.snapshots;
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...bound }], { host: tree, deadline: 1_000 }),
        [{ killed: false, confirmed: false, pending: [{ pid: 210, start: T + 100 }] }], "the child the deadline left is kept");
    assert.deepEqual(reads, [201], "neither the child nor the scope's leader is read");
    assert.equal(tree.snapshots, snapshots + 1, "the scope kill reads no table");
    assert.deepEqual(tree.kills, []);

    // A scope sweep whose member read runs past the deadline: the next scope's leader and member are not read.
    const group = cliLayout({
        platform: "darwin", freshReads: false,
        onKill: (target, h) => {
            if (target === -200) h.add({ pid: 205, ppid: 1, pgid: 200, start: T + 30 });
            if (target === -300) h.add({ pid: 305, ppid: 1, pgid: 300, start: T + 30 });
        },
    });
    group.add({ pid: 300, ppid: 100, pgid: 300, start: T - 3 });
    group.add({ pid: 301, ppid: 300, pgid: 300, start: T - 2 });
    const scopes = [bindShellProcess(201, T, { host: group }).scope, bindShellProcess(301, T, { host: group }).scope];
    assert.deepEqual(scopes.map((scope) => scope?.id), [200, 300]);
    const groupReads = [];
    const groupRead = group.read;
    group.read = (pid) => { groupReads.push(pid); if (pid === 205) group.setClock(2_000); return groupRead(pid); };
    assert.deepEqual(killShellProcessScopes(scopes, { host: group, deadline: 1_000 }), [true, true]);
    assert.deepEqual(groupReads, [200, 300, 200, 205]);
    assert.deepEqual(group.kills, [-200, -300], "no member is signalled past the deadline");

    // A table the deadline cut short (#453): the scope's leader it left out is not read by itself.
    const cut = cliLayout({ platform: "darwin", freshReads: false });
    const cutBound = bindShellProcess(201, T, { host: cut });
    const cutSnapshot = cut.snapshot;
    cut.snapshot = () => { const rows = cutSnapshot(); rows.delete(200); rows.partial = true; cut.setClock(2_000); return rows; };
    const cutReads = [];
    const cutRead = cut.read;
    cut.read = (pid) => { cutReads.push(pid); return cutRead(pid); };
    killListedShellsEach([{ pid: 201, ...cutBound }], { host: cut, deadline: 1_000 });
    assert.deepEqual(cutReads, []);
    assert.deepEqual(cut.kills, []);
});

test("#385 (review V-2): a scope kill is not confirmed when members keep appearing or a later table read fails", () => {
    // Every member signalled starts another in the session, in a group of its own.
    let next = 300;
    const forking = cliLayout({
        onKill: (target, h) => { if (target > 0) { h.add({ pid: next, ppid: 1, pgid: next, sid: 200, start: T + next }); next++; } },
    });
    const forkingBound = bindShellProcess(201, T, { host: forking });
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...forkingBound }], { host: forking }), [{ killed: true, confirmed: false }]);

    const failing = cliLayout();
    const failingBound = bindShellProcess(201, T, { host: failing });
    const snapshot = failing.snapshot;
    let reads = 0;
    // The kill's own reads: the trees, the scopes, then the sweep after the group signal.
    failing.snapshot = () => (++reads <= 2 ? snapshot() : undefined);
    assert.deepEqual(killListedShellsEach([{ pid: 201, ...failingBound }], { host: failing }), [{ killed: true, confirmed: false }]);
    assert.equal(reads, 3);
    assert.equal(failing.table.has(202), true, "the daemon the sweep would have reached");
});

test("a cancel that answers only after the deadline leaves the loop without a signal (review 377 SF-2)", async () => {
    let clock = T;
    const host = cliLayout({ now: () => clock });
    // CLI 1.0.83 answers { cancelled: false } after an abort; here the answer also comes after the caller gave up.
    const session = fakeTaskSession(host, [{ id: "sh", type: "shell", pid: 201, startedAt: T }], async () => {
        clock = T + 10_000;
        return { cancelled: false };
    });
    await assert.rejects(cancelTasks(session, { deadline: T + 5_000 }), /deadline/);
    assert.deepEqual(host.kills, []);
    assert.equal(host.table.has(201), true);
});

test("a shell whose start cannot be read, or whose task has no start, is never signalled (review 377 SF-2)", async () => {
    const unreadable = cliLayout();
    unreadable.table.get(201).start = Number.NaN;
    assert.deepEqual(bindShellProcess(201, T, { host: unreadable }), {});
    assert.equal(shellProcessScope(201, T, { host: unreadable }), undefined);
    assert.equal(killProcessTree(201, { identity: { pid: 201, start: Number.NaN }, host: unreadable }), false);
    const undated = cliLayout();
    assert.deepEqual(bindShellProcess(201, undefined, { host: undated }), {}, "without the task's start the pid is not tied to it");

    for (const [host, startedAt] of [[unreadable, T], [undated, undefined]]) {
        const session = fakeTaskSession(host, [{ id: "sh", type: "shell", pid: 201, startedAt }], async () => ({ cancelled: false }));
        await assert.rejects(cancelTasks(session, { rounds: 1, pauseMs: 0 }), /still active/);
        assert.deepEqual(host.kills, []);
    }
});

test("on Windows nothing is signalled, whatever the process table says (review 377 SF-2)", async () => {
    const host = cliLayout({ platform: "win32" });
    const scope = shellProcessScope(201, T, { host: cliLayout() });
    assert.ok(scope, "the same layout has a scope on Linux");
    const identity = { pid: 201, start: T - 4 };
    assert.deepEqual(bindShellProcess(201, T, { host }), {});
    assert.equal(shellProcessScope(201, T, { host }), undefined);
    assert.equal(killProcessTree(201, { identity, host }), false);
    assert.deepEqual(killShellProcessScopes([scope], { host }), [false]);
    assert.equal(killListedShells([{ pid: 201, identity, scope }], { host }), 0);
    const session = fakeTaskSession(host, [{ id: "sh", type: "shell", pid: 201, startedAt: T }], async () => ({ cancelled: false }));
    await assert.rejects(cancelTasks(session, { rounds: 1, pauseMs: 0 }), /still active/);
    assert.deepEqual(host.kills, []);
});

test("one cancel that never answers holds back neither the other cancels nor the kills (review 377 SF-3)", { timeout: 10_000 }, async () => {
    const host = cliLayout();
    // A second shell, in a session of its own.
    host.add({ pid: 300, ppid: 100, pgid: 300, sid: 300, start: T - 5 });
    host.add({ pid: 301, ppid: 300, pgid: 300, sid: 300, start: T - 4 });
    const session = fakeTaskSession(host, [
        { id: "a1", type: "shell", pid: 201, startedAt: T },
        { id: "a2", type: "shell", pid: 301, startedAt: T },
    ], async (task) => {
        if (task.id === "a2") return new Promise(() => {});
        host.remove(task.pid);
        return { cancelled: true };
    });
    const cancelled = await cancelTasks(session, { cancelWaitMs: 20, pauseMs: 0 });
    assert.equal(cancelled, 2, "a1 by its cancel, a2 by the kill of the process bound to it");
    assert.deepEqual(session.calls, ["list", "cancel:a1", "cancel:a2", "list"]);
    assert.equal(host.table.has(202), false, "a1's daemon went with a1's session");
    assert.deepEqual(pids(host), [100, 1000]);
});

test("a cancel bounded by its caller's wait kills an unanswered cancel inside that wait, and does nothing after it (review 377)", { timeout: 10_000 }, async () => {
    const host = cliLayout({ now: () => Date.now() });
    const kills = [];
    const kill = host.kill;
    host.kill = (target, signal) => { if (signal !== 0) kills.push(Date.now()); return kill(target, signal); };
    // The shell's cancel never answers, and the agent task can only be cancelled: it stays listed.
    const session = fakeTaskSession(host, [
        { id: "sh", type: "shell", pid: 201, startedAt: T },
        { id: "ag", type: "agent", startedAt: T },
    ], () => new Promise(() => {}));
    const managed = { cancelBackgroundTasks: (options) => cancelTasks(session, options) };
    const t0 = Date.now();
    await assert.rejects(cancelBackgroundTasksWithin(managed, "test cancel", 400, { pauseMs: 50 }), /400 ms|deadline/);
    const callsAtDeadline = session.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(kills.length > 0 && kills.every((at) => at < t0 + 400), true, "the shell was killed inside the wait");
    assert.equal(host.table.has(201), false);
    assert.equal(session.calls.length, callsAtDeadline, "nothing was listed or cancelled after the caller gave up");
});

test("#456: a teardown's cancel and a shutdown's list read the process table with their deadline, and none after it, also not once per shell", async () => {
    // A table or pid read that runs records its deadline; once the deadline has passed it reads nothing, as on the real hosts.
    const twoShells = () => {
        const host = cliLayout();
        host.add({ pid: 300, ppid: 100, pgid: 300, sid: 300, start: T - 5 });
        host.add({ pid: 301, ppid: 300, pgid: 300, sid: 300, start: T - 4 });
        const { snapshot, read } = host;
        host.reads = [];
        host.pidReads = [];
        host.snapshot = (deadline = Infinity) => {
            if (!(host.now() < deadline)) return undefined;
            host.reads.push(deadline);
            return snapshot();
        };
        host.read = (pid, deadline = Infinity) => {
            if (!(host.now() < deadline)) return null;
            host.pidReads.push(deadline);
            return read(pid);
        };
        const session = fakeTaskSession(host, [
            { id: "a1", type: "shell", pid: 201, startedAt: T },
            { id: "a2", type: "shell", pid: 301, startedAt: T },
        ]);
        return { host, session };
    };
    // The CLI answers the task list just as the deadline passes.
    const answerAt = ({ host, session }, deadline) => {
        const list = session.copilotSession.rpc.tasks.list;
        session.copilotSession.rpc.tasks.list = async () => {
            await Promise.resolve();
            host.setClock(deadline);
            return list();
        };
    };
    const listShells = (session, deadline) => ManagedSession.prototype.listBackgroundShells.call(session, [], { deadline });

    const inTime = twoShells();
    const listed = await listShells(inTime.session, 100);
    assert.deepEqual(listed.map((shell) => shell.identity?.pid), [201, 301], "both shells are bound in time");
    assert.deepEqual(inTime.host.reads, [100], "one read, with the deadline");
    assert.equal(await cancelTasks(inTime.session, { deadline: 100, pauseMs: 0 }), 2);
    assert.ok(inTime.host.reads.length > 1 && inTime.host.reads.every((deadline) => deadline === 100), "the cancel's reads have its deadline");
    assert.ok(inTime.host.pidReads.length > 0 && inTime.host.pidReads.every((deadline) => deadline === 100), "so do its pid reads");

    // Answered at the deadline, a shutdown's list throws, as at its caller's timer: the caller uses the shells listed earlier.
    const late = twoShells();
    answerAt(late, 100);
    await assert.rejects(listShells(late.session, 100), /deadline/);
    assert.deepEqual([late.host.reads, late.host.pidReads], [[], []]);
    // A table read that starts in time but ends at the deadline with no table, or cut short, throws the same way (review COR-7, EDG-2r).
    const timedOut = twoShells();
    timedOut.host.snapshot = () => { timedOut.host.setClock(100); return undefined; };
    await assert.rejects(listShells(timedOut.session, 100), /deadline/);
    const cut = twoShells();
    const cutRead = cut.host.snapshot;
    cut.host.snapshot = (deadline) => {
        const table = cutRead(deadline);
        table.delete(301);
        table.partial = true;
        cut.host.setClock(100);
        return table;
    };
    await assert.rejects(listShells(cut.session, 100), /deadline/);

    const lateCancel = twoShells();
    answerAt(lateCancel, 100);
    await assert.rejects(cancelTasks(lateCancel.session, { deadline: 100, pauseMs: 0 }), /deadline/);
    assert.deepEqual([lateCancel.host.reads, lateCancel.host.pidReads], [[], []], "no read once the deadline has passed");
    assert.deepEqual(lateCancel.session.calls, ["list", "cancel:a1", "cancel:a2"], "each shell's cancel is still asked for");
    assert.deepEqual(lateCancel.host.kills, []);

    // With no table, a list with a deadline leaves its shells unbound; one without a deadline binds each shell, as before.
    for (const deadline of [100, undefined]) {
        const failed = twoShells();
        const snapshot = failed.host.snapshot;
        let first = true;
        failed.host.snapshot = (...args) => (first ? (first = false, undefined) : snapshot(...args));
        const shells = await listShells(failed.session, deadline);
        assert.deepEqual(shells.map((shell) => shell.identity?.pid), deadline ? [undefined, undefined] : [201, 301]);
    }
});

test("#456 (review COR-1): a task that now reports another pid, not bound again for want of a table, is not killed by its old binding", async () => {
    const host = cliLayout();
    host.add({ pid: 300, ppid: 100, pgid: 300, sid: 300, start: T - 5 });
    host.add({ pid: 301, ppid: 300, pgid: 300, sid: 300, start: T - 4 });
    const snapshot = host.snapshot;
    let readable = true;
    host.snapshot = (...args) => (readable ? snapshot(...args) : undefined);
    const task = { id: "sh", type: "shell", pid: 201, startedAt: T };
    let cancels = 0;
    // The first cancel is refused; then the task reports pid 301 and the table cannot be read until the next cancel.
    const session = fakeTaskSession(host, [task], async () => {
        if (++cancels === 1) {
            task.pid = 301;
            readable = false;
        } else readable = true;
        return { cancelled: false };
    });
    await assert.rejects(cancelTasks(session, { rounds: 2, pauseMs: 0 }), /still active/);
    assert.deepEqual(host.kills, [], "neither pid 201 nor its session was signalled");
    assert.ok(host.table.has(201));
});

test("#456 (review COR-6): a cancel with no deadline still binds each shell by its own read when the shared table fails", async () => {
    const host = cliLayout();
    const snapshot = host.snapshot;
    let first = true;
    host.snapshot = (...args) => (first ? (first = false, undefined) : snapshot(...args));
    // The CLI's cancel ends the shell only; the daemon 202 left in its session is reached through the shell's binding.
    const session = fakeTaskSession(host, [{ id: "sh", type: "shell", pid: 201, startedAt: T }]);
    assert.equal(await cancelTasks(session, { rounds: 3, pauseMs: 0 }), 1);
    assert.equal(host.table.has(202), false, "the daemon in the shell's session was killed");
});

/** An auxiliary vector (/proc/self/auxv): pairs of native words, type then value. */
const auxv = (pairs, { wordBytes = 8, littleEndian = true } = {}) => {
    const bytes = Buffer.alloc(pairs.length * 2 * wordBytes);
    pairs.flat().forEach((value, i) => {
        const at = i * wordBytes;
        if (wordBytes === 8) bytes[littleEndian ? "writeBigUInt64LE" : "writeBigUInt64BE"](BigInt(value), at);
        else bytes[littleEndian ? "writeUInt32LE" : "writeUInt32BE"](value, at);
    });
    return bytes;
};
const AT_PAGESZ = 6, AT_CLKTCK = 17;

/** The Linux start clock on files the test serves, the auxiliary vector in this host's layout; each read is recorded. */
function fakeStartClock(now, { btime = 1_700_000_000, ticks = 250 } = {}) {
    const reads = [];
    const native = { wordBytes: AUXV_WORD_BYTES, littleEndian: os.endianness() === "LE" };
    const files = { "/proc/stat": Buffer.from(`cpu  1 2 3\nbtime ${btime}\nprocesses 9\n`), "/proc/self/auxv": auxv([[AT_PAGESZ, 4096], [AT_CLKTCK, ticks], [0, 0]], native) };
    const readFile = (path) => {
        reads.push(path);
        if (!(path in files)) throw Object.assign(new Error(path), { code: "ENOENT" });
        return files[path];
    };
    return { clock: linuxStartClock(readFile, now), reads, files };
}

test("#456 review: the tick rate is read from the auxiliary vector, in its word size and byte order", () => {
    assert.equal(auxvClockTicks(auxv([[AT_PAGESZ, 4096], [AT_CLKTCK, 100], [0, 0]]), 8, true), 100);
    assert.equal(auxvClockTicks(auxv([[16, 0xbfebfbff], [AT_CLKTCK, 250], [0, 0]], { wordBytes: 4, littleEndian: false }), 4, false), 250);
    assert.equal(auxvClockTicks(auxv([[AT_PAGESZ, 4096], [0, 0], [AT_CLKTCK, 100]]), 8, true), undefined, "nothing after AT_NULL");
    assert.equal(auxvClockTicks(auxv([[AT_PAGESZ, 4096], [0, 0]]), 8, true), undefined);
    assert.equal(auxvClockTicks(auxv([[AT_CLKTCK, 0], [0, 0]]), 8, true), undefined);
    assert.equal(auxvClockTicks(auxv([[AT_PAGESZ, 4096], [AT_CLKTCK, 100]]).subarray(0, 24), 8, true), undefined, "a cut pair");
});

test("#456 review: the Linux start clock reads the boot time and tick rate once, and starts no read after the deadline", () => {
    let now = 100;
    const { clock, reads, files } = fakeStartClock(() => now);
    // Cold at the deadline: nothing is read and the start is unknown.
    assert.equal(clock.epochMs(500, 100), undefined);
    clock.warm(100);
    assert.deepEqual(reads, []);
    // In time, each file is read once: 500 ticks at 250 Hz is 2 s after boot.
    assert.equal(clock.epochMs(500, 101), 1_700_000_002_000);
    assert.deepEqual(reads, ["/proc/stat", "/proc/self/auxv"]);
    // Warm, it converts after the deadline too, and reads nothing more.
    assert.equal(clock.epochMs(250, 0), 1_700_000_001_000);
    assert.equal(clock.epochMs(Number.NaN), undefined);
    assert.equal(reads.length, 2);

    // The deadline passes during the boot-time read: the tick rate is not read until a later call in time.
    const split = fakeStartClock(() => now);
    split.files["/proc/stat"] = Object.assign(Buffer.from("btime 1700000000\n"), {
        toString() { now = 200; return Buffer.prototype.toString.call(this); },
    });
    now = 100;
    assert.equal(split.clock.epochMs(500, 200), undefined);
    assert.deepEqual(split.reads, ["/proc/stat"]);
    assert.equal(split.clock.epochMs(500, 300), 1_700_000_002_000);
    assert.deepEqual(split.reads, ["/proc/stat", "/proc/self/auxv"], "the boot time is not read again");

    // A boot time that cannot be read is read again next time; a tick rate that cannot be read is taken as 100.
    const missing = fakeStartClock(() => 0);
    delete missing.files["/proc/stat"];
    delete missing.files["/proc/self/auxv"];
    assert.equal(missing.clock.epochMs(500), undefined);
    missing.files["/proc/stat"] = Buffer.from("btime 1700000000\n");
    assert.equal(missing.clock.epochMs(500), 1_700_000_005_000);
    assert.deepEqual(missing.reads, ["/proc/stat", "/proc/stat", "/proc/self/auxv"]);
});

test("#456 review: with a cold start clock, a pid read that ends at the deadline reads no clock file; the task counts and its shell is not bound", () => {
    const host = cliLayout();
    // The fake's starts are epoch ms: a 1000 Hz clock booted at 1 s gives them one second late, within the slack.
    const { clock, reads } = fakeStartClock(host.now, { btime: 1, ticks: 1000 });
    host.startEpochMs = (info, deadline) => clock.epochMs(info.start, deadline);
    const read = host.read;
    host.read = (pid, deadline) => {
        const info = read(pid, deadline);
        if (deadline !== undefined) host.setClock(deadline);
        return info;
    };
    assert.equal(taskProcessAlive(201, T - 60_000, host, 100), true, "a start not read in time counts, as a pid not read does");
    assert.deepEqual(reads, []);
    const snapshot = host.snapshot();
    assert.deepEqual(bindShellProcess(201, T, { host, snapshot, deadline: 100 }), {}, "not bound by a pid it could not check");
    assert.equal(shellProcessScope(201, T, { host, snapshot, deadline: 100 }), undefined);
    assert.deepEqual(reads, []);

    // Read in time, the clock binds the shell, and once warm it answers after the deadline with no read.
    assert.deepEqual(bindShellProcess(201, T, { host, snapshot, deadline: 101 }).identity, { pid: 201, start: T - 4 });
    assert.equal(reads.length, 2);
    assert.equal(taskProcessAlive(201, T - 60_000, host, 100), false, "the pid was reused");
    assert.equal(reads.length, 2);
});

test("#456 review: this host's tick rate, read from /proc/self/auxv, is the one getconf gives", { skip: process.platform !== "linux" && "Linux only" }, (t) => {
    let ticks;
    try {
        ticks = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
    } catch (error) {
        if (error?.code === "ENOENT") return t.skip("getconf is not installed");
        throw error;
    }
    assert.equal(auxvClockTicks(fs.readFileSync("/proc/self/auxv")), ticks);
});

/** cliLayout behind a cold Linux start clock that records each warm; `reads` and `snapshots` end at their deadline. */
function coldClockLayout({ reads = false, snapshots = false } = {}) {
    const host = cliLayout();
    // The fake's starts are epoch ms: a 1000 Hz clock booted at 1 s gives them one second late, within the slack.
    const { clock, reads: clockReads } = fakeStartClock(host.now, { btime: 1, ticks: 1000 });
    host.startEpochMs = (info, deadline) => clock.epochMs(info.start, deadline);
    host.warms = [];
    host.warmStartClock = (deadline) => { host.warms.push(deadline); clock.warm(deadline); };
    const { read, snapshot } = host;
    const atDeadline = (deadline) => { if (deadline !== undefined) host.setClock(deadline); };
    if (reads) host.read = (pid, deadline) => { const info = read(pid, deadline); atDeadline(deadline); return info; };
    if (snapshots) host.snapshot = (deadline) => { const table = snapshot(deadline); atDeadline(deadline); return table; };
    return { host, clockReads };
}

test("#456 review (COR-B1): code that converts starts warms the clock before its read, so a read that ends at the deadline converts", async () => {
    const alive = coldClockLayout({ reads: true });
    assert.equal(taskProcessAlive(201, T - 60_000, alive.host, 100), false, "the pid was reused");
    assert.deepEqual([alive.host.warms, alive.clockReads.length], [[100], 2]);

    const bound = coldClockLayout({ snapshots: true });
    assert.deepEqual(bindShellProcess(201, T, { host: bound.host, deadline: 100 }).identity, { pid: 201, start: T - 4 });
    assert.ok(shellProcessScope(201, T, { host: coldClockLayout({ snapshots: true }).host, deadline: 100 }), "the scope too");

    // A shutdown's list: the check that each shell still runs warms the clock, so a table read that ends at the deadline binds.
    const listed = coldClockLayout({ snapshots: true });
    const session = fakeTaskSession(listed.host, [{ id: "a1", type: "shell", pid: 201, startedAt: T }]);
    const [shell] = await ManagedSession.prototype.listBackgroundShells.call(session, [], { deadline: 100 });
    assert.deepEqual(shell.identity, { pid: 201, start: T - 4 });
    assert.ok(shell.scope);
});

test("#456 review (COR-B1): a kill compares raw starts and never reads the start clock", () => {
    const { identity, scope } = bindShellProcess(201, T, { host: cliLayout() });
    const kill = (run) => {
        const { host, clockReads } = coldClockLayout();
        const result = run(host);
        assert.deepEqual([host.warms, clockReads], [[], []]);
        assert.ok(host.kills.length > 0);
        return result;
    };
    assert.equal(kill((host) => killProcessTree(201, { identity, host, deadline: 1_000 })), true);
    assert.deepEqual(kill((host) => killShellProcessScopes([scope], { host, deadline: 1_000 })), [true]);
    assert.deepEqual(kill((host) => killListedShellsEach([{ pid: 201, identity, scope }], { host, deadline: 1_000 })), [{ killed: true, confirmed: true }]);
});

test("one process-table read per pass serves every shell, however many a session has (review 377 SF-5)", async () => {
    const reads = async (count) => {
        const host = cliLayout();
        const tasks = [];
        for (let i = 0; i < count; i++) {
            // A wrapper leading its own session, its shell, and a daemon that left the shell's tree.
            const leader = 300 + 10 * i;
            host.add({ pid: leader, ppid: 100, pgid: leader, sid: leader, start: T - 5 });
            host.add({ pid: leader + 1, ppid: leader, pgid: leader, sid: leader, start: T - 4 });
            host.add({ pid: leader + 2, ppid: 1, pgid: leader + 2, sid: leader, start: T + 50 });
            tasks.push({ id: `sh${i}`, type: "shell", pid: leader + 1, startedAt: T });
        }
        const session = fakeTaskSession(host, tasks, async () => ({ cancelled: false }));
        assert.equal(await cancelTasks(session, { pauseMs: 0 }), count);
        assert.deepEqual(pids(host), [100, 200, 201, 202, 210, 1000], "every shell and daemon ended; nothing else did");
        return host.snapshots;
    };
    assert.equal(await reads(12), await reads(1));
});

test("a task's pid counts only while it runs the process the task started; a zombie does not run", () => {
    const host = cliLayout();
    assert.equal(taskProcessAlive(201, T, host), true);
    assert.equal(taskProcessAlive(201, T - 60_000, host), false, "the task is a minute older than the process: the pid was reused");
    assert.equal(taskProcessAlive(201, undefined, host), true, "without a start time, a live pid counts");
    host.table.get(201).zombie = true;
    assert.equal(taskProcessAlive(201, T, host), false);
    assert.equal(taskProcessAlive(1000, T, host), false, "never this process");
});

const linuxOnly = process.platform !== "linux" && "shell sessions are read from Linux /proc";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** True while the process runs: it exists and is not a zombie (a killed orphan waits as one until it is reaped). */
function running(pid) {
    try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]);
    } catch {
        return false;
    }
}

async function until(predicate, what, ms = 5_000) {
    const deadline = Date.now() + ms;
    while (!predicate()) {
        if (Date.now() > deadline) assert.fail(`timed out waiting until ${what}`);
        await pause(20);
    }
}

test("#385 (review C-N2): the Linux host reads a /proc error as gone (ENOENT), hidden (EACCES, EPERM) or unknown (EIO); only an unknown row marks a table partial", { skip: linuxOnly }, (t) => {
    const host = defaultProcessHost();
    assert.equal(host.freshReads, true, "the /proc host");
    const errors = { 4002: "EACCES", 4003: "EIO", 4004: "ENOENT", 4005: "EPERM" };
    const readFileSync = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (path, ...rest) => {
        const pid = /^\/proc\/(\d+)\/stat$/.exec(String(path))?.[1];
        if (pid === "4001") return "4001 (a (b) c) S 1 4001 4001 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0";
        if (pid === "4006") return "4006 (garbage)";
        if (pid in errors) throw Object.assign(new Error(errors[pid]), { code: errors[pid] });
        return readFileSync.call(fs, path, ...rest);
    });
    assert.deepEqual(host.read(4001), { pid: 4001, ppid: 1, pgid: 4001, sid: 4001, zombie: false, start: 12345 });
    assert.equal(host.read(4004), undefined, "ENOENT: gone");
    assert.equal(host.read(4002), null, "EACCES: hidden, it may still run");
    assert.equal(host.read(4005), null, "EPERM: hidden");
    assert.equal(host.read(4003), null, "EIO: unknown");
    assert.equal(host.read(4006), null, "a row that cannot be parsed: unknown");

    const readdirSync = fs.readdirSync;
    let entries = [];
    t.mock.method(fs, "readdirSync", (path, ...rest) => (String(path) === "/proc" ? entries : readdirSync.call(fs, path, ...rest)));
    entries = ["self", "4001", "4002", "4004", "4005"];
    const clean = host.snapshot();
    assert.deepEqual([...clean.keys()], [4001]);
    assert.equal(clean.partial, undefined, "a hidden or vanished row is left out without a mark");
    for (const unknown of ["4003", "4006"]) {
        entries = ["4001", unknown];
        const partial = host.snapshot();
        assert.deepEqual([...partial.keys()], [4001]);
        assert.equal(partial.partial, true, `row ${unknown} marks the table partial`);
    }
});

test("#385 (PR review): the Linux host starts no /proc read after the deadline; a table cut short is partial", { skip: linuxOnly }, (t) => {
    const host = defaultProcessHost();
    let clock = 0;
    t.mock.method(Date, "now", () => clock);
    const fake = new Set(["4001", "4002", "4003"]);
    const reads = [];
    const readFileSync = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (path, ...rest) => {
        const pid = /^\/proc\/(\d+)\/stat$/.exec(String(path))?.[1];
        if (!fake.has(pid)) return readFileSync.call(fs, path, ...rest);
        reads.push(Number(pid));
        clock += 10;
        return `${pid} (sh) S 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0`;
    });
    const readdirSync = fs.readdirSync;
    let listings = 0;
    t.mock.method(fs, "readdirSync", (path, ...rest) => {
        if (String(path) !== "/proc") return readdirSync.call(fs, path, ...rest);
        listings++;
        return [...fake];
    });

    const cut = host.snapshot(15);
    assert.deepEqual(reads, [4001, 4002], "no row is read once the deadline has passed");
    assert.deepEqual([...cut.keys()], [4001, 4002]);
    assert.equal(cut.partial, true, "a table cut short cannot show every process");

    reads.length = 0;
    listings = 0;
    clock = 100;
    assert.equal(host.snapshot(100), undefined, "a deadline that passed before the read: nothing is listed");
    assert.equal(listings, 0);
    assert.equal(host.read(4001, 100), null, "a read past the deadline: the process may still run");
    assert.deepEqual(reads, []);

    const whole = host.snapshot();
    assert.deepEqual([...whole.keys()], [4001, 4002, 4003]);
    assert.equal(whole.partial, undefined, "without a deadline the whole table is read");
    assert.equal(host.read(4001, clock + 1)?.start, 12345);
});

test("#456 review (EDG-6): the Linux host reads no clock file for a table or pid read, and reads the clock only in time", { skip: linuxOnly }, async (t) => {
    // A module instance of its own, so its start clock is cold.
    const fresh = await import("../../dist/process-tree.js?cold-start-clock");
    const host = fresh.defaultProcessHost();
    assert.equal(host.freshReads, true, "the /proc host");
    const clockFiles = [];
    const readFileSync = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (path, ...rest) => {
        if (["/proc/stat", "/proc/self/auxv"].includes(String(path))) clockFiles.push(String(path));
        return readFileSync.call(fs, path, ...rest);
    });
    const future = Date.now() + 60_000;
    const self = host.read(process.pid, future);
    assert.ok(self && Number.isFinite(self.start));
    assert.ok(host.snapshot(future)?.has(process.pid));
    assert.deepEqual(clockFiles, [], "a kill's reads compare raw starts");

    const past = Date.now() - 1;
    host.warmStartClock(past);
    assert.equal(host.startEpochMs(self, past), undefined, "cold, past the deadline: unknown");
    assert.deepEqual(clockFiles, [], "no clock read starts after the deadline");

    const started = host.startEpochMs(self);
    assert.ok(Math.abs(started - (Date.now() - process.uptime() * 1000)) < 5_000, `${started} is when this process started`);
    assert.deepEqual(clockFiles, ["/proc/stat", "/proc/self/auxv"]);
    assert.equal(host.startEpochMs(self, past), started, "warm, it converts past the deadline with no read");
    assert.equal(clockFiles.length, 2);
});

test("a process's start time is read from the host, to within a couple of seconds", { skip: process.platform === "win32" && "process start times use Linux /proc" }, async (t) => {
    const before = Date.now();
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    t.after(() => { try { process.kill(child.pid, "SIGKILL"); } catch {} });
    await pause(100);
    const started = processStartTimeMs(child.pid);
    assert.equal(typeof started, "number");
    assert.ok(Math.abs(started - before) < 2_500, `${started - before} ms off`);
});

test("a task's pid counts only while it runs the process the task started (review R4)", { skip: process.platform === "win32" && "process start times use Linux /proc" }, async (t) => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    t.after(() => { try { process.kill(child.pid, "SIGKILL"); } catch {} });
    await pause(100);
    const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();
    assert.equal(taskProcessAlive(child.pid, iso(0)), true, "started with the task");
    assert.equal(taskProcessAlive(child.pid, iso(-60_000)), false, "the task is a minute older than the process: the pid was reused");
    assert.equal(taskProcessAlive(child.pid), true, "without a start time, a live pid counts");
    assert.equal(taskProcessAlive(child.pid, "not a date"), true);
    assert.equal(taskProcessAlive(process.pid, iso(0)), false, "never this process");
    assert.equal(taskProcessAlive(1, iso(0)), false, "never pid 1");
    assert.equal(taskProcessAlive("123", iso(0)), false);
    process.kill(child.pid, "SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    assert.equal(taskProcessAlive(child.pid, iso(0)), false, "a dead pid does not count");
});

/** Live (not zombie) processes of a Linux session. */
function sessionMembers(sid) {
    const members = [];
    for (const entry of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        try {
            const stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
            const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
            if (fields[0] !== "Z" && Number(fields[3]) === sid) members.push(Number(entry));
        } catch { /* gone */ }
    }
    return members;
}

/**
 * The layout the CLI makes (probed on SDK 1.0.34): this process, then a CLI
 * process, then a wrapper that leads a new session, then the shell the task
 * reports. The shell starts a daemon that leaves its tree, as `cmd &` in a
 * subshell does.
 */
async function startShellLayout(t) {
    const startedAt = new Date().toISOString();
    const cli = spawn(process.execPath, ["-e", [
        "const { spawn } = require('node:child_process');",
        "const wrapper = spawn('sh', ['-c', process.env.PS_WRAP], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });",
        "wrapper.stdout.pipe(process.stdout);",
        "setInterval(() => {}, 1000);",
    ].join("\n")], {
        env: { ...process.env, PS_WRAP: "sh -c '(sleep 1000 &); exec sleep 1001' & echo $!; wait" },
        stdio: ["ignore", "pipe", "ignore"],
    });
    let sid;
    t.after(() => {
        for (const pid of sid ? sessionMembers(sid) : []) { try { process.kill(pid, "SIGKILL"); } catch {} }
        try { process.kill(cli.pid, "SIGKILL"); } catch {}
    });
    const shellPid = await new Promise((resolve, reject) => {
        let out = "";
        cli.stdout.on("data", (chunk) => {
            out += chunk;
            const match = /^(\d+)\n/.exec(out);
            if (match) resolve(Number(match[1]));
        });
        cli.once("exit", () => reject(new Error("the CLI stand-in exited")));
    });
    sid = processIds(shellPid)?.sid;
    // The daemon is the member re-parented away from the shell and the wrapper, not the subshell that starts it.
    let daemon;
    for (let i = 0; i < 100 && daemon === undefined; i++) {
        daemon = sid === undefined ? undefined : sessionMembers(sid).find((pid) => {
            const parent = processIds(pid)?.ppid;
            return pid !== shellPid && pid !== sid && parent !== undefined && parent !== shellPid && parent !== sid;
        });
        if (daemon === undefined) await pause(20);
    }
    assert.ok(sid !== undefined && daemon !== undefined, "the layout started");
    return { cli, shellPid, sid, daemon, startedAt };
}

test("a shell's own session is found below the CLI, and its kill reaches a daemon that left the shell's tree", { skip: linuxOnly }, async (t) => {
    const { cli, shellPid, sid, daemon, startedAt } = await startShellLayout(t);
    assert.equal(processIds(shellPid).ppid, sid, "the wrapper leads the session");
    assert.notEqual(processIds(daemon).ppid, shellPid, "the daemon left the shell's tree");
    assert.notEqual(processIds(daemon).ppid, sid);

    const scope = shellProcessScope(shellPid, startedAt);
    assert.deepEqual({ kind: scope?.kind, id: scope?.id }, { kind: "session", id: sid });
    assert.equal(shellProcessScope(cli.pid, startedAt), undefined, "the CLI shares this process's session");

    assert.equal(killShellProcessScope(scope), true);
    await until(() => sessionMembers(sid).length === 0, "nothing of the shell's session runs");
    assert.equal(running(cli.pid), true, "the CLI is not touched");
    assert.equal(killShellProcessScope(scope), false, "a scope with nothing left running is not signalled");
});

test("a session or group that this process, or a child of it, leads is never a shell's scope", { skip: linuxOnly }, async (t) => {
    const ownSession = spawn("sleep", ["30"], { stdio: "ignore" });
    const leader = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
    t.after(() => {
        for (const child of [ownSession, leader]) { try { process.kill(child.pid, "SIGKILL"); } catch {} }
    });
    await pause(100);
    const startedAt = new Date().toISOString();
    assert.equal(processIds(leader.pid).sid, leader.pid);
    assert.ok(bindShellProcess(leader.pid, startedAt).identity, "the start check passes, so the guard decides");
    assert.equal(shellProcessScope(ownSession.pid, startedAt), undefined, "this process's own session");
    assert.equal(shellProcessScope(leader.pid, startedAt), undefined, "a session led by a direct child, as the CLI could be");
    assert.equal(shellProcessScope(process.pid, startedAt), undefined);
    assert.equal(shellProcessScope(1, startedAt), undefined);
    assert.equal(killShellProcessScope({ kind: "session", id: process.pid }), false);
    assert.equal(killShellProcessScope({ kind: "group", id: 1 }), false);
});

test("a scope whose id went to a new leader is not killed", { skip: linuxOnly }, async (t) => {
    const leader = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
    t.after(() => { try { process.kill(leader.pid, "SIGKILL"); } catch {} });
    await pause(100);
    const start = readProcess(leader.pid).start;
    assert.equal(killShellProcessScope({ kind: "session", id: leader.pid, leader: { pid: leader.pid, start: start - 1 } }), false);
    assert.equal(running(leader.pid), true, "the new leader lives");
    assert.equal(killShellProcessScope({ kind: "session", id: leader.pid, leader: { pid: leader.pid, start } }), true,
        "the leader as recorded is killed");
});

test("cancelling a session's shells also stops the daemons they started", { skip: linuxOnly }, async (t) => {
    const { shellPid, sid, daemon, startedAt } = await startShellLayout(t);
    const calls = [];
    const fake = {
        copilotSession: {
            rpc: {
                tasks: {
                    // The CLI lists a detached shell while its pid lives, and its cancel ends only that pid.
                    list: async () => {
                        calls.push("list");
                        return { tasks: [{ type: "shell", id: "0", status: "running", pid: shellPid, startedAt }] };
                    },
                    cancel: async ({ id }) => {
                        calls.push(`cancel:${id}`);
                        process.kill(shellPid, "SIGKILL");
                        return { cancelled: true };
                    },
                },
            },
        },
    };
    assert.equal(await cancelTasks(fake, { pauseMs: 100 }), 1);
    assert.equal(calls.filter((call) => call === "cancel:0").length, 1);
    await until(() => !running(daemon) && sessionMembers(sid).length === 0, "the daemon and the rest of the shell's session are gone");
});
