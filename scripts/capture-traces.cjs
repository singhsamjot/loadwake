// Records examples/traces/checkout.jsonl from real HTTP services instrumented with
// the OpenTelemetry JS SDK. loadwake does not depend on the SDK, so install it
// first, without saving it:
//
//   npm install --no-save @opentelemetry/api @opentelemetry/sdk-trace \
//     @opentelemetry/exporter-trace-otlp-http @opentelemetry/instrumentation \
//     @opentelemetry/instrumentation-http @opentelemetry/resources \
//     @opentelemetry/context-async-hooks
//   node scripts/capture-traces.cjs examples/traces/checkout.jsonl
//
// Each service is its own process on a loopback port. The card processor has no
// instrumentation, and the database is a timed client span rather than a server.
const { fork } = require('node:child_process');
const { writeFileSync } = require('node:fs');

const PORTS = { api: 18080, orders: 18081, inventory: 18082, payments: 18083, 'card-processor': 18084 };
const SINK = 14318;
const REQUESTS = 40;
const EVERY_MS = 250;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const around = (ms) => sleep(ms * (0.75 + Math.random() * 0.5));

function trace(name) {
  const api = require('@opentelemetry/api');
  const { TracerProvider, BatchSpanProcessor } = require('@opentelemetry/sdk-trace');
  const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
  const { resourceFromAttributes } = require('@opentelemetry/resources');
  const { AsyncLocalStorageContextManager } = require('@opentelemetry/context-async-hooks');
  const { registerInstrumentations } = require('@opentelemetry/instrumentation');
  const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
  const { W3CTraceContextPropagator } = require('@opentelemetry/core');

  const exporter = new OTLPTraceExporter({ url: `http://127.0.0.1:${SINK}/v1/traces` });
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': name, 'service.namespace': 'shop' }),
    spanProcessors: [new BatchSpanProcessor({ exporter, scheduledDelayMillis: 2000 })],
  });
  api.context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  api.propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  api.trace.setGlobalTracerProvider(provider);
  registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [new HttpInstrumentation({ ignoreOutgoingRequestHook: (o) => Number(o.port) === SINK })],
  });
  return { provider, api, tracer: api.trace.getTracer('checkout-example') };
}

function service(name) {
  const otel = name === 'card-processor' ? null : trace(name);
  const http = require('node:http');

  // Resolve cluster-style names to loopback so spans carry realistic addresses.
  const lookup = (_host, o, cb) => (o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4));
  const call = (to, path, method = 'GET') =>
    new Promise((resolve, reject) => {
      const req = http.request({ hostname: `${to}.shop.internal`, port: PORTS[to], path, method, lookup }, (res) => {
        res.resume();
        res.on('end', () => (res.statusCode < 500 ? resolve(res.statusCode) : reject(new Error(`status ${res.statusCode}`))));
      });
      req.on('error', reject);
      req.end();
    });

  const query = async (statement, ms) => {
    const span = otel.tracer.startSpan(statement, {
      kind: otel.api.SpanKind.CLIENT,
      attributes: { 'db.system.name': 'postgresql', 'db.namespace': 'orders', 'server.address': 'orders-db.shop.internal', 'server.port': 5432 },
    });
    await around(ms);
    span.end();
  };

  let charges = 0;
  const handlers = {
    api: async () => {
      await around(8);
      await call('orders', '/orders', 'POST');
      await call('payments', '/charges', 'POST');
    },
    orders: async () => {
      await around(12);
      await Promise.all(['a', 'b', 'c'].map((sku) => call('inventory', `/stock/${sku}`)));
      await query('INSERT orders', 9);
    },
    inventory: () => around(6),
    payments: async () => {
      await around(10);
      for (let attempt = 0; ; attempt++) {
        try {
          return await call('card-processor', '/v1/authorize', 'POST');
        } catch (e) {
          if (attempt === 2) throw e;
          await sleep(40 * 2 ** attempt);
        }
      }
    },
    'card-processor': async () => {
      await around(60);
      // Two refusals in a row make one charge need a second retry.
      if ([5, 14, 15, 25, 33].includes(++charges)) throw new Error('refused');
    },
  };

  const server = http.createServer(async (req, res) => {
    req.resume();
    try {
      await handlers[name]();
      res.writeHead(200).end('ok');
    } catch {
      res.writeHead(503).end('unavailable');
    }
  });
  server.listen(PORTS[name], '127.0.0.1', () => process.send('ready'));
  process.on('message', async () => {
    await otel?.provider.shutdown();
    process.exit(0);
  });
}

async function capture(out) {
  const http = require('node:http');
  const lines = [];
  const sink = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      lines.push(JSON.stringify(JSON.parse(Buffer.concat(chunks).toString())));
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise((r) => sink.listen(SINK, '127.0.0.1', r));

  const children = Object.keys(PORTS).map((name) => fork(__filename, ['--service', name]));
  await Promise.all(children.map((c) => new Promise((r) => c.once('message', r))));
  const pending = [];
  for (let i = 0; i < REQUESTS; i++) {
    pending.push(new Promise((r) => http.get({ host: '127.0.0.1', port: PORTS.api, path: '/checkout' }, (res) => res.resume().on('end', r))));
    await sleep(EVERY_MS);
  }
  await Promise.all(pending);
  await Promise.all(children.map((c) => new Promise((r) => { c.once('exit', r); c.send('stop'); })));
  sink.close();
  writeFileSync(out, `${lines.join('\n')}\n`);
  console.log(`wrote ${lines.length} export requests to ${out}`);
}

const [flag, name] = process.argv.slice(2);
if (flag === '--service') service(name);
else if (flag) capture(flag);
else {
  console.error('usage: node scripts/capture-traces.cjs <output.jsonl>');
  process.exitCode = 2;
}
