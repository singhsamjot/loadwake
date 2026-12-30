import { parse as parseYaml, stringify } from 'yaml';
import { CLIENT, type Breaker, type Call, type Fault, type Service, type Topology } from './model.js';

export const LIMITS = {
  inputBytes: 256 * 1024,
  services: 100,
  calls: 32,
  retries: 10,
  fanout: 50,
  faults: 20,
  /** Upper bound on client requests generated in one run. */
  requests: 200_000,
};

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid topology:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

type Obj = Record<string, unknown>;

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000 };

export function parseDuration(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m)\s*$/.exec(v);
  return m ? Number(m[1]) * UNITS[m[2]!]! : null;
}

export function formatDuration(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms >= 1000) return `${+(ms / 1000).toFixed(2)}s`;
  return `${+ms.toFixed(1)}ms`;
}

class Reader {
  issues: string[] = [];

  fail(path: string, msg: string) {
    this.issues.push(`${path}: ${msg}`);
  }

  obj(v: unknown, path: string, keys: string[] | null): Obj {
    if (v === undefined || v === null) return {};
    if (typeof v !== 'object' || Array.isArray(v)) {
      this.fail(path, 'expected a mapping');
      return {};
    }
    if (keys) {
      for (const k of Object.keys(v)) if (!keys.includes(k)) this.fail(`${path}.${k}`, `unknown field (allowed: ${keys.join(', ')})`);
    }
    return v as Obj;
  }

  list(v: unknown, path: string, max: number): unknown[] {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) {
      this.fail(path, 'expected a list');
      return [];
    }
    if (v.length > max) {
      this.fail(path, `at most ${max} entries allowed`);
      return [];
    }
    return v;
  }

  range(n: number, path: string, min: number, max: number, fallback: number, int = false): number {
    if (n < min || n > max) {
      this.fail(path, `must be between ${min} and ${max}`);
      return fallback;
    }
    if (int && !Number.isInteger(n)) {
      this.fail(path, 'must be an integer');
      return fallback;
    }
    return n;
  }

  num(o: Obj, k: string, path: string, def: number, min: number, max: number, int = false): number {
    const v = o[k];
    if (v === undefined) return def;
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      this.fail(`${path}.${k}`, 'expected a number');
      return def;
    }
    return this.range(v, `${path}.${k}`, min, max, def, int);
  }

  dur(o: Obj, k: string, path: string, def: number, min = 0, max = 3_600_000): number {
    const v = o[k];
    if (v === undefined) return def;
    const n = parseDuration(v);
    if (n === null) {
      this.fail(`${path}.${k}`, 'expected a duration such as 250ms, 2s or 1m');
      return def;
    }
    if (n < min || n > max) {
      this.fail(`${path}.${k}`, `must be between ${formatDuration(min)} and ${formatDuration(max)}`);
      return def;
    }
    return n;
  }

  bool(o: Obj, k: string, path: string, def: boolean): boolean {
    const v = o[k];
    if (v === undefined) return def;
    if (typeof v !== 'boolean') {
      this.fail(`${path}.${k}`, 'expected true or false');
      return def;
    }
    return v;
  }

  str(o: Obj, k: string, path: string, def: string): string {
    const v = o[k];
    if (v === undefined) return def;
    if (typeof v !== 'string') {
      this.fail(`${path}.${k}`, 'expected a string');
      return def;
    }
    return v;
  }

  oneOf<T extends string>(o: Obj, k: string, path: string, def: T, opts: readonly T[]): T {
    const v = o[k];
    if (v === undefined) return def;
    if (!opts.includes(v as T)) {
      this.fail(`${path}.${k}`, `expected one of ${opts.join(', ')}`);
      return def;
    }
    return v as T;
  }
}

const CALL_KEYS = ['to', 'timeout', 'retries', 'backoff', 'backoffMultiplier', 'jitter', 'retryBudget', 'breaker', 'fanout', 'probability', 'optional'];

function readBreaker(r: Reader, v: unknown, path: string): Breaker | null {
  if (v === undefined || v === null || v === false) return null;
  const o = v === true ? {} : r.obj(v, path, ['threshold', 'minRequests', 'window', 'cooldown']);
  return {
    threshold: r.num(o, 'threshold', path, 0.5, 0.01, 1),
    minRequests: r.num(o, 'minRequests', path, 20, 1, 100_000, true),
    window: r.dur(o, 'window', path, 5000, 10),
    cooldown: r.dur(o, 'cooldown', path, 5000, 10),
  };
}

