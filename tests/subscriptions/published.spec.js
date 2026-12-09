'use strict'

/* global describe, it, before, after */
const { assert } = require('chai')
const { VrpcAdapter, VrpcAgent, VrpcClient } = require('../../index')
const RoutingBroker = require('./routingBroker')

// A class registered with the list of functions it publishes, as an agent
// offers it and a client finds it: the class info lists what the list
// lets through and nothing else, a call of the rest never runs, a call of
// all instances reaches what is listed without being named, and no client
// makes or deletes an instance of a class whose list does not say `@create`
// and `@delete` - while the agent's own program does both.

const DOMAIN = 'test.published'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (predicate, ms = 4000) => {
  const end = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await sleep(10)
  }
}

class Furnace {
  constructor () {
    this._target = 20
    this._limit = 300
  }

  temperature () {
    return this._target
  }

  heat (celsius) {
    this._target = Math.min(celsius, this._limit)
    return this._target
  }

  configure (celsius) {
    this._limit = celsius
    return this._limit
  }

  static rated () {
    return 1300
  }

  static reset () {
    return 'reset'
  }
}

// what a client may make and delete: the list says so
class Crucible {
  constructor (grams = 0) {
    this._grams = grams
  }

  weight () {
    return this._grams
  }

  pour () {
    this._grams = 0
    return true
  }
}

// what every client has of its own, and nobody shares
class Ladle {
  constructor (grams = 0) {
    this._grams = grams
  }

  weight () {
    return this._grams
  }
}

