# Ecosystem Graph

> **SuperInstance crate dependency analyzer.** Maps the ecosystem's interconnections, finds orphans, identifies foundational libraries, and powers visualization.

---

## Why It Matters

A crate ecosystem with 1,100+ crates needs map. Without dependency analysis, you can't answer:
- Which crates are **foundational** (many dependents, few dependencies)?
- Which crates are **orphaned** (nobody depends on them)?
- Where are the **clusters** — tightly coupled subgraphs?
- What's the **dependency path** from crate A to crate B?

Ecosystem Graph answers these with D1-backed graph queries. Every edge in the graph is a coupling decision — a γ cost that enables η value. The conservation law γ + η = C applies at graph scale: high fan-out = high coupling cost; high fan-in = high ecosystem value.

---

## How It Works

### Graph Model

```
   ┌──────────────┐         ┌──────────────┐
   │  Crate A     │────────▶│  Crate B     │
   │  fan_in: 3   │         │  fan_in: 1   │
   │  fan_out: 2  │         │  fan_out: 0  │
   └──────┬───────┘         └──────────────┘
          │
          ▼
   ┌──────────────┐
   │  Crate C     │
   │  fan_in: 1   │
   │  fan_out: 1  │
   └──────────────┘
```

| Metric | Definition | Conservation Role |
|--------|-----------|-------------------|
| **Fan-in** | Number of crates depending on this | η (value provided) |
| **Fan-out** | Number of dependencies this crate has | γ (coupling cost) |
| **η/γ ratio** | Foundation score | High = foundational library |
| **Orphan** | Zero fan-in | Candidate for pruning or promotion |

### Big-O Complexity

| Operation | Complexity | Notes |
|-----------|-----------|-------|
| Lookup crate | O(1) | D1 indexed by name |
| Fan-in/out | O(log n) | D1 index scan |
| Top-N by fan-in | O(n log n) | Sorted aggregate |
| BFS path | O(V + E) | Standard breadth-first |
| Cluster analysis | O(n) | GROUP BY prefix |
| Graph export | O(V + E) | Nodes + edges |

---

## Quick Start

```bash
# Initialize schema
curl -X POST https://ecosystem-graph.casey-digennaro.workers.dev/init

# Ingest crates with dependencies
curl -X POST https://ecosystem-graph.casey-digennaro.workers.dev/ingest \
  -H "Content-Type: application/json" \
  -d '{
    "crates": [
      {"name": "ternary-core", "description": "Core ternary types", "loc": 2500, "deps": []},
      {"name": "ternary-arithmetic", "description": "Ternary math", "loc": 1800, "deps": ["ternary-core"]},
      {"name": "ternary-alu", "description": "Ternary ALU", "loc": 3200, "deps": ["ternary-core", "ternary-arithmetic"]}
    ]
  }'

# Find the most foundational crates
curl https://ecosystem-graph.casey-digennaro.workers.dev/top?limit=10

# Find dependency path
curl "https://ecosystem-graph.casey-digennaro.workers.dev/path?from=ternary-alu&to=ternary-core"

# Get graph data for D3.js visualization
curl https://ecosystem-graph.casey-digennaro.workers.dev/graph?limit=100
```

---

## API

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/init` | POST | Initialize D1 schema |
| `/ingest` | POST | Batch upsert crates + edges |
| `/crate/:name` | GET | Get crate with deps + dependents |
| `/top?limit=N` | GET | Most depended-upon crates |
| `/orphans` | GET | Crates with zero dependents |
| `/stats` | GET | Graph statistics summary |
| `/clusters` | GET | Cluster analysis by prefix |
| `/path?from=X&to=Y` | GET | BFS shortest dependency path |
| `/graph?limit=N` | GET | D3.js visualization data |
| `/health` | GET | Health check |

---

## Architecture Notes

The ecosystem graph implements γ + η = C at the dependency level:

- **Foundational crates** (high fan-in, low fan-out) maximize η/γ — they provide value to many while depending on few. These are the ecosystem's load-bearing walls.
- **Leaf crates** (high fan-out, low fan-in) consume ecosystem value but don't feed back. They're applications, not libraries.
- **Orphans** (zero fan-in) are either new (not yet discovered) or dead weight. The harness should investigate before pruning.

The `/graph` endpoint returns D3.js-compatible `{nodes, links}` JSON for force-directed visualization. Each node's radius encodes fan-in; each link represents a dependency edge.

---

## References

- D1 (Cloudflare SQLite at the edge): [developers.cloudflare.com/d1](https://developers.cloudflare.com/d1)
- Force-directed graph layout: Fruchterman & Reingold (1991), "Graph Drawing by Force-directed Placement"
- Coupling metrics: Yourdon & Constantine (1979), "Structured Design"
- Afferent/efferent coupling: Martin (2002), "Agile Software Development"

## License: MIT