function readCall(r: Reader, v: unknown, path: string): Call {
  if (v === undefined || v === null) r.fail(path, 'is required');
  const o = r.obj(v, path, CALL_KEYS);
  const to = r.str(o, 'to', path, '');
  if (v !== undefined && v !== null && o.to === undefined) r.fail(`${path}.to`, 'is required');
  return {
    to,
    timeout: r.dur(o, 'timeout', path, 1000, 1, 600_000),
    retries: r.num(o, 'retries', path, 0, 0, LIMITS.retries, true),
    backoff: r.dur(o, 'backoff', path, 0, 0, 600_000),
    backoffMultiplier: r.num(o, 'backoffMultiplier', path, 2, 1, 10),
    jitter: r.num(o, 'jitter', path, 0, 0, 1),
    retryBudget: o.retryBudget === undefined || o.retryBudget === null ? null : r.num(o, 'retryBudget', path, 0.1, 0, 10),
    breaker: readBreaker(r, o.breaker, `${path}.breaker`),
    fanout: r.num(o, 'fanout', path, 1, 1, LIMITS.fanout, true),
    probability: r.num(o, 'probability', path, 1, 0, 1),
    optional: r.bool(o, 'optional', path, false),
  };
}

function findCycle(services: Record<string, Service>): string[] | null {
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (n: string): string[] | null => {
    if (state.get(n) === 2) return null;
    if (state.get(n) === 1) return [...stack.slice(stack.indexOf(n)), n];
    state.set(n, 1);
    stack.push(n);
    for (const c of services[n]!.calls) {
      if (!Object.hasOwn(services, c.to)) continue;
      const cyc = visit(c.to);
      if (cyc) return cyc;
    }
    stack.pop();
    state.set(n, 2);
    return null;
  };
  for (const n of Object.keys(services)) {
    const cyc = visit(n);
    if (cyc) return cyc;
  }
  return null;
}

/** Validate and normalize an already-decoded topology document. */
export function normalize(doc: unknown): Topology {
  const r = new Reader();
  if (doc === undefined || doc === null) throw new ConfigError(['document is empty']);
  const root = r.obj(doc, '$', ['name', 'description', 'client', 'services', 'simulation', 'policy']);

  const rawServices = r.obj(root.services, 'services', null);
  const names = Object.keys(rawServices);
  if (names.length === 0) r.fail('services', 'define at least one service');
  if (names.length > LIMITS.services) throw new ConfigError([`services: at most ${LIMITS.services} services allowed`]);

  const services: Record<string, Service> = {};
  for (const name of names) {
    const p = `services.${name}`;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name) || name === CLIENT || name in Object.prototype) {
      r.fail(p, 'invalid or reserved service name (use letters, digits, "-", "_", ".")');
      continue;
    }
    const o = r.obj(rawServices[name], p, ['concurrency', 'queue', 'latency', 'variability', 'errorRate', 'dropExpired', 'mode', 'calls']);
    const concurrency = r.num(o, 'concurrency', p, 20, 1, 100_000, true);
    services[name] = {
      name,
      concurrency,
      queue: r.num(o, 'queue', p, concurrency * 10, 0, 1_000_000, true),
      latency: r.dur(o, 'latency', p, 20, 0.1, 600_000),
      variability: r.num(o, 'variability', p, 0.3, 0, 3),
      errorRate: r.num(o, 'errorRate', p, 0, 0, 1),
      dropExpired: r.bool(o, 'dropExpired', p, false),
      mode: r.oneOf(o, 'mode', p, 'sequential', ['sequential', 'parallel'] as const),
      calls: r.list(o.calls, `${p}.calls`, LIMITS.calls).map((c, i) => readCall(r, c, `${p}.calls[${i}]`)),
    };
  }

  if (root.client === undefined) r.fail('client', 'is required');
  const c = r.obj(root.client, 'client', ['rps', 'call']);
  const client = {
    rps: r.num(c, 'rps', 'client', 50, 0.1, 100_000),
    call: readCall(r, c.call ?? (root.client === undefined ? { to: '' } : undefined), 'client.call'),
  };
  if (client.call.optional) r.fail('client.call.optional', 'the client call cannot be optional');
  if (client.call.fanout !== 1) r.fail('client.call.fanout', 'raise client.rps instead of fanning out the client call');

  const checkRef = (call: Call, p: string) => {
    if (call.to && !Object.hasOwn(services, call.to)) r.fail(`${p}.to`, `unknown service "${call.to}"`);
  };
  checkRef(client.call, 'client.call');
  for (const s of Object.values(services)) s.calls.forEach((call, i) => checkRef(call, `services.${s.name}.calls[${i}]`));
  const cycle = findCycle(services);
  if (cycle) r.fail('services', `call cycle detected: ${cycle.join(' -> ')}`);

  const sim = r.obj(root.simulation, 'simulation', ['duration', 'seed', 'faults']);
  const duration = r.dur(sim, 'duration', 'simulation', 60_000, 5000);
  const seed = r.num(sim, 'seed', 'simulation', 42, 0, 2 ** 32 - 1, true);
  const faults: Fault[] = r.list(sim.faults, 'simulation.faults', LIMITS.faults).map((f, i) => {
    const p = `simulation.faults[${i}]`;
    const o = r.obj(f, p, ['service', 'start', 'duration', 'capacity', 'latency', 'errorRate', 'load']);
    const service = o.service === undefined || o.service === null ? null : r.str(o, 'service', p, '');
    if (service !== null && !Object.hasOwn(services, service)) r.fail(`${p}.service`, `unknown service "${service}"`);
    if (service === null && ['capacity', 'latency', 'errorRate'].some((k) => o[k] !== undefined)) {
      r.fail(`${p}.service`, 'is required when setting capacity, latency or errorRate');
    }
    const fault: Fault = {
      service,
      start: r.dur(o, 'start', p, duration * 0.2),
      duration: r.dur(o, 'duration', p, duration * 0.1, 1),
      capacity: r.num(o, 'capacity', p, 1, 0, 10),
      latency: r.num(o, 'latency', p, 1, 0.01, 1000),
      errorRate: o.errorRate === undefined || o.errorRate === null ? null : r.num(o, 'errorRate', p, 0, 0, 1),
      load: r.num(o, 'load', p, 1, 0.01, 20),
    };
    if (fault.start + fault.duration >= duration) r.fail(p, 'fault must end before the simulation does');
    return fault;
  });

  const peak = client.rps * faults.reduce((m, f) => m * Math.max(1, f.load), 1);
  if ((peak * duration) / 1000 > LIMITS.requests) {
    r.fail('client.rps', `run would generate over ${LIMITS.requests} requests; scale rps and concurrency down proportionally or shorten the duration`);
  }

  const pol = r.obj(root.policy, 'policy', ['maxAmplification', 'maxUtilization', 'minRecovery', 'failOn']);
  const topology: Topology = {
    name: r.str(root, 'name', '$', 'untitled'),
    description: r.str(root, 'description', '$', ''),
    client,
    services,
    simulation: { duration, seed, faults },
    policy: {
      maxAmplification: r.num(pol, 'maxAmplification', 'policy', 8, 1, 1e9),
      maxUtilization: r.num(pol, 'maxUtilization', 'policy', 0.8, 0.01, 1),
      minRecovery: r.num(pol, 'minRecovery', 'policy', 0.95, 0.01, 1),
      failOn: r.oneOf(pol, 'failOn', 'policy', 'error', ['error', 'warning', 'never'] as const),
    },
  };
  if (r.issues.length) throw new ConfigError(r.issues);
  return topology;
}

