/**
 * Ecosystem Graph — SuperInstance Crate Dependency & Concept Analyzer
 *
 * Maps the dependency graph AND concept relationships across all SuperInstance crates.
 * Answers: What depends on X? What's orphaned? What concepts connect?
 *           What are the cross-pollination pairs? Where is the negative space?
 *
 * Conservation law: every edge in the graph = a coupling decision (γ + η = C).
 * High fan-in = high η (many dependents). High fan-out = high γ (many dependencies).
 * Concept centroids computed from local GPU embeddings (BGE-small-en-v1.5).
 *
 * New endpoints (concept layer):
 *   GET /concepts              — all 12 concept clusters with member counts
 *   GET /concept/:name         — cluster details + sample members
 *   GET /cross-pollination     — top unexpected concept-crossing connections
 *   GET /frontier              — crates in negative space (frontier ideas)
 *   POST /concepts/ingest      — bulk upload concept assignments
 */

// ─── Types ────────────────────────────────────────────────────────────────

interface Env {
  DB: D1Database;
  VERSION: string;
}

interface CrateNode {
  name: string;
  version: string;
  description: string;
  loc: number;
  fan_in: number;   // number of crates that depend on this
  fan_out: number;  // number of dependencies this crate has
  cluster: string | null;
  health: 'healthy' | 'orphaned' | 'root';
}

interface Edge {
  from: string;  // dependent
  to: string;    // dependency
  kind: string;  // "dev", "build", "normal"
}

// ─── D1 Schema ────────────────────────────────────────────────────────────

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS crates (
  name TEXT PRIMARY KEY,
  version TEXT DEFAULT '0.1.0',
  description TEXT DEFAULT '',
  loc INTEGER DEFAULT 0,
  updated_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,        -- crate that has the dependency
  target TEXT NOT NULL,        -- crate being depended upon
  kind TEXT DEFAULT 'normal',  -- normal | dev | build
  FOREIGN KEY (source) REFERENCES crates(name),
  FOREIGN KEY (target) REFERENCES crates(name)
);

CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target);

