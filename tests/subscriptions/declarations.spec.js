'use strict'

/* global describe, it, before, after */
const EventEmitter = require('events')
const { assert } = require('chai')
const { VrpcAdapter, VrpcAgent, VrpcClient } = require('../../index')
const RoutingBroker = require('./routingBroker')

// What becomes of a declaration that does not end in a subscription, and of
// one that names a held subscription by Node's other name.
//
// A subscription is made before its declaration leaves. When the agent
// answered the declaration with an error it kept nothing of it, and the
// client kept all of it: the subscription was listed, and declared again
// behind the caller's back after the next reconnect - the handler of a call
// that had rejected began to receive events (#98). The same held for a
// declaration that never left the client. One that left and got no answer is
// another matter: the agent may hold it, so it stays and is declared again.
//
// `addListener` is `on`. The client gave both one subscription id, the agent
// kept them as two registrations and refused the second (#100).

const DOMAIN = 'test.declarations'
const CLIENT_ID = 'declarations-c1'
// instances are the process's, as the adapter is: named as no other spec's
const HYGROMETER = 'declarations-hygrometer'
const CHIME = 'declarations-chime'
const quiet = { debug () {}, info () {}, warn () {}, error () {} }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (predicate, ms = 6000) => {
  const end = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await sleep(10)
  }
}
const failure = async fn => {
  try {
    await fn()
  } catch (err) {
    return err
  }
  throw new Error('the call did not fail')
}

// refuses to be listened to until it is ready
class Hygrometer extends EventEmitter {
  constructor () {
    super()
    this.onCalls = 0
    this.ready = false
  }

  on (event, listener) {
    this.onCalls++
    if (event === 'reading' && !this.ready) {
      throw new Error('the hygrometer is not ready')
    }
    return super.on(event, listener)
  }
}

// an emitter as Node makes it
class Chime extends EventEmitter {}

// registered while the agent serves
class Tide {
  static onTurn (handler) {
    Tide.calls += 1
    Tide.handler = handler
    return {
      [Symbol.dispose]: () => {
        Tide.handler = null
      }
    }
  }
}
Tide.calls = 0
Tide.handler = null

