import { test } from "node:test";
import assert from "node:assert/strict";
import { dag, generatedCase, reference, seeds } from "./generated.mjs";
import { eligible, prerequisites, selectNodes, topological, validateGraph, nodePosition,
  withGraphQuerySnapshot, footer } from "../lib/graph.mjs";

function compare(graph, facts, queries = { prerequisites, eligible, selectNodes, topological }) {
  validateGraph(graph);
  const expected = reference(graph);
  assert.deepEqual(queries.topological(graph).map((n) => n.id), expected.order);
  for (const node of graph.nodes) {
    assert.deepEqual(queries.prerequisites(graph, node.id).map((n) => n.id), expected.closure(node.id));
    assert.equal(queries.eligible(graph, node), Boolean(expected.eligible(node.id)));
  }
  for (const selector of ["eligible", "unpublished",
    ...graph.nodes.flatMap((n) => [`node:${n.id}`, `dependents:${n.id}`])]) {
    assert.deepEqual(queries.selectNodes(graph, selector, facts), expected.select(selector, facts));
  }
  withGraphQuerySnapshot(graph, (snapshot) => {
    assert.deepEqual(snapshot.topological().map((n) => n.id), expected.order);
    const active = expected.order.filter((id) => !snapshot.node(id).retired);
    for (const node of graph.nodes) {
      assert.equal(snapshot.node(node.id), node);
      assert.deepEqual(snapshot.prerequisites(node.id).map((n) => n.id), expected.closure(node.id));
      assert.equal(snapshot.eligible(node), Boolean(expected.eligible(node.id)));
      assert.deepEqual(snapshot.nodePosition(node), {
        node, index: active.indexOf(node.id) + 1, total: active.length,
      });
      assert.equal(snapshot.footer(node), footer(graph, node));
    }
  });
}

test("seeded DAG queries match an independent model through graph edits and landings", () => {
  for (const seed of seeds(64)) {
    const graph = dag(seed);
    const facts = { prs: { n01: { id: 99 } }, remote: { "nodes/n02": "tip" } };
    generatedCase(seed, { graph, facts }, () => {
      compare(graph, facts);
      graph.repository = { provider: { kind: "local" } };
      compare(graph, facts);
      graph.nodes.reverse();
      for (const node of graph.nodes) node.dependencies.reverse();
      compare(graph, facts);
      for (const node of topological(graph)) {
        if (node.retired) continue;
        node.landing = { commit: "receipt" };
        compare(graph, facts);
      }
      // Re-query the same object after dependency/identity edits (cache invalidation).
      graph.nodes = graph.nodes.filter((n) => n.id !== "n03");
      for (const node of graph.nodes) {
        node.dependencies = node.dependencies.filter((id) => id !== "n03");
        delete node.landing;
      }
      compare(graph, facts);
      const renamed = graph.nodes.find((n) => n.id === "n00");
      renamed.id = "renamed";
      for (const node of graph.nodes) {
        node.dependencies = node.dependencies.map((id) => id === "n00" ? renamed.id : id);
      }
      compare(graph, facts);
    });
  }
});

test("seeded selection set expressions match independent reachability and set models", () => {
  for (const seed of seeds(32)) {
    const graph = dag(seed);
    const facts = { prs: { n01: { id: 99 } }, remote: { "nodes/n02": "tip" } };
    generatedCase(seed, { graph, facts }, () => {
      for (const provider of ["github", "local"]) {
        graph.repository = { provider: { kind: provider } };
        const model = reference(graph);
        const active = (id) => {
          const node = graph.nodes.find((n) => n.id === id);
          return !node.retired && !node.landing;
        };
        const unpublished = new Set(model.select("unpublished", facts).nodes);
        const eligible = new Set(model.select("eligible").nodes);
        for (const root of model.order) {
          const deps = new Set(model.closure(root));
          const descendants = new Set(model.order.filter((id) => id === root || model.closure(id).includes(root)));
          for (const [selector, matches] of [
            [`prerequisites:${root}`, (id) => deps.has(id)],
            [`dependents:${root} & unpublished`, (id) => descendants.has(id) && unpublished.has(id)],
            [`(prerequisites:${root} | node:${root}) ~ eligible`, (id) =>
              (deps.has(id) || id === root) && !eligible.has(id)],
            [`prerequisites:${root} | eligible & unpublished`, (id) =>
              deps.has(id) || (eligible.has(id) && unpublished.has(id))],
            [`(dependents:${root} ~ node:${root}) & prerequisites:${model.order.at(-1)}`, (id) =>
              descendants.has(id) && id !== root && model.closure(model.order.at(-1)).includes(id)],
          ]) {
            const nodes = model.order.filter((id) => active(id) && matches(id));
            const excluded = model.order.filter((id) => !nodes.includes(id)).map((id) => {
              const node = graph.nodes.find((n) => n.id === id);
              return { id, reason: node.retired ? "retired" : node.landing ? "landed" : "outside selection" };
            });
            assert.deepEqual(selectNodes(graph, selector, facts), { selector, nodes, excluded });
            graph.nodes.reverse();
            for (const node of graph.nodes) node.dependencies.reverse();
            assert.deepEqual(selectNodes(graph, selector, facts), { selector, nodes, excluded });
          }
        }
      }
    });
  }
});