CREATE TABLE IF NOT EXISTS clusters (
  id TEXT PRIMARY KEY,         -- cluster id (e.g., "ternary", "crypto", "fleet")
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  member_count INTEGER DEFAULT 0,
  avg_fan_in REAL DEFAULT 0,
  avg_fan_out REAL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS analysis_cache (
  query TEXT PRIMARY KEY,
  result_json TEXT NOT NULL,
  computed_at INTEGER DEFAULT (unixepoch()),
  ttl_seconds INTEGER DEFAULT 3600
);
`;

// ─── Router ───────────────────────────────────────────────────────────────

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    try {
      // Initialize schema
      if (path === '/init' && request.method === 'POST') {
        await env.DB.exec(SCHEMA_SQL);
        return json({ ok: true, message: 'Schema initialized' }, corsHeaders);
      }

      // Ingest crates + edges from a batch
      if (path === '/ingest' && request.method === 'POST') {
        return await handleIngest(request, env, corsHeaders);
      }

      // Get a crate's dependency info
      if (path.startsWith('/crate/') && request.method === 'GET') {
        const name = path.split('/crate/')[1];
        return await handleCrate(name, env, corsHeaders);
      }

      // Top depended-upon crates (highest fan-in)
      if (path === '/top' && request.method === 'GET') {
        const limit = parseInt(url.searchParams.get('limit') || '20');
        return await handleTop(limit, env, corsHeaders);
      }

      // Orphaned crates (zero dependents)
      if (path === '/orphans' && request.method === 'GET') {
        return await handleOrphans(env, corsHeaders);
      }

      // Graph stats
      if (path === '/stats' && request.method === 'GET') {
        return await handleStats(env, corsHeaders);
      }

      // Cluster analysis
      if (path === '/clusters' && request.method === 'GET') {
        return await handleClusters(env, corsHeaders);
      }

      // Dependency path between two crates (BFS)
      if (path === '/path' && request.method === 'GET') {
        const from = url.searchParams.get('from') || '';
        const to = url.searchParams.get('to') || '';
        return await handlePath(from, to, env, corsHeaders);
      }

      // Visualization data (for D3.js / graphviz)
      if (path === '/graph' && request.method === 'GET') {
        const limit = parseInt(url.searchParams.get('limit') || '100');
        return await handleGraph(limit, env, corsHeaders);
      }

      // Health check
      if (path === '/health') {
        return json({
          status: 'ok',
          version: env.VERSION,
          service: 'ecosystem-graph',
          endpoints: ['/init', '/ingest', '/crate/:name', '/top', '/orphans', '/stats', '/clusters', '/path', '/graph', '/concepts', '/concept/:name', '/cross-pollination', '/frontier', '/health'],
          timestamp: Date.now(),
        }, corsHeaders);
      }

      // Concept layer endpoints
      if (path === '/concepts' && request.method === 'GET') {
        return await handleConcepts(env, headers);
      }
      if (path.startsWith('/concept/') && request.method === 'GET') {
        const conceptName = decodeURIComponent(path.slice('/concept/'.length));
        return await handleConceptDetail(conceptName, env, headers);
      }
      if (path === '/cross-pollination' && request.method === 'GET') {
        return await handleCrossPollination(env, headers);
      }
      if (path === '/frontier' && request.method === 'GET') {
        return await handleFrontier(env, headers);
      }
      if (path === '/concepts/ingest' && request.method === 'POST') {
        return await handleConceptIngest(request, env, headers);
      }

      // API docs
      if (path === '/' || path === '/docs') {
        return handleDocs(corsHeaders);
      }

      return new Response('Not Found', { status: 404, headers: corsHeaders });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Internal Server Error';
      return json({ error: msg }, corsHeaders, 500);
    }
  },
};

// ─── Handlers ─────────────────────────────────────────────────────────────

async function handleIngest(request: Request, env: Env, headers: Record<string, string>): Promise<Response> {
  const body = await request.json() as {
    crates?: Array<{ name: string; version?: string; description?: string; loc?: number; deps?: string[] }>;
  };

  const crates = body.crates || [];
  let insertedCrates = 0;
  let insertedEdges = 0;

  for (const crate of crates) {
    // Upsert crate
    await env.DB.prepare(
      'INSERT INTO crates (name, version, description, loc, updated_at) VALUES (?, ?, ?, ?, unixepoch()) ON CONFLICT(name) DO UPDATE SET version=excluded.version, description=excluded.description, loc=excluded.loc, updated_at=unixepoch()'
    ).bind(crate.name, crate.version || '0.1.0', crate.description || '', crate.loc || 0).run();
    insertedCrates++;

    // Clear old edges for this crate
    await env.DB.prepare('DELETE FROM edges WHERE source = ?').bind(crate.name).run();

    // Insert new edges
    if (crate.deps) {
      for (const dep of crate.deps) {
        // Skip external crates (only track internal SuperInstance deps)
        if (!dep.startsWith('superinstance') && !dep.startsWith('si-') &&
            !dep.startsWith('ternary-') && !dep.startsWith('fleet-') &&
            !dep.startsWith('forgemaster') && !dep.startsWith('oracle') &&
            !dep.startsWith('construct-') && !dep.startsWith('cocapn')) {
          continue;
        }
        await env.DB.prepare(
          'INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)'
        ).bind(crate.name, dep, 'normal').run();
        insertedEdges++;
      }
    }
  }

  // Invalidate cache
  await env.DB.prepare('DELETE FROM analysis_cache').run();

  return json({
    ok: true,
    crates_processed: insertedCrates,
    edges_inserted: insertedEdges,
  }, headers);
}

async function handleCrate(name: string, env: Env, headers: Record<string, string>): Promise<Response> {
  const crate = await env.DB.prepare('SELECT * FROM crates WHERE name = ?').bind(name).first();
  if (!crate) {
    return json({ error: `Crate not found: ${name}` }, headers, 404);
  }

  // Get dependencies (fan-out)
  const deps = await env.DB.prepare(
    `SELECT e.target, e.kind, c.description FROM edges e
     LEFT JOIN crates c ON e.target = c.name
     WHERE e.source = ? ORDER BY e.target`
  ).bind(name).all();

  // Get dependents (fan-in)
  const dependents = await env.DB.prepare(
    `SELECT e.source FROM edges e WHERE e.target = ? ORDER BY e.source`
  ).bind(name).all();

  return json({
    crate,
    dependencies: deps.results || [],
    dependents: dependents.results?.map((r: any) => r.source) || [],
    fan_in: dependents.results?.length || 0,
    fan_out: deps.results?.length || 0,
  }, headers);
}

async function handleTop(limit: number, env: Env, headers: Record<string, string>): Promise<Response> {
  const result = await env.DB.prepare(
    `SELECT c.name, c.description, c.loc, COUNT(e.source) as fan_in
     FROM crates c
     LEFT JOIN edges e ON e.target = c.name
     GROUP BY c.name
     ORDER BY fan_in DESC, c.name ASC
     LIMIT ?`
  ).bind(limit).all();

  return json({ top_crates: result.results, count: result.results?.length || 0 }, headers);
}

async function handleOrphans(env: Env, headers: Record<string, string>): Promise<Response> {
  // Crates with zero dependents
  const result = await env.DB.prepare(
    `SELECT c.name, c.description, c.loc FROM crates c
     WHERE NOT EXISTS (SELECT 1 FROM edges e WHERE e.target = c.name)
     ORDER BY c.name`
  ).all();

  return json({ orphaned: result.results, count: result.results?.length || 0 }, headers);
}

async function handleStats(env: Env, headers: Record<string, string>): Promise<Response> {
  const [crates, edges, orphans, topDep] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) as count FROM crates').first(),
    env.DB.prepare('SELECT COUNT(*) as count FROM edges').first(),
    env.DB.prepare(`SELECT COUNT(*) as count FROM crates c
                     WHERE NOT EXISTS (SELECT 1 FROM edges e WHERE e.target = c.name)`).first(),
    env.DB.prepare(
      `SELECT c.name, COUNT(e.source) as fan_in FROM crates c
       LEFT JOIN edges e ON e.target = c.name
       GROUP BY c.name ORDER BY fan_in DESC LIMIT 1`
    ).first(),
  ]);

  return json({
    total_crates: (crates as any)?.count || 0,
    total_edges: (edges as any)?.count || 0,
    orphaned_crates: (orphans as any)?.count || 0,
    most_depended: topDep,
    service: 'ecosystem-graph',
    version: env.VERSION,
  }, headers);
}

async function handleClusters(env: Env, headers: Record<string, string>): Promise<Response> {
  // Group crates by prefix
  const result = await env.DB.prepare(
    `SELECT
       CASE
         WHEN name LIKE 'ternary-%' THEN 'ternary'
         WHEN name LIKE 'fleet-%' THEN 'fleet'
         WHEN name LIKE 'superinstance-%' THEN 'superinstance'
         WHEN name LIKE 'construct-%' THEN 'construct'
         WHEN name LIKE 'forgemaster%' THEN 'forgemaster'
         WHEN name LIKE 'oracle%' THEN 'oracle'
         WHEN name LIKE 'si-%' THEN 'si'
         ELSE 'other'
       END as cluster,
       COUNT(*) as member_count,
       AVG(loc) as avg_loc
     FROM crates
     GROUP BY cluster
     ORDER BY member_count DESC`
  ).all();

  return json({ clusters: result.results }, headers);
}

async function handlePath(from: string, to: string, env: Env, headers: Record<string, string>): Promise<Response> {
  if (!from || !to) {
    return json({ error: 'Both from and to parameters required' }, headers, 400);
  }

  // BFS through dependency graph
  const visited = new Set<string>([from]);
  const queue: Array<{ node: string; path: string[] }> = [{ node: from, path: [from] }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.node === to) {
      return json({ path: current.path, length: current.path.length - 1 }, headers);
    }

    const deps = await env.DB.prepare(
      'SELECT target FROM edges WHERE source = ?'
    ).bind(current.node).all();

    for (const edge of deps.results || []) {
      const target = (edge as any).target;
      if (!visited.has(target)) {
        visited.add(target);
        queue.push({ node: target, path: [...current.path, target] });
      }
    }
  }

  return json({ path: null, message: `No path from ${from} to ${to}` }, headers);
}

async function handleGraph(limit: number, env: Env, headers: Record<string, string>): Promise<Response> {
  // Return nodes + edges for visualization (D3.js force-directed graph)
  const crates = await env.DB.prepare(
    `SELECT c.name, c.description, c.loc,
       (SELECT COUNT(*) FROM edges e WHERE e.target = c.name) as fan_in,
       (SELECT COUNT(*) FROM edges e WHERE e.source = c.name) as fan_out
     FROM crates c
     ORDER BY fan_in DESC
     LIMIT ?`
  ).bind(limit).all();

  const edges = await env.DB.prepare(
    `SELECT e.source, e.target FROM edges e
     WHERE e.source IN (SELECT name FROM crates ORDER BY name LIMIT ?)
     AND e.target IN (SELECT name FROM crates ORDER BY name LIMIT ?)`
  ).bind(limit, limit).all();

  return json({
    nodes: crates.results?.map((c: any) => ({
      id: c.name,
      description: c.description,
      loc: c.loc,
      fanIn: c.fan_in,
      fanOut: c.fan_out,
    })) || [],
    links: edges.results?.map((e: any) => ({
      source: e.source,
      target: e.target,
    })) || [],
  }, headers);
}

// ─── Helpers ──────────────────────────────────────────────────────────────

function json(data: unknown, headers: Record<string, string>, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function handleDocs(headers: Record<string, string>): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Ecosystem Graph API — SuperInstance</title>
<style>
body { font-family: system-ui, sans-serif; max-width: 800px; margin: 2rem auto; padding: 0 1rem; background: #0d1117; color: #c9d1d9; }
h1 { color: #58a6ff; }
h2 { color: #8b949e; border-bottom: 1px solid #30363d; padding-bottom: 0.5rem; }
code { background: #161b22; padding: 2px 6px; border-radius: 3px; color: #f0883e; font-size: 0.9em; }
.method { color: #7ee787; font-weight: bold; }
a { color: #58a6ff; text-decoration: none; }
a:hover { text-decoration: underline; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 8px; border-bottom: 1px solid #30363d; }
th { color: #58a6ff; }
</style>
</head>
<body>
<h1>🔬 Ecosystem Graph API</h1>
<p>SuperInstance crate dependency analyzer. Maps the ecosystem's interconnections.</p>

<h2>Endpoints</h2>
<table>
<tr><th>Method</th><th>Path</th><th>Description</th></tr>
<tr><td class="method">POST</td><td><code>/init</code></td><td>Initialize D1 schema</td></tr>
<tr><td class="method">POST</td><td><code>/ingest</code></td><td>Batch upsert crates + edges</td></tr>
<tr><td class="method">GET</td><td><code>/crate/:name</code></td><td>Get crate dependency info</td></tr>
<tr><td class="method">GET</td><td><code>/top?limit=N</code></td><td>Most depended-upon crates</td></tr>
<tr><td class="method">GET</td><td><code>/orphans</code></td><td>Crates with zero dependents</td></tr>
<tr><td class="method">GET</td><td><code>/stats</code></td><td>Graph statistics</td></tr>
<tr><td class="method">GET</td><td><code>/clusters</code></td><td>Cluster analysis by prefix</td></tr>
<tr><td class="method">GET</td><td><code>/path?from=X&to=Y</code></td><td>BFS dependency path</td></tr>
<tr><td class="method">GET</td><td><code>/graph?limit=N</code></td><td>D3.js visualization data</td></tr>
<tr><td class="method">GET</td><td><code>/concepts</code></td><td>All 12 concept clusters</td></tr>
<tr><td class="method">GET</td><td><code>/concept/:name</code></td><td>Concept cluster detail + members</td></tr>
<tr><td class="method">GET</td><td><code>/cross-pollination</code></td><td>Unexpected cross-cluster connections</td></tr>
<tr><td class="method">GET</td><td><code>/frontier</code></td><td>Negative space — frontier ideas</td></tr>
<tr><td class="method">GET</td><td><code>/health</code></td><td>Health check</td></tr>
</table>

<h2>Conservation Law Mapping</h2>
<p>In γ + η = C terms:</p>
<ul>
<li><strong>γ (cost)</strong> = fan-out (dependencies a crate adds coupling)</li>
<li><strong>η (value)</strong> = fan-in (dependents that benefit from this crate)</li>
<li><strong>High η/γ</strong> = foundational library (many dependents, few deps)</li>
<li><strong>High γ/η</strong> = leaf consumer (many deps, few dependents)</li>
</ul>

<p><a href="https://github.com/SuperInstance/ecosystem-graph">Source on GitHub</a></p>
</body>
</html>`;
  return new Response(html, { headers: { 'Content-Type': 'text/html', ...headers } });
}