describe('a declaration that does not end in a subscription', function () {
  this.timeout(30000)
  let broker
  let agent
  let client
  let proxy
  let real
  let connects = 0

  // the client's connection is cut, and it is back with its inbox standing
  const reconnect = async () => {
    const before = connects
    broker.cut(CLIENT_ID)
    await until(() => connects > before && client._inboxReady)
    // what the client declares again by itself has been answered
    await sleep(300)
  }

  before(async () => {
    // registered here, not as the file loads: the adapter is one for all
    // the specs of a run, and what they list depends on what came before
    VrpcAdapter.register(Hygrometer)
    VrpcAdapter.register(Chime)
    broker = await new RoutingBroker().start()
    agent = new VrpcAgent({ domain: DOMAIN, agent: 'a1', broker: broker.url, log: quiet })
    await agent.serve()
    client = new VrpcClient({
      domain: DOMAIN,
      broker: broker.url,
      mqttClientId: CLIENT_ID,
      timeout: 1000,
      log: quiet
    })
    client.on('error', () => {})
    client.on('connect', () => connects++)
    await client.connect()
    proxy = await client.create({ agent: 'a1', className: 'Hygrometer', instance: HYGROMETER })
    real = VrpcAdapter.getInstance(HYGROMETER)
  })

  after(async () => {
    broker.rewrite = null
    broker.subscribeDelay = null
    await client.end()
    await agent.end()
    await broker.stop()
    for (const instance of [HYGROMETER, CHIME]) VrpcAdapter.delete(instance)
  })

  describe('one the agent answered with an error (#98)', () => {
    const got = []
    const handler = x => got.push(x)

    it('leaves no subscription behind, and none is declared after a reconnect', async () => {
      const err = await failure(() => proxy.on('reading', handler))
      assert.include(err.message, 'the hygrometer is not ready')
      assert.deepEqual(client.getSubscriptions(), [])
      assert.strictEqual(real.onCalls, 1)

      // the event function would succeed now: nobody asks it again
      real.ready = true
      const told = []
      client.on('lost', (...args) => told.push(args))
      await reconnect()
      assert.strictEqual(real.onCalls, 1, 'declared again behind the caller\'s back')
      real.emit('reading', 7)
      await sleep(150)
      assert.deepEqual(got, [])
      assert.deepEqual(client.getSubscriptions(), [])
      assert.deepEqual(told, [], 'a loss was told of a subscription nobody had')
    })

    it('holds one subscription once the same call is made again and succeeds', async () => {
      assert.isTrue(await proxy.on('reading', handler))
      const subs = client.getSubscriptions()
      assert.lengthOf(subs, 1)
      assert.isTrue(subs[0].confirmed)
      assert.strictEqual(real.onCalls, 2)
      real.emit('reading', 8)
      await until(() => got.length === 1)
      assert.deepEqual(got, [8])
      const registrations = await client.getRegistrations({ agent: 'a1', className: 'Hygrometer', instance: HYGROMETER })
      assert.lengthOf(registrations, 1)
      assert.lengthOf(registrations[0].subscriptions, 1)
    })

    it('keeps a subscription an earlier answer confirmed when a later declaration of it fails', async () => {
      // as an agent before 3.22.0 answers addListener after on (EV-6): the
      // answer is an error, and what the id holds stays as it is
      const inbox = client.getConnectionId()
      broker.rewrite = (topic, json) =>
        topic === inbox && json.r !== undefined
          ? { i: json.i, e: { message: 'Subscription id already held here' }, v: 4 }
          : json
      const err = await failure(() => proxy.on('reading', handler))
      broker.rewrite = null
      assert.include(err.message, 'already held here')
      const subs = client.getSubscriptions()
      assert.lengthOf(subs, 1)
      assert.isTrue(subs[0].confirmed)
      real.emit('reading', 9)
      await until(() => got.length === 2)
      assert.deepEqual(got, [8, 9])
      // and it is the client's still after a reconnect
      await reconnect()
      real.emit('reading', 10)
      await until(() => got.length === 3)
      assert.lengthOf(client.getSubscriptions(), 1)
    })
  })

  describe('one that got no answer', () => {
    it('stays listed, unconfirmed, and is declared again: the agent may hold it', async () => {
      const got = []
      const handler = x => got.push(x)
      // the answer goes astray
      const inbox = client.getConnectionId()
      broker.rewrite = (topic, json) =>
        topic === inbox && json.r !== undefined ? { ...json, i: 'astray' } : json
      const err = await failure(() => proxy.on('drift', handler))
      broker.rewrite = null
      assert.match(err.message, /timed out \(> 1000 ms\)$/)
      const listed = () => client.getSubscriptions({ callback: handler })
      assert.lengthOf(listed(), 1)
      assert.isFalse(listed()[0].confirmed)
      // the agent holds it, as the client supposed
      real.emit('drift', 1)
      await until(() => got.length === 1)
      await reconnect()
      assert.lengthOf(listed(), 1)
      assert.isTrue(listed()[0].confirmed)
      real.emit('drift', 2)
      await until(() => got.length === 2)
      assert.isTrue(await client.unsubscribe(handler))
    })
  })

  describe('one that never left the client', () => {
    it('leaves no subscription behind when the inbox did not stand in time', async () => {
      const got = []
      const handler = x => got.push(x)
      // the broker takes its time with this client's subscriptions: it is
      // connected, and cannot be answered yet
      const before = connects
      broker.subscribeDelay = (filter, clientId) => (clientId === CLIENT_ID ? 700 : 0)
      broker.cut(CLIENT_ID)
      await until(() => connects > before)
      assert.isFalse(client._inboxReady)
      const err = await failure(() => proxy.on('drift', handler))
      assert.match(err.message, /timed out \(> 1000 ms\)$/)
      broker.subscribeDelay = null
      await until(() => client._inboxReady)
      await sleep(300)
      assert.deepEqual(client.getSubscriptions({ callback: handler }), [])
      real.emit('drift', 3)
      await sleep(150)
      assert.deepEqual(got, [])
    })

    it('leaves none behind when its class was not offered in time, and none is declared later', async () => {
      const got = []
      const handler = x => got.push(x)
      const call = () =>
        client.callStatic({ agent: 'a1', className: 'Tide', functionName: 'onTurn', args: [handler] })
      const err = await failure(call)
      assert.include(err.message, 'offers no class "Tide"')
      assert.deepEqual(client.getSubscriptions({ callback: handler }), [])
      // the class is offered now, and the client connects anew: nobody
      // declares what its caller was told had failed
      VrpcAdapter.register(Tide)
      await until(() => client.getAvailableClasses({ agent: 'a1' }).includes('Tide'))
      await reconnect()
      assert.strictEqual(Tide.calls, 0, 'declared behind the caller\'s back')
      assert.deepEqual(client.getSubscriptions({ callback: handler }), [])
    })

    it('keeps the subscription another call on its way declares as well', async () => {
      class Ebb {
        static onTurn (handler) {
          Ebb.handler = handler
          return { [Symbol.dispose]: () => { Ebb.handler = null } }
        }
      }
      const got = []
      const handler = x => got.push(x)
      const call = () =>
        client.callStatic({ agent: 'a1', className: 'Ebb', functionName: 'onTurn', args: [handler] })
      // the first call gives up before the class is offered, the second,
      // made later with the same handler, sees it come
      const first = failure(call)
      await sleep(700)
      const second = call()
      assert.include((await first).message, 'offers no class "Ebb"')
      assert.lengthOf(client.getSubscriptions({ callback: handler }), 1)
      await sleep(200)
      VrpcAdapter.register(Ebb)
      assert.isTrue(await second)
      const subs = client.getSubscriptions({ callback: handler })
      assert.lengthOf(subs, 1)
      assert.isTrue(subs[0].confirmed)
      Ebb.handler(4)
      await until(() => got.length === 1)
      assert.deepEqual(got, [4])
      assert.isTrue(await client.unsubscribe(handler))
    })
  })

  describe('addListener is on (#100)', () => {
    let chime
    let bell

    before(async () => {
      chime = await client.create({ agent: 'a1', className: 'Chime', instance: CHIME })
      bell = VrpcAdapter.getInstance(CHIME)
    })

    const registrations = () =>
      client.getRegistrations({ agent: 'a1', className: 'Chime', instance: CHIME })

    for (const [first, second] of [['on', 'addListener'], ['addListener', 'on']]) {
      for (const remover of ['off', 'removeListener']) {
        it(`${first} then ${second} with one handler is one subscription, and ${remover} withdraws it`, async () => {
          const event = `${first}-${remover}`
          const got = []
          const handler = x => got.push(x)
          assert.isTrue(await chime[first](event, handler))
          assert.isTrue(await chime[second](event, handler))
          assert.lengthOf(client.getSubscriptions({ callback: handler }), 1)
          // one registration with one subscription, one listener
          const held = (await registrations()).filter(({ args }) => args[0] === event)
          assert.lengthOf(held, 1)
          assert.lengthOf(held[0].subscriptions, 1)
          assert.strictEqual(bell.listenerCount(event), 1)
          bell.emit(event, 1)
          await sleep(150)
          assert.deepEqual(got, [1], 'each event once')

          assert.isTrue(await chime[remover](event, handler))
          await until(() => bell.listenerCount(event) === 0)
          assert.deepEqual(client.getSubscriptions({ callback: handler }), [])
          bell.emit(event, 2)
          await sleep(150)
          assert.deepEqual(got, [1])
        })
      }
    }
  })
})
