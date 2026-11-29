import { Graph, type Candidate, type Coord, type Request } from './graph.ts';
import { compressed } from './data.ts';
import { generate, LONG_DISTANCE, MAX_OPTIONS, MAX_ROUNDS, type Explore } from './routing.ts';
import { parseFeeds, planTransit, type TransitNetwork } from './transit.ts';
import { Greenways } from './greenways.ts';

export type WorkerInput = { type: 'load'; network: string; elevation: string; overlay: boolean } | { type: 'generate'; request: Request; id: number }
  | { type: 'more'; id: number }
  | { type: 'cancel'; id: number }
  | { type: 'greenways'; lines: Coord[][] }
  | { type: 'feeds'; id: number; feeds: { name: string; data: ArrayBuffer }[] };

let graph: Graph | undefined;
let transit: TransitNetwork | undefined;
let greenways: Coord[][] | undefined;
let session: { id: number; request: Request; routes: Candidate[]; round: number } | undefined;
let scan: { id: number; cancel: boolean } | undefined;
const search = (g: Graph, request: Request, opts: Explore) => request.mode === 'transit'
  ? planTransit(g, transit, request, opts) : generate(g, request, opts);
const yieldTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const worker = self as DedicatedWorkerGlobalScope;
const publishReady = () => {
  if (!graph || !greenways) return;
  if (greenways.length) graph.setGreenways(new Greenways(greenways));
  worker.postMessage({ type: 'ready' });
};
worker.onmessage = async ({ data }: MessageEvent<WorkerInput>) => {
  try {
    if (data.type === 'cancel') {
      if (scan?.id === data.id) scan.cancel = true;
    } else if (data.type === 'load') {
      if (scan) scan.cancel = true;
      session = undefined;
      graph = undefined; greenways = data.overlay ? undefined : [];
      const [network, elevation] = await Promise.all([data.network, data.elevation].map(async (url) =>
        (await compressed(url)).arrayBuffer()));
      graph = new Graph(network, elevation);
      publishReady();
    } else if (data.type === 'greenways') {
      greenways = data.lines;
      publishReady();
    } else if (data.type === 'feeds') {
      if (session?.request.mode === 'transit') {
        if (scan?.id === session.id) scan.cancel = true;
        session = undefined;
      }
      transit = undefined;
      transit = parseFeeds(data.feeds);
      worker.postMessage({ type: 'feed-ready', id: data.id, coverage: transit.coverage, versions: transit.versions });
    } else if (data.type === 'generate') {
      if (!graph) throw new Error('Seattle data is still loading.');
      const start = performance.now();
      if (scan) scan.cancel = true;
      const current = scan = { id: data.id, cancel: false };
      session = undefined;
      let round = 0;
      let routes = search(graph, data.request, { round });
      const request = data.request;
      const retryMiss = request.target === null ? request.legs.some((t) => t !== null) : request.target >= LONG_DISTANCE;
      if (request.mode !== 'transit' && (!routes.length || (retryMiss && !routes.some((r) => r.within)))) {
        worker.postMessage({ type: 'search-progress', id: data.id, more: false, round: 2 });
        await yieldTurn();
        if (current.cancel) return;
        const further = search(graph, request, { round: ++round, previous: routes });
        const miss = (r: Candidate) => Math.abs(r.delta ?? 0) + 1.7 * r.legs.reduce((n, d, i) =>
          n + (r.legTargets[i] === null ? 0 : Math.abs(d - r.legTargets[i]!)), 0);
        routes = [...routes, ...further]
          .sort((a, b) => Number(b.within) - Number(a.within) || miss(a) - miss(b)).slice(0, 3)
          .map((r, i) => ({ ...r, id: `route-${i + 1}`,
            label: !i ? r.within === null ? 'Recommended route' : r.within ? 'Best match' : 'Closest route'
              : r.label === 'Best match' || r.label === 'Closest match found' ? 'Alternate route' : r.label }));
      }
      if (current.cancel) return;
      session = { id: data.id, request: data.request, routes, round: round + 1 };
      worker.postMessage({ type: 'routes', id: data.id, routes, elapsed: performance.now() - start, exhausted: false });
      if (scan === current) scan = undefined;
    } else {
      if (!graph || !session || session.id !== data.id) throw new Error('Route inputs changed. Generate routes before looking for more.');
      if (scan) scan.cancel = true;
      const graphAtStart = graph, existing = session;
      const current = scan = { id: data.id, cancel: false };
      const start = performance.now();
      const limit = Math.min(3, MAX_OPTIONS - existing.routes.length);
      let routes: Candidate[] = [];
      while (existing.round < MAX_ROUNDS && limit > 0 && !routes.length) {
        worker.postMessage({ type: 'search-progress', id: data.id, more: true, round: existing.round + 1 });
        await yieldTurn();
        if (current.cancel) return;
        routes = search(graphAtStart, existing.request, { round: existing.round++, previous: existing.routes, limit });
      }
      if (current.cancel) return;
      existing.routes.push(...routes);
      const exhausted = existing.round >= MAX_ROUNDS || existing.routes.length >= MAX_OPTIONS;
      worker.postMessage({ type: 'more', id: data.id, routes, elapsed: performance.now() - start, exhausted });
      if (scan === current) scan = undefined;
    }
  } catch (error) {
    worker.postMessage({ type: 'error', stage: data.type,
      id: data.type === 'generate' || data.type === 'more' || data.type === 'feeds' ? data.id : undefined,
      message: error instanceof Error ? error.message : String(error) });
  }
};
