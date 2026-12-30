// The logical identity requirements, checked from outside on a made-up deployment with three identities: House (default)
// and Robot use the deployment's own credentials, Amber the visitor's. The number is the requirement a test judges.
// Run after a build: ACCEPTANCE_DATABASE_URL=postgresql://... npm run test:acceptance:identities
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { call, callPrompt, create, mark, modelTurns, offered, ok, refused, send, session, setUp, sleep, start, startFaultyWorker, tearDown, until, use, wireCalls } from "./harness.mjs";

before(async () => { await setUp(); await start("full"); });
after(tearDown);
const choices = async (user) => (await ok(user, "GET", "/identities/bindable")).identities.map((i) => i.id);
const NOT_AVAILABLE = /does not exist|not available|cannot call|denied/i;

test("1, 2: a deployment sets its own logical identities", async () => {
    const { identities } = await ok("alice", "GET", "/identities/bindable");
    assert.deepEqual(identities.map((i) => [i.id, i.label, i.default]), [["house", "House", true], ["amber", "Amber", false], ["robot", "Robot", false]]);
});

test("4: an identity that is not registered is refused, and nothing is created", async () => {
    const had = (await ok("alice", "GET", "/sessions")).length;
    for (const identity of ["default", "visitor", "ROBOT", ""]) await refused("alice", "POST", "/sessions/with-identity", { identity });
    assert.equal((await ok("alice", "GET", "/sessions")).length, had);
});

test("6: the deployment decides who may choose which identity; no choice is the default", async () => {
    assert.deepEqual(await choices("bob"), ["house", "amber"]);
    await refused("bob", "POST", "/sessions/with-identity", { identity: "robot" });
    assert.equal((await session(await create("bob"), "bob")).identityId, "house");
    assert.equal((await session(await create("alice", "robot"))).identityId, "robot");
});

test("7, 8: a tree keeps the identity it was created with", async () => {
    const root = await create("alice", "robot"), answer = await use("alice", root, "spawn_agent", { title: "child", task: "Say hello." });
    const child = /session-([0-9a-f-]{36})/.exec(answer)?.[1];
    assert.ok(child, answer);
    assert.doesNotMatch(await use("alice", root, "spawn_agent", { title: "child", task: "x", identity: "house" }), /spawned successfully/);
    for (const id of [root, child]) {
        for (const [method, route] of [["PATCH", ""], ["PUT", "/identity"], ["POST", "/identity"]]) await call("alice", method, `/sessions/${id}${route}`, { identity: "house", identityId: "house" });
        const now = await session(id); assert.deepEqual([now.identityId, now.identityImmutable], ["robot", true]);
    }
});

test("9: each identity has its own sharing setting and its own words", async () => {
    for (const identity of ["house", "robot"]) {
        const id = await create("alice", identity);
        await ok("alice", "PUT", `/sessions/${id}/visibility`, { visibility: "shared_read" });
        await ok("bob", "GET", `/sessions/${id}`);
    }
    const id = await create("alice", "amber");
    assert.match((await refused("alice", "PUT", `/sessions/${id}/visibility`, { visibility: "shared_read" })).text, /Amber stays private\./);
    assert.equal((await session(id)).sharing.reason, "Amber stays private.");
    await refused("bob", "GET", `/sessions/${id}`);
});

test("10: the deployment decides which identities write to each other across trees", async () => {
    const ids = {}; for (const [name, identity] of [["house", "house"], ["robot", "robot"], ["amber", "amber"]]) { ids[name] = await create("alice", identity); await offered("alice", ids[name]); }
    for (const [from, to, arrives] of [["house", "robot", true], ["robot", "house", true], ["house", "amber", false], ["amber", "house", false]]) {
        const nonce = mark(); await use("alice", ids[from], "send_session_message", { session_id: ids[to], subject: "note", body: `NONCE:${nonce}` });
        if (arrives) await until(`${from} to ${to}`, () => modelTurns(nonce).length); else { await sleep(3000); assert.equal(modelTurns(nonce).length, 0, `${from} to ${to}`); }
    }
});

test("11a, 11b: every call knows its caller; runAs is the caller's identity or an exact one", async () => {
    for (const identity of ["house", "robot", "amber"]) assert.match(await use("alice", await create("alice", identity), "as_caller"), new RegExp(`caller=${identity} runAs=${identity}`));
    assert.match(await use("alice", await create("alice", "robot"), "as_house"), /caller=robot runAs=house/);
});