/** Parse a YAML or JSON topology document. */
export function parseTopology(text: string): Topology {
  if (text.length > LIMITS.inputBytes) throw new ConfigError([`document exceeds ${LIMITS.inputBytes} characters`]);
  let doc: unknown;
  try {
    doc = parseYaml(text, { maxAliasCount: 50, uniqueKeys: true });
  } catch (e) {
    throw new ConfigError([(e as Error).message]);
  }
  return normalize(doc);
}

const d = (ms: number) => (ms >= 1000 && ms % 10 === 0 ? `${ms / 1000}s` : `${ms}ms`);

function writeCall(c: Call): Obj {
  const o: Obj = { to: c.to, timeout: d(c.timeout) };
  if (c.retries) o.retries = c.retries;
  if (c.backoff) o.backoff = d(c.backoff);
  if (c.backoffMultiplier !== 2) o.backoffMultiplier = c.backoffMultiplier;
  if (c.jitter) o.jitter = c.jitter;
  if (c.retryBudget !== null) o.retryBudget = c.retryBudget;
  if (c.breaker) o.breaker = { ...c.breaker, window: d(c.breaker.window), cooldown: d(c.breaker.cooldown) };
  if (c.fanout !== 1) o.fanout = c.fanout;
  if (c.probability !== 1) o.probability = c.probability;
  if (c.optional) o.optional = true;
  return o;
}

/** Serialize a topology back to YAML. Round-trips through parseTopology. */
export function serializeTopology(t: Topology): string {
  const services: Obj = {};
  for (const s of Object.values(t.services)) {
    const o: Obj = { concurrency: s.concurrency, queue: s.queue, latency: d(s.latency) };
    if (s.variability !== 0.3) o.variability = s.variability;
    if (s.errorRate) o.errorRate = s.errorRate;
    if (s.dropExpired) o.dropExpired = true;
    if (s.mode !== 'sequential') o.mode = s.mode;
    if (s.calls.length) o.calls = s.calls.map(writeCall);
    services[s.name] = o;
  }
  const doc: Obj = { name: t.name };
  if (t.description) doc.description = t.description;
  doc.client = { rps: t.client.rps, call: writeCall(t.client.call) };
  doc.services = services;
  doc.simulation = {
    duration: d(t.simulation.duration),
    seed: t.simulation.seed,
    faults: t.simulation.faults.map((f) => {
      const o: Obj = {};
      if (f.service) o.service = f.service;
      o.start = d(f.start);
      o.duration = d(f.duration);
      if (f.capacity !== 1) o.capacity = f.capacity;
      if (f.latency !== 1) o.latency = f.latency;
      if (f.errorRate !== null) o.errorRate = f.errorRate;
      if (f.load !== 1) o.load = f.load;
      return o;
    }),
  };
  doc.policy = t.policy;
  return stringify(doc);
}