test("the differential oracle detects a deliberately shallow-closure regression with a replayable case", () => {
  const seed = 7;
  const graph = dag(seed, 4);
  assert.throws(() => generatedCase(seed, graph, () => compare(graph, {}, {
    prerequisites: (g, id) => g.nodes.filter((n) => g.nodes.find((n) => n.id === id).dependencies.includes(n.id)),
    eligible, selectNodes, topological,
  })), (error) => {
    assert.match(error.message, /PR_GRAPH_TEST_SEED=7/);
    const reproducer = JSON.parse(error.message.split("Reproducer: ")[1]);
    assert.deepEqual(reproducer, graph);
    assert.ok(reference(reproducer).closure("n03").includes("n00"));
    return true;
  });
});

test("cached graph queries cannot be changed through returned arrays or stale node identities", () => {
  const graph = dag(7);
  const checkPositions = () => {
    const active = topological(graph).filter((node) => !node.retired);
    for (const node of graph.nodes) assert.deepEqual(nodePosition(graph, node), {
      node, index: active.findIndex((n) => n.id === node.id) + 1, total: active.length,
    });
  };
  compare(graph, {});
  checkPositions();
  topological(graph).reverse();
  prerequisites(graph, "n03").splice(0);
  compare(graph, {});
  const root = graph.nodes.findIndex((node) => node.id === "n00");
  graph.nodes[root] = { ...graph.nodes[root], title: "Replacement node object" };
  assert.equal(prerequisites(graph, "n03").find((node) => node.id === "n00"), graph.nodes[root]);
  graph.nodes[root].retired = !graph.nodes[root].retired;
  checkPositions();
  graph.nodes[root].dependencies.push("n03");
  assert.throws(() => topological(graph), /Dependency cycle/);
  graph.nodes[root].dependencies.pop();
  compare(graph, {});
  assert.throws(() => prerequisites(graph, "unknown"), /Unknown node: unknown/);
});

test("query snapshots expire at read boundaries and recheck every structural input", () => {
  const graph = dag(7, 4);
  let expired;
  const read = () => {
    compare(graph, {});
    withGraphQuerySnapshot(graph, (queries) => {
      queries.topological().reverse();
      queries.prerequisites("n03").splice(0);
      expired = queries;
    });
    for (const query of Object.values(expired)) assert.throws(() => query(), /snapshot has expired/);
    compare(graph, {});
  };
  read();
  graph.nodes.reverse();
  read();
  const index = graph.nodes.findIndex((n) => n.id === "n00");
  graph.nodes[index] = { ...graph.nodes[index], title: "Replacement identity" };
  read();
  withGraphQuerySnapshot(graph, (queries) => {
    assert.equal(queries.prerequisites("n03").find((n) => n.id === "n00"), graph.nodes[index]);
  });
  graph.nodes[index].retired = !graph.nodes[index].retired;
  read();
  graph.nodes.find((n) => n.id === "n03").dependencies = ["n01"];
  read();
  graph.nodes[index].id = "renamed";
  for (const node of graph.nodes) node.dependencies = node.dependencies.map((id) => id === "n00" ? "renamed" : id);
  read();
  graph.nodes[index].dependencies = ["missing"];
  assert.throws(() => withGraphQuerySnapshot(graph, () => assert.fail("Invalid structure was accepted")), /Unknown node/);
  assert.throws(() => topological(graph), /Unknown node/);
  graph.nodes[index].dependencies = ["n03"];
  assert.throws(() => withGraphQuerySnapshot(graph, () => assert.fail("Cycle was accepted")), /Dependency cycle/);
  assert.throws(() => topological(graph), /Dependency cycle/);
  graph.nodes[index].dependencies = [];
  read();
  assert.throws(() => withGraphQuerySnapshot(graph, (queries) => {
    expired = queries;
    throw new Error("interrupted read");
  }), /interrupted read/);
  assert.throws(() => expired.topological(), /snapshot has expired/);
});

test("a structural snapshot reads current landing state and rejects unknown query IDs", () => {
  const graph = dag(7, 4);
  for (const node of graph.nodes) {
    delete node.landing;
    delete node.retired;
  }
  withGraphQuerySnapshot(graph, (queries) => {
    const node = queries.node("n03");
    assert.equal(queries.eligible(node), false);
    assert.match(queries.footer(node), /BLOCKED/);
    for (const dependency of queries.prerequisites(node.id)) dependency.landing = { commit: "receipt" };
    assert.equal(queries.eligible(node), true);
    assert.match(queries.footer(node), /eligible; readiness is explicit/);
    delete queries.node("n00").landing;
    assert.equal(queries.eligible(node), false);
    for (const query of [queries.node, queries.prerequisites]) {
      assert.throws(() => query("missing"), /Unknown node: missing/);
    }
  });
});