test("11e: an agent that depends on a tool which does not work with an identity cannot be used by it", async () => {
    const start = { agentName: "butler" };
    for (const identity of ["amber", "robot"]) await ok("alice", "POST", "/sessions/for-agent/with-identity", { ...start, identity });
    for (const [route, body] of [["/sessions/for-agent/with-identity", { ...start, identity: "house" }], ["/sessions/for-agent", start]]) {
        assert.match((await refused("alice", "POST", route, body)).text, /not available for butler.*as_house/);
    }
    const child = async (identity) => use("alice", await create("alice", identity), "spawn_agent", { agent_name: "butler", task: "Say hello." });
    assert.match(await child("house"), /not available for butler.*as_house/);
    assert.match(await child("robot"), /session-[0-9a-f-]{36}/);
});

test("11b: visibleTo hides a tool and refuses a direct call; omitted is everyone, [] is nobody", async () => {
    const seen = {}; for (const identity of ["house", "robot", "amber"]) seen[identity] = [await create("alice", identity)];
    for (const [identity, row] of Object.entries(seen)) row.push(await offered("alice", row[0]));
    const who = (tool) => Object.entries(seen).filter(([, [, tools]]) => tools.includes(tool)).map(([identity]) => identity);
    assert.deepEqual(who("as_caller"), ["house", "robot", "amber"]);
    assert.deepEqual(who("as_house"), ["robot", "amber"]);
    assert.deepEqual(who("switched_off"), []);
    assert.match(await use("alice", seen.house[0], "as_house"), NOT_AVAILABLE);
    for (const [id] of Object.values(seen)) assert.match(await use("alice", id, "switched_off"), NOT_AVAILABLE);
});

test("11c: PilotSwarm's tools are for every identity until the deployment replaces the whole list", async () => {
    const [house, robot] = [await offered("alice", await create("alice", "house")), await offered("alice", await create("alice", "robot"))];
    for (const tool of ["wait", "spawn_agent", "write_artifact", "read_facts"]) assert.ok(house.includes(tool) && robot.includes(tool), tool);
    assert.deepEqual([house.includes("store_fact"), robot.includes("store_fact")], [false, true], "store_fact is given to Robot only, the default identity is not added");
    assert.ok(!house.includes("web_fetch") && !robot.includes("web_fetch"));
    const amber = await offered("alice", await create("alice", "amber"));
    for (const tool of ["wait", "write_artifact", "list_sessions", "send_session_message"]) assert.ok(amber.includes(tool), `${tool} for an identity of the visitor`);
    assert.ok(!amber.includes("web_fetch") && !amber.includes("store_fact"));
});

test("11: a declaration that names an unregistered identity stops the worker", async () => {
    const { exit, log } = await startFaultyWorker("unknown-identity");
    assert.notEqual(exit, 0); assert.match(log, /IDENTITY_REGISTRY_INVALID/); assert.doesNotMatch(log, /WORKER READY/);
});

test("11e: the shell and file tools are unchanged for every identity", async () => {
    for (const identity of ["house", "robot", "amber"]) { const tools = await offered("alice", await create("alice", identity)); for (const tool of ["bash", "view", "edit", "grep"]) assert.ok(tools.includes(tool), `${tool} for ${identity}`); }
});

test("14: a second identity keeps facts, artifacts and canvases, in the shared store", async () => {
    const robot = await create("alice", "robot"), house = await create("alice", "house"), key = `acceptance/${mark()}`;
    await use("alice", robot, "store_fact", { key, value: "from-robot", shared: true });
    assert.match(await use("alice", house, "read_facts", { key_pattern: key }), /from-robot/);
    await use("alice", robot, "write_artifact", { filename: "a.txt", content: "robot-file", contentType: "text/plain" });
    assert.match(await use("alice", house, "read_artifact", { sessionId: robot, filename: "a.txt" }), /robot-file/);
    await use("alice", robot, "draw_canvas", { html: "<!doctype html><p>robot-canvas</p>", name: "R" });
    assert.match(await use("alice", robot, "read_canvas"), /robot-canvas/);
});

test("15a, 15b: each method of an HTTP MCP server has its own visibleTo", async () => {
    const wire = (tools) => tools.filter((t) => t.startsWith("wire")).map((t) => t.replace(/^wire[-_]/, "")).sort(), house = await create("alice", "house"), robot = await create("alice", "robot"), amber = await create("alice", "amber");
    assert.deepEqual([wire(await offered("alice", house)), wire(await offered("alice", robot)), wire(await offered("alice", amber))], [["lookup", "publish"], ["lookup"], []]);
    assert.match(await use("alice", house, "wire-publish"), /WIRE publish/);
    assert.match(await use("alice", robot, "wire-lookup"), /WIRE lookup/);
    const before = wireCalls.length;
    await use("alice", robot, "wire-publish"); await use("alice", amber, "wire-lookup");
    assert.equal(wireCalls.length, before, "a hidden method reached the server");
    assert.ok(wireCalls.every((c) => c.key === "house"));
});

