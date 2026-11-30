/**
 * Pure workflow graph ID, label, body, lane, and edge-key helpers.
 * Kept separate from workflow-graph-layout.js so callers (such as
 * workflow-transitions.js and ui-core) do not pull @dagrejs/dagre eagerly.
 */

export const WORKFLOW_GRAPH_NODE_WIDTH = 202;
export const WORKFLOW_GRAPH_NODE_HEIGHT = 66;

/** Labels reserve two lines, row gaps and font-load slack without moving the graph after rendering. */
export function workflowGraphNodeHeight(node) {
    const labeled = typeof node?.about?.description === "string" && node.about.description.trim().length > 0;
    return labeled ? node.type === "terminal" ? 120 : 100 : WORKFLOW_GRAPH_NODE_HEIGHT;
}

/** The height of an edge's label box; its width follows the text drawn. */
export const WORKFLOW_GRAPH_LABEL_HEIGHT = 20;

/** A parallel step's join bar (H2): the bar and, under it, its rule and state, and a line for its own time limit when it has one. */
export const WORKFLOW_GRAPH_JOIN_WIDTH = 280;
export const WORKFLOW_GRAPH_JOIN_HEIGHT = 26;
export const WORKFLOW_GRAPH_JOIN_LIMIT_HEIGHT = 40;

/** A branch box (H2): the room at its sides and bottom, the room for its label above its steps, and the stack drawn behind it. */
export const WORKFLOW_GRAPH_GROUP_PADDING = 20;
export const WORKFLOW_GRAPH_GROUP_HEADER = 44;
export const WORKFLOW_GRAPH_GROUP_STACK = 8;

const LABEL_LIMIT = 20;

/** The id of a parallel step's branch box on the graph (H2). Step ids never hold ':' (the compiler's id pattern). */
export function workflowGroupId(parallelId) {
    return `group:${parallelId}`;
}

/** The id of a parallel step's join bar on the graph (H2). */
export function workflowJoinId(parallelId) {
    return `join:${parallelId}`;
}

/** An edge's label as drawn: at most 20 characters, the rest behind an ellipsis (the whole label is its title). */
export function workflowEdgeLabelText(outcome) {
    const text = String(outcome ?? "");
    return text.length > LABEL_LIMIT ? `${text.slice(0, LABEL_LIMIT - 1)}…` : text;
}

/** OF-S2-2: the label of a graph's runtime-error routes, whatever outcomes they take. */
export const WORKFLOW_ERROR_EDGE_LABEL = "✕ error";

/**
 * Each parallel step's body (H2): `bodies`, parallel id -> its body's steps that are steps of the graph, in body order;
 * `memberOf`, each such step -> its parallel id. A step two bodies list belongs to the first; a parallel step is never a
 * body step (the compiler allows no nesting). A parallel step with no such step has no branch box. Pure.
 */
export function workflowGraphBodies(states) {
    const list = Array.isArray(states) ? states.filter(node => node && typeof node.id === "string") : [];
    const byId = new Map(list.map(node => [node.id, node]));
    const bodies = new Map();
    const memberOf = new Map();
    for (const node of list) {
        if (node.type !== "parallel" || !Array.isArray(node.body?.states)) continue;
        const members = [...new Set(node.body.states)].filter(id => typeof id === "string" && byId.has(id) && byId.get(id).type !== "parallel" && !memberOf.has(id));
        if (!members.length) continue;
        for (const id of members) memberOf.set(id, node.id);
        bodies.set(node.id, members);
    }
    return { bodies, memberOf };
}

/**
 * A parallel step's named branches that are lanes of its branch box (`members`, its box's steps): each with its
 * name and its first step, in declared order. Empty for a For each, or when a branch's first step is not in the box. Pure.
 */
export function workflowGraphLanes(node, members) {
    if (!Array.isArray(node?.namedBranches) || !Array.isArray(members)) return [];
    const lanes = node.namedBranches.filter(item => typeof item?.name === "string" && item.name && members.includes(item.initial))
        .map(item => ({ name: item.name, initial: item.initial }));
    return lanes.length === node.namedBranches.length ? lanes : [];
}

/**
 * The graph's edges in definition order: one per pair of steps with its outcomes, and a parallel state's edge to the first
 * state of its body ("each branch"). Targets that are not steps of the graph are left out. A parallel step with a branch
 * box (H2) leads into the box by one edge without a label (`branch`, `start` its first step), and its own routes leave
 * from its join bar (`owner` the parallel step); a route into or out of a branch box is not drawn (the compiler allows
 * none). A box of named branches is entered by one edge to each lane's first step instead (`branch`, `lane` its
 * name, labelled with it).
 */
export function workflowGraphEdges(states, { bodies, memberOf }) {
    const byId = new Map(states.map(node => [node.id, node]));
    const edges = [];
    const pairs = new Map();
    for (const node of states) {
        const boxed = bodies.has(node.id);
        const from = boxed ? workflowJoinId(node.id) : node.id;
        const scope = memberOf.get(node.id) ?? null;
        for (const [outcome, target] of Object.entries(node.next || {})) {
            if (!byId.has(target) || (memberOf.get(target) ?? null) !== scope) continue;
            const pair = JSON.stringify([from, target]);
            if (pairs.has(pair)) {
                const edge = pairs.get(pair);
                edge.outcomes.push(outcome);
                edge.outcome = edge.outcomes.join(" / ");
                continue;
            }
            const edge = { from, to: target, outcome, outcomes: [outcome], ...(boxed ? { owner: node.id } : {}) };
            pairs.set(pair, edge);
            edges.push(edge);
        }
        if (node.type !== "parallel") continue;
        const lanes = boxed ? workflowGraphLanes(node, bodies.get(node.id)) : [];
        if (lanes.length) {
            for (const lane of lanes) {
                edges.push({ from: node.id, to: lane.initial, outcome: lane.name, outcomes: [], branch: true, lane: lane.name, start: lane.initial,
                    labelText: workflowEdgeLabelText(lane.name) });
            }
            continue;
        }
        if (boxed) {
            edges.push({ from: node.id, to: workflowGroupId(node.id), outcome: "each branch", outcomes: [], branch: true,
                start: typeof node.body?.initial === "string" ? node.body.initial : null, labelText: "" });
            continue;
        }
        const start = typeof node.body?.initial === "string" && byId.has(node.body.initial) ? node.body.initial : null;
        if (start && !pairs.has(JSON.stringify([node.id, start]))) {
            const edge = { from: node.id, to: start, outcome: "each branch", outcomes: [], branch: true };
            pairs.set(JSON.stringify([node.id, start]), edge);
            edges.push(edge);
        }
    }
    return edges;
}

/**
 * Owner 2026-11-09 (the timeline's lit transitions): an edge's key, as both renderers key the edge from `from` to `to`
 * (a step, a branch box "group:<id>" or a join bar "join:<id>"). Pure.
 */
export function workflowGraphEdgeKey(from, to) {
    return JSON.stringify([from, to]);
}

/** The keys of every edge the graph draws (workflowGraphEdgeKey), the lines into join bars excepted (no visit takes one). Pure. */
export function workflowGraphEdgeKeys(definition) {
    const states = Array.isArray(definition?.states) ? definition.states.filter(node => node && typeof node.id === "string") : [];
    return new Set(workflowGraphEdges(states, workflowGraphBodies(states)).map(edge => workflowGraphEdgeKey(edge.from, edge.to)));
}