describe('a class registered with a list, over the wire', function () {
  this.timeout(15000)
  let broker
  let agent
  let client

  const quiet = () => ({ debug () {}, info () {}, warn () {}, error () {} })
  const classInfo = () => client.getSystemInformation().a1?.classes?.Furnace

  const failure = async fn => {
    try {
      await fn()
    } catch (err) {
      return err
    }
    throw new Error('the call did not fail')
  }

  before(async () => {
    VrpcAdapter.register(Furnace, {
      include: ['@nosideeffects', 'heat', 'rated'],
      meta: { temperature: { nosideeffects: true } }
    })
    VrpcAdapter.register(Crucible, { include: ['weight', '@create', '@delete'] })
    VrpcAdapter.register(Ladle, { include: ['weight', '@createIsolated'] })
    broker = await new RoutingBroker().start()
    agent = new VrpcAgent({ domain: DOMAIN, agent: 'a1', broker: broker.url, log: quiet() })
    await agent.serve()
    // the agent's own program makes its instances, whatever the list says
    agent.create({ className: 'Furnace', instance: 'f1' })
    client = new VrpcClient({ domain: DOMAIN, broker: broker.url, timeout: 300, log: quiet() })
    client.on('error', () => {})
    await client.connect()
    await until(() => classInfo()?.instances?.includes('f1'))
  })

  after(async () => {
    await client.end()
    await agent.end()
    await broker.stop()
    for (const id of ['f1', 'f2', 'c1', 'c2', 'l1', 'l2']) VrpcAdapter._instances.delete(id)
    for (const name of ['Furnace', 'Crucible', 'Ladle']) VrpcAdapter._functionRegistry.delete(name)
  })

  it('lists in the class info what the list lets through, and nothing else', () => {
    const { memberFunctions, staticFunctions } = classInfo()
    assert.sameMembers(memberFunctions, ['temperature', 'heat'])
    // the fan-outs come with the member functions: nobody listed them
    assert.sameMembers(staticFunctions, ['rated', '__callAll__', '__callMatching__'])
  })

  it('gives a client a proxy of the listed functions', async () => {
    const furnace = await client.getInstance('f1', { agent: 'a1', className: 'Furnace' })
    assert.strictEqual(await furnace.heat(250), 250)
    assert.strictEqual(await furnace.temperature(), 250)
    assert.isUndefined(furnace.configure)
    assert.strictEqual(
      await client.callStatic({ agent: 'a1', className: 'Furnace', functionName: 'rated' }),
      1300
    )
  })

  it('runs nothing the list leaves out, called directly or through the fan-out', async () => {
    await failure(() =>
      client.callStatic({ agent: 'a1', className: 'Furnace', functionName: 'reset' })
    )
    await failure(() =>
      client.callAll({ agent: 'a1', className: 'Furnace', functionName: 'configure', args: [900] })
    )
    // the limit stands
    const furnace = await client.getInstance('f1', { agent: 'a1', className: 'Furnace' })
    assert.strictEqual(await furnace.heat(900), 300)
    // and a listed function fans out
    const fanned = await client.callAll({
      agent: 'a1',
      className: 'Furnace',
      functionName: 'heat',
      args: [200]
    })
    assert.deepEqual(fanned, [{ id: 'f1', val: 200 }])
  })

  it('fans out to a selection of instances as well', async () => {
    const selected = await client.callAll({
      agent: 'a1',
      className: 'Furnace',
      functionName: 'heat',
      args: [150],
      instances: 'f*'
    })
    assert.deepEqual(selected, [{ id: 'f1', val: 150 }])
  })

  it('tells a client whose call ran out of time that the class does not offer it', async () => {
    const because = f =>
      `timed out (> 300 ms): class "Furnace" of agent "a1" does not offer ${f}: its class info does not list it`
    const made = await failure(() =>
      client.create({ agent: 'a1', className: 'Furnace', instance: 'f2' })
    )
    assert.strictEqual(
      made.message,
      `Proxy creation for class "Furnace" on agent "a1" and domain "${DOMAIN}" ${because('__createShared__')}`
    )
    const isolated = await failure(() =>
      client.create({ agent: 'a1', className: 'Furnace', instance: 'f2', isIsolated: true })
    )
    assert.include(isolated.message, because('__createIsolated__'))
    const gone = await failure(() =>
      client.delete('f1', { agent: 'a1', className: 'Furnace' })
    )
    assert.strictEqual(
      gone.message,
      `Function call "Furnace::__delete__()" on agent "a1" ${because('__delete__')}`
    )
    // a static function it leaves out is one the class does not list
    const reset = await failure(() =>
      client.callStatic({ agent: 'a1', className: 'Furnace', functionName: 'reset' })
    )
    assert.include(reset.message, 'lists no static function "reset" (it lists: rated)')
    assert.isTrue(VrpcAdapter._instances.has('f1'))
    assert.isFalse(VrpcAdapter._instances.has('f2'))
  })

  it('makes and deletes for a client where the list says @create and @delete', async () => {
    const info = client.getSystemInformation().a1.classes.Crucible
    assert.sameMembers(info.memberFunctions, ['weight'])
    assert.sameMembers(info.staticFunctions, [
      '__createShared__',
      '__createIsolated__',
      '__delete__',
      '__callAll__',
      '__callMatching__'
    ])
    const shared = await client.create({ agent: 'a1', className: 'Crucible', instance: 'c1', args: [40] })
    assert.strictEqual(await shared.weight(), 40)
    assert.isUndefined(shared.pour)
    const own = await client.create({
      agent: 'a1',
      className: 'Crucible',
      instance: 'c2',
      args: [7],
      isIsolated: true
    })
    assert.strictEqual(await own.weight(), 7)
    assert.isTrue(await client.delete('c1', { agent: 'a1', className: 'Crucible' }))
    assert.isTrue(await client.delete('c2', { agent: 'a1', className: 'Crucible' }))
    assert.isFalse(VrpcAdapter._instances.has('c1'))
    assert.isFalse(VrpcAdapter._instances.has('c2'))
  })

  it('serves isolated instances only where the list says @createIsolated', async () => {
    const info = client.getSystemInformation().a1.classes.Ladle
    assert.sameMembers(info.staticFunctions, ['__createIsolated__', '__callAll__', '__callMatching__'])
    const shared = await failure(() =>
      client.create({ agent: 'a1', className: 'Ladle', instance: 'l2' })
    )
    assert.include(
      shared.message,
      'class "Ladle" of agent "a1" does not offer __createShared__: its class info does not list it'
    )
    assert.isFalse(VrpcAdapter._instances.has('l2'))
    const other = new VrpcClient({ domain: DOMAIN, broker: broker.url, timeout: 300, log: quiet() })
    other.on('error', () => {})
    await other.connect()
    const ladle = await other.create({
      agent: 'a1',
      className: 'Ladle',
      instance: 'l1',
      args: [12],
      isIsolated: true
    })
    assert.strictEqual(await ladle.weight(), 12)
    assert.isTrue(VrpcAdapter._instances.get('l1').isIsolated)
    // no client deletes it - the list has no @delete -, and it goes with
    // its client all the same: the agent's own housekeeping is no request
    await failure(() => other.delete('l1', { agent: 'a1', className: 'Ladle' }))
    assert.isTrue(VrpcAdapter._instances.has('l1'))
    await other.end()
    await until(() => !VrpcAdapter._instances.has('l1'))
  })

  it('makes and deletes no instance for a client without them', async () => {
    await failure(() =>
      client.create({ agent: 'a1', className: 'Furnace', instance: 'f2' })
    )
    assert.isFalse(VrpcAdapter._instances.has('f2'))
    await failure(async () => {
      const gone = await client.delete('f1', { agent: 'a1', className: 'Furnace' })
      if (gone === false) throw new Error('not deleted')
    })
    assert.isTrue(VrpcAdapter._instances.has('f1'))
    assert.include(classInfo().instances, 'f1')
  })
})