test("15c: a STDIO MCP server has one process per session, no unrelated secrets, and a filtered listing", async () => {
    const pids = [];
    for (const [identity, methods] of [["house", ["read_note", "write_note"]], ["house", ["read_note", "write_note"]], ["amber", ["read_note"]]]) {
        const id = await create("alice", identity), desk = (await offered("alice", id)).filter((t) => t.startsWith("desk")).map((t) => t.replace(/^desk[-_]/, "")).sort();
        assert.deepEqual(desk, methods, identity);
        const [first, second] = [await use("alice", id, "desk-read_note"), await use("alice", id, "desk-read_note")];
        assert.match(first, /DESK read_note pid=\d+ secret=absent database=absent/);
        assert.equal(first, second, `two calls of one ${identity} session used different processes`);
        pids.push(/pid=(\d+)/.exec(first)[1]);
        if (identity === "amber") assert.doesNotMatch(await use("alice", id, "desk-write_note"), /DESK/);
    }
    assert.equal(new Set(pids).size, 3, "sessions shared a process");
});

test("15c: a STDIO server whose methods run as different identities stops the worker", async () => {
    const { exit, log } = await startFaultyWorker("stdio-conflict");
    assert.notEqual(exit, 0); assert.match(log, /MCP_STDIO_RUN_AS_CONFLICT/); assert.doesNotMatch(log, /WORKER READY/);
});

test("16: the catalog tool follows the owner's access and marks the current identity", async () => {
    const list = async (user, identity) => JSON.parse(await use(user, await create(user, identity), "list_logical_identities"));
    const alice = await list("alice", "robot"), bob = await list("bob", "amber");
    assert.deepEqual(alice.selectable, [["house", "The building's own key."], ["amber", "The visitor's own key."], ["robot", "The night shift's key."]]);
    assert.equal(alice.current[0], "robot");
    assert.deepEqual(bob.selectable.map((row) => row[0]), ["house", "amber"]);
    assert.equal(bob.current[0], "amber");
});

test("17: every identity may use the same models", async () => {
    const lists = []; for (const identity of ["house", "robot", "amber"]) lists.push(await use("alice", await create("alice", identity), "list_available_models"));
    assert.match(lists[0], /scripted:other/);
    assert.deepEqual(lists, [lists[0], lists[0], lists[0]]);
});

test("9: the deployment sets how far sessions that use their owner's sign-in are shared", async () => {
    const share = (id, access) => call("alice", "POST", `/sessions/${id}/shares`, { user: { provider: "dev", subject: "bob" }, access });
    const listed = async (user) => (await ok(user, "GET", "/management/sessions?limit=200")).sessions.map((row) => row.sessionId);
    await start("amber-allowed");
    const id = await create("alice", "amber"); await offered("alice", id);
    for (const user of ["bob", "ada"]) { await refused(user, "GET", `/sessions/${id}`); assert.ok(!(await listed(user)).includes(id)); }
    assert.ok((await share(id, "write")).status < 300);
    await ok("bob", "GET", `/sessions/${id}`); assert.ok((await listed("bob")).includes(id));
    await offered("bob", id);
    // The rest stays Alice's, and an administrator without a share still sees nothing.
    for (const [method, route, body] of [["DELETE", ""], ["PUT", "/visibility", { visibility: "shared_read" }], ["POST", "/identity-token/revoke", {}]]) await refused("bob", method, `/sessions/${id}${route}`, body);
    await refused("ada", "GET", `/sessions/${id}`); assert.ok(!(await listed("ada")).includes(id));
    await refused("alice", "POST", `/management/sessions/${id}/canvas-share-link/reset`, { slot: 1 });

    await start("amber-read");
    await ok("bob", "GET", `/sessions/${id}`);
    await refused("bob", "POST", `/sessions/${id}/messages`, { prompt: "Hello." });
    const answer = await share(id, "write"); assert.equal(answer.status, 403); assert.match(answer.text, /Amber is for reading\./);
    assert.ok((await share(id, "read")).status < 300);

    await start("full");
    await refused("bob", "GET", `/sessions/${id}`); assert.ok(!(await listed("bob")).includes(id));
});

test("4: when the deployment stops offering an identity, its sessions stop and do not become the default", async () => {
    const robot = await create("alice", "robot"), house = await create("alice", "house"); await offered("alice", robot); await offered("alice", house);
    await start("without-robot");
    const nonce = mark(), answer = await call("alice", "POST", `/sessions/${robot}/messages`, { prompt: `Hello. NONCE:${nonce}` });
    await offered("alice", house); await sleep(3000);
    assert.equal(modelTurns(nonce).length, 0, `the session ran (${answer.status})`);
    await refused("alice", "POST", "/sessions/with-identity", { identity: "robot" });
});