// ─── Concept Layer Handlers ──────────────────────────────────────────────

async function ensureConceptSchema(env: Env): Promise<void> {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS concept_members (
      concept TEXT NOT NULL,
      crate_name TEXT NOT NULL,
      PRIMARY KEY (concept, crate_name)
    )`).run();
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS concept_centroids (
      concept TEXT PRIMARY KEY,
      member_count INTEGER NOT NULL,
      centroid_vector TEXT
    )`).run();
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS cross_pollination (
      crate_a TEXT NOT NULL,
      crate_b TEXT NOT NULL,
      similarity REAL NOT NULL,
      concepts_a TEXT,
      concepts_b TEXT,
      PRIMARY KEY (crate_a, crate_b)
    )`).run();
}

async function handleConcepts(env: Env, headers: Record<string, string>): Promise<Response> {
  await ensureConceptSchema(env);
  const result = await env.DB.prepare(`
    SELECT concept, COUNT(*) as count FROM concept_members GROUP BY concept ORDER BY count DESC`
  ).all();
  const concepts: Record<string, number> = {};
  for (const row of result.results || []) {
    concepts[(row as any).concept] = (row as any).count;
  }
  return json({ concepts, total: Object.keys(concepts).length }, headers);
}

async function handleConceptDetail(concept: string, env: Env, headers: Record<string, string>): Promise<Response> {
  await ensureConceptSchema(env);
  const members = await env.DB.prepare(`
    SELECT crate_name FROM concept_members WHERE concept = ? ORDER BY crate_name LIMIT 50`
  ).bind(concept).all();
  const count = await env.DB.prepare(`
    SELECT COUNT(*) as c FROM concept_members WHERE concept = ?`
  ).bind(concept).first();
  return json({
    concept,
    count: (count as any)?.c || 0,
    members: (members.results || []).map((r: any) => r.crate_name),
  }, headers);
}

async function handleCrossPollination(env: Env, headers: Record<string, string>): Promise<Response> {
  await ensureConceptSchema(env);
  const result = await env.DB.prepare(`
    SELECT crate_a, crate_b, similarity, concepts_a, concepts_b
    FROM cross_pollination ORDER BY similarity DESC LIMIT 20`
  ).all();
  return json({ cross_pollination: result.results || [] }, headers);
}

async function handleFrontier(env: Env, headers: Record<string, string>): Promise<Response> {
  await ensureConceptSchema(env);
  // Frontier = crates with few concept neighbors
  const result = await env.DB.prepare(`
    SELECT c.name, c.description, c.fan_in, c.fan_out
    FROM crates c
    LEFT JOIN concept_members cm ON c.name = cm.crate_name
    WHERE cm.crate_name IS NULL OR c.fan_in = 0
    ORDER BY c.fan_out DESC LIMIT 20`
  ).all();
  return json({ frontier: result.results || [] }, headers);
}

async function handleConceptIngest(request: Request, env: Env, headers: Record<string, string>): Promise<Response> {
  await ensureConceptSchema(env);
  const body = await request.json() as {
    concepts?: Record<string, string[]>;
    cross_pollination?: Array<{ a: string; b: string; similarity: number; concepts_a?: string[]; concepts_b?: string[] }>;
  };
  let inserted = 0;
  if (body.concepts) {
    for (const [concept, crates] of Object.entries(body.concepts)) {
      for (const crateName of crates) {
        await env.DB.prepare(`
          INSERT OR IGNORE INTO concept_members (concept, crate_name) VALUES (?, ?)`
        ).bind(concept, crateName).run();
        inserted++;
      }
    }
  }
  if (body.cross_pollination) {
    for (const pair of body.cross_pollination) {
      await env.DB.prepare(`
        INSERT OR REPLACE INTO cross_pollination (crate_a, crate_b, similarity, concepts_a, concepts_b)
        VALUES (?, ?, ?, ?, ?)`
      ).bind(pair.a, pair.b, pair.similarity, JSON.stringify(pair.concepts_a || []), JSON.stringify(pair.concepts_b || [])).run();
    }
  }
  return json({ ok: true, inserted, message: `Concept data ingested` }, headers);
}
