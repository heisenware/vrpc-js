# VRPC for JavaScript

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![npm version](https://img.shields.io/npm/v/vrpc.svg)](https://www.npmjs.com/package/vrpc)
[![CI](https://github.com/heisenware/vrpc-js/actions/workflows/ci.yml/badge.svg)](https://github.com/heisenware/vrpc-js/actions/workflows/ci.yml)

**Call classes in other programs as if they were local.** VRPC (Variadic
Remote Procedure Calls) makes the classes of a Node.js, C++, Python or
Arduino program callable from any other program - a backend service, a
browser, a device - across any network, without REST routes, schemas or
WebSocket plumbing.

This package is VRPC for JavaScript: the **agent** that offers your Node.js
or browser code, and the **client** that uses remote code from Node.js or
the browser.

## Why VRPC

- **No API layer.** Register a class and its functions are callable
  remotely: instances, static functions, promises, callbacks and errors work
  as they do locally.
- **Events that scale.** Many clients can listen to the same events; the
  agent calls your event function once, hands every event to every
  listener, greets newcomers with the current state, and cleans up when the
  last one leaves.
- **Reaches everything.** Built on MQTT: agents and clients only connect out
  to a broker, so code behind firewalls and NATs is reachable, and
  connections that break come back by themselves.
- **One protocol, several languages.** A browser can call a C++ agent; a
  Python service can listen to a Node.js agent.

## Install

```bash
npm install vrpc
```

Node.js 18 or newer, or any current browser. VRPC is free and open source;
all it needs is an MQTT broker. `require` and `import` both work, and the
package brings its TypeScript types and its documentation along
(`node_modules/vrpc/docs/`).

## Quick start

Offer a class from one program - the **agent**:

```javascript
// agent.js
const EventEmitter = require('events')
const { VrpcAdapter, VrpcAgent } = require('vrpc')

class Sensor extends EventEmitter {
  constructor (id) {
    super()
    this._timer = setInterval(() => this.emit('data', { id, value: Math.random() }), 1000)
  }

  async calibrate () {
    return true
  }

  [Symbol.dispose] () {
    clearInterval(this._timer)   // released when the instance is deleted
  }
}

VrpcAdapter.register(Sensor)

new VrpcAgent({ domain: 'my-domain', agent: 'sensors' })
  .serve()
  .then(() => console.log('Agent is serving'))
```

Use it from another - the **client**, in Node.js or a browser:

```javascript
// client.js
const { VrpcClient } = require('vrpc')

async function main () {
  const client = new VrpcClient({ domain: 'my-domain' })
  await client.connect()

  const sensor = await client.create({
    agent: 'sensors',
    className: 'Sensor',
    instance: 'living-room',
    args: ['living-room']
  })

  console.log('calibrated:', await sensor.calibrate())
  await sensor.on('data', ({ id, value }) => console.log(id, value))
}

main()
```

Both connect to a public test broker by default,
`mqtts://broker.hivemq.com:8883`, where anybody can read what travels. Use a
domain of your own, and for anything real a broker of your own: pass
`broker: 'mqtt://localhost:1883'` to the agent and to the client. The
[tutorial](docs/getting-started.md) takes it further in ten minutes.

## The rest of a client's life

Every function of a proxy returns a promise. What the remote function
throws, the call rejects with; stop listening with the function you
subscribed; delete what you created; end the client to let the process exit.

```javascript
const onData = ({ id, value }) => console.log(id, value)
await sensor.on('data', onData)
await client.unsubscribe(onData)   // stop listening

try {
  await sensor.calibrate()
} catch (err) {
  console.log(err.message)         // [vrpc sensors-living-room-calibrate]: <what the function threw>
  console.log(err.vrpc?.message)   // the function's words alone; no `vrpc` on a timeout
}

await client.delete('living-room', { agent: 'sensors', className: 'Sensor' })
await client.end()
```

The client's functions take their arguments as one object -
`create({ agent, className, instance, args })`,
`callStatic({ agent, className, functionName, args })` - except for the two
that name an instance first: `getInstance(instance, { agent, className })`
and `delete(instance, { agent, className })`.

## Event functions

A function that calls a handler again and again returns a **registration**
that tells the agent how to undo the call, and optionally how to greet a new
listener:

```javascript
/**
 * Calls back with every reading, beginning with the current one
 * @param {Function} handler
 * @returns {Registration}
 */
onReading (handler) {
  this._emitter.on('reading', handler)
  return {
    [Symbol.dispose]: () => this._emitter.off('reading', handler),
    // nothing measured yet: greet nobody rather than with an empty value
    greet: greeting => { if (this._reading !== undefined) greeting(this._reading) }
  }
}
```

A client listens by calling it with a handler,
`await sensor.onReading(reading => console.log(reading))`, and stops with
`client.unsubscribe(handler)`. The agent calls the function once, however
many clients subscribe, and releases it when the last one leaves. Name an
event function `on` followed by a capital letter - `onReading` -: that is
how every client tells it from a function that calls back once. See
[Events](docs/concepts/events.md) and
[Writing event functions](docs/guides/event-functions.md).

## TypeScript

The types come with the package. Name the class a proxy stands for, and its
functions are checked - arguments, results, and that they exist:

```typescript
import { VrpcClient } from 'vrpc'
import type { Sensor } from './Sensor'

const client = new VrpcClient({ domain: 'my-domain', broker: 'mqtt://localhost:1883' })
await client.connect()
const sensor = await client.create<Sensor>({ agent: 'sensors', className: 'Sensor', instance: 'living-room' })
const calibrated: boolean = await sensor.calibrate()
```

TypeScript's `private` is gone once the code is compiled: see
[VRPC in TypeScript](docs/guides/typescript.md) for what an agent publishes
of a TypeScript class, and for ES modules and bundlers.

## Documentation

- [Getting started](docs/getting-started.md) - a ten-minute tutorial
- [How VRPC works](docs/concepts/overview.md), [Instances](docs/concepts/instances.md),
  [Calls](docs/concepts/calls.md), [Events](docs/concepts/events.md)
- Guides: [offering classes](docs/guides/expose-classes.md),
  [TypeScript and ES modules](docs/guides/typescript.md),
  [the browser](docs/guides/browser-and-react.md),
  [persistence](docs/guides/persistence.md),
  [security](docs/guides/security.md), [production](docs/guides/production.md),
  [troubleshooting](docs/guides/troubleshooting.md)
- [API reference](docs/reference/README.md)
- [Protocol specification](docs/spec/protocol.md), for every VRPC implementation
- [All documentation](docs/README.md), and [vrpc.io](https://vrpc.io)
- For AI coding assistants: the documentation ships with the package, as
  Markdown under `node_modules/vrpc/docs/` (start at `docs/README.md`),
  beside the types in `index.d.ts`; online, [llms.txt](https://vrpc.io/llms.txt)
  is its index and every page is served as Markdown

## The VRPC family

- [vrpc-hpp](https://github.com/heisenware/vrpc-hpp) - C++
- [vrpc-py](https://github.com/heisenware/vrpc-py) - Python
- [vrpc-arduino](https://github.com/heisenware/vrpc-arduino) - Arduino and ESP32
- [vrpc-react](https://github.com/heisenware/vrpc-react) - React hooks

## Contributing and security

Bug reports and small fixes are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md)
and the [code of conduct](CODE_OF_CONDUCT.md). Report security issues
privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
