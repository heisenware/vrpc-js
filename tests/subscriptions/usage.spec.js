'use strict'

/* global describe, it, before, after */
const { assert } = require('chai')
const { VrpcAdapter, VrpcAgent, VrpcClient } = require('../../index')
const RoutingBroker = require('./routingBroker')

// What a caller gets wrong is said, in words that show what is right:
// arguments passed one by one where one object is expected, an option
// nobody reads, and what a call was waiting for when its time ran out.
// Before, a call written the wrong way went on with `undefined` and ended in
// a timeout that named it, a misspelt option was ignored - `brokerUrl` sent
// a program to the public broker -, and a timeout said only how long.

const DOMAIN = 'test.usage'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (predicate, ms = 4000) => {
  const end = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await sleep(10)
  }
}

class Kiln {
  constructor (name) {
    this._name = name
  }

  heat (celsius) {
    return celsius
  }

  static rated () {
    return 1300
  }
}

// offered in part: its static function, and so no fan-out (section 16.5)
class Oven {
  bake (celsius) {
    return celsius
  }

  static rated () {
    return 250
  }
}

VrpcAdapter.register(Kiln)

describe('what a caller gets wrong is said', function () {
  this.timeout(15000)
  let broker
  let agent
  let client
  let warnings

  // a logger that keeps what it was warned of
  const log = () => ({
    debug () {},
    info () {},
    warn: message => warnings.push(String(message)),
    error () {}
  })

  const failure = async fn => {
    try {
      await fn()
    } catch (err) {
      return err
    }
    throw new Error('the call did not fail')
  }

  before(async () => {
    warnings = []
    // here, not as the file loads: a message lists the first classes only
    VrpcAdapter.register(Oven, { include: ['rated'] })
    broker = await new RoutingBroker().start()
    agent = new VrpcAgent({ domain: DOMAIN, agent: 'a1', broker: broker.url, log: log() })
    await agent.serve()
    client = new VrpcClient({ domain: DOMAIN, broker: broker.url, timeout: 300, log: log() })
    client.on('error', () => {})
    await client.connect()
    await client.create({ agent: 'a1', className: 'Kiln', instance: 'k1', args: ['k1'] })
  })

  after(async () => {
    await client.end()
    await agent.end()
    await broker.stop()
    for (const instance of ['k1', 'k2']) VrpcAdapter.delete(instance)
  })

  describe('arguments passed one by one', () => {
    it('are refused at once, in words that show the call', async () => {
      const cases = [
        [() => client.create('Kiln', 'k2'), 'create({ agent, className, instance, args })'],
        [() => client.callStatic('Kiln', 'rated'), 'callStatic({ agent, className, functionName, args })'],
        [() => client.callAll('Kiln', 'heat'), 'callAll({ agent, className, functionName, args })'],
        [() => client.getAvailableInstances('Kiln', 'a1'), 'getAvailableInstances({ agent, className })'],
        [() => client.getAvailableClasses('a1'), 'getAvailableClasses({ agent })'],
        [() => new VrpcClient(DOMAIN), 'new VrpcClient({ domain, broker, ... })'],
        [() => new VrpcAgent(DOMAIN, 'a2'), 'new VrpcAgent({ domain, agent, broker, ... })']
      ]
      for (const [call, shape] of cases) {
        const started = Date.now()
        const err = await failure(async () => call())
        assert.instanceOf(err, TypeError, shape)
        assert.include(err.message, shape)
        assert.include(err.message, 'got the string')
        assert.isBelow(Date.now() - started, 100, 'no waiting for a timeout')
      }
    })

    it('an instance is named first, by a string', async () => {
      for (const call of [
        () => client.getInstance({ agent: 'a1', className: 'Kiln', instance: 'k1' }),
        () => client.delete({ instance: 'k1' }),
        () => client.getInstance()
      ]) {
        const err = await failure(call)
        assert.instanceOf(err, TypeError)
        assert.match(err.message, /The instance's name comes first and is a string/)
      }
      assert.include(
        (await failure(() => client.getInstance({ instance: 'k1' }))).message,
        'getInstance(instance, { agent, className })'
      )
    })

    it('args that are no array are refused: a string would be spread into its letters', async () => {
      const err = await failure(() =>
        client.create({ agent: 'a1', className: 'Kiln', instance: 'k2', args: 'k2' })
      )
      assert.instanceOf(err, TypeError)
      assert.include(err.message, '"args" lists the arguments in an array')
      assert.notInclude(client.getAvailableInstances({ agent: 'a1', className: 'Kiln' }), 'k2')
    })

    it('a call written right is left alone', async () => {
      assert.strictEqual(await client.callStatic({ agent: 'a1', className: 'Kiln', functionName: 'rated' }), 1300)
      assert.deepEqual(client.getAvailableInstances({ agent: 'a1', className: 'Kiln' }), ['k1'])
      assert.deepEqual(client.getAvailableAgents(), ['a1'])
      const kiln = await client.getInstance('k1')
      assert.strictEqual(await kiln.heat(900), 900)
    })
  })

  describe('an option nobody reads', () => {
    it('is named, with the one that was meant', async () => {
      warnings = []
      const other = new VrpcClient({ domain: DOMAIN, brokerUrl: broker.url, log: log() })
      assert.lengthOf(warnings, 1)
      assert.include(warnings[0], 'VrpcClient: the option "brokerUrl" is not known and has no effect')
      assert.include(warnings[0], 'did you mean "broker"?')
      // what it meant for this client
      assert.strictEqual(other._broker, 'mqtts://broker.hivemq.com:8883')
    })

    it('is named for an agent as well', () => {
      warnings = []
      const other = new VrpcAgent({ domain: DOMAIN, agent: 'a2', brokr: broker.url, log: log() })
      assert.lengthOf(warnings, 1)
      assert.include(warnings[0], 'VrpcAgent: the option "brokr" is not known')
      assert.include(warnings[0], 'did you mean "broker"?')
      assert.isOk(other)
    })

    it('is named once per function, however often it comes', async () => {
      warnings = []
      for (let i = 0; i < 3; i++) {
        await client.callStatic({ agent: 'a1', class: 'Kiln', className: 'Kiln', functionName: 'rated' })
      }
      assert.lengthOf(warnings, 1)
      assert.include(warnings[0], 'callStatic: the option "class" is not known')
      assert.include(warnings[0], 'did you mean "className"?')
    })

    it('says nothing of the options that are read', async () => {
      warnings = []
      const other = new VrpcClient({
        domain: DOMAIN,
        agent: 'a1',
        broker: broker.url,
        timeout: 500,
        bestEffort: true,
        identity: 'me',
        keepalive: 30,
        requiresSchema: false,
        nosideeffects: false,
        tls: null,
        log: log()
      })
      await other.connect()
      await other.callStatic({ className: 'Kiln', functionName: 'rated', args: [] })
      await other.getInstance('k1', { className: 'Kiln', noWait: true })
      // delete finds its instance as getInstance does: noWait fails at once
      const began = Date.now()
      const gone = await failure(() => other.delete('nowhere', { className: 'Kiln', noWait: true }))
      assert.equal(gone.message, 'Could not find instance: nowhere')
      assert.isBelow(Date.now() - began, 500)
      await other.end()
      assert.deepEqual(warnings, [])
    })
  })

  describe('a call whose time ran out', () => {
    it('says that its agent offers no such class, and which it offers', async () => {
      const err = await failure(() => client.create({ agent: 'a1', className: 'Klin', instance: 'k2' }))
      // the adapter is one for the whole process: the agent offers every
      // class any test registered
      assert.match(
        err.message,
        /^Connection to class "Klin" on agent "a1" and domain "test\.usage" timed out \(> 300 ms\): agent "a1" is online and offers no class "Klin" \(it offers: .*Kiln.*\)$/
      )
    })

    it('says that no such agent is known, and which are online', async () => {
      const err = await failure(() => client.create({ agent: 'a2', className: 'Kiln', instance: 'k2' }))
      assert.strictEqual(
        err.message,
        `Connection to class "Kiln" on agent "a2" and domain "${DOMAIN}" timed out (> 300 ms): no agent "a2" is known in domain "${DOMAIN}" (online: a1)`
      )
    })

    it('says that no agent was named', async () => {
      const err = await failure(() => client.callStatic({ className: 'Kiln', functionName: 'rated' }))
      assert.match(err.message, /timed out \(> 300 ms\): no agent was named - pass "agent" with the call/)
    })

    it('says that the class lists no such static function, and which it lists', async () => {
      const err = await failure(() =>
        client.callStatic({ agent: 'a1', className: 'Kiln', functionName: 'ratd' })
      )
      assert.strictEqual(
        err.message,
        'Function call "Kiln::ratd()" on agent "a1" timed out (> 300 ms): class "Kiln" of agent "a1" lists no static function "ratd" (it lists: rated)'
      )
    })

    it('says that a member function was called on the class', async () => {
      const err = await failure(() =>
        client.callStatic({ agent: 'a1', className: 'Kiln', functionName: 'heat', args: [1] })
      )
      assert.match(err.message, /timed out \(> 300 ms\): "heat" is a member function of class "Kiln" - call it on an instance$/)
    })

    it('says that the instance is gone', async () => {
      await client.create({ agent: 'a1', className: 'Kiln', instance: 'k2', args: ['k2'] })
      const kiln = await client.getInstance('k2', { agent: 'a1', className: 'Kiln' })
      assert.isTrue(await client.delete('k2', { agent: 'a1', className: 'Kiln' }))
      const err = await failure(() => kiln.heat(1))
      assert.strictEqual(
        err.message,
        'Function call "k2::heat()" on agent "a1" timed out (> 300 ms): agent "a1" lists no instance "k2" - it was deleted, or never existed'
      )
    })

    // A request is explained by the topic it went to. A callAll goes to
    // __callAll__ (or __callMatching__) of its class and only names a member
    // function: judged by that name, a lost answer was blamed on the caller
    // - '"heat" is a member function of class "Kiln" - call it on an
    // instance' -, and a class without the fan-out got no reason at all (#102)
    it('makes up no reason for a callAll whose answer was lost', async () => {
      const nobody = `${DOMAIN}/nobody/0123456789abcdef`
      for (const [special, instances] of [['__callAll__', undefined], ['__callMatching__', 'k*']]) {
        broker.rewrite = (topic, json) =>
          topic.endsWith(`/${special}`) ? { ...json, s: nobody } : json
        const err = await failure(() =>
          client.callAll({ agent: 'a1', className: 'Kiln', functionName: 'heat', args: [1], instances })
        )
        broker.rewrite = null
        assert.lengthOf(broker.publishedOn(`${DOMAIN}/a1/Kiln/__static__/${special}`), 1, special)
        assert.strictEqual(
          err.message,
          'Function call "Kiln::heat()" on agent "a1" timed out (> 300 ms)',
          special
        )
      }
    })

    it('says of a callAll on a class without it that the class does not offer it', async () => {
      // whatever function it names: one the class has, or none
      for (const functionName of ['rated', 'bake', 'nothing']) {
        const err = await failure(() => client.callAll({ agent: 'a1', className: 'Oven', functionName }))
        assert.strictEqual(
          err.message,
          `Function call "Oven::${functionName}()" on agent "a1" timed out (> 300 ms): class "Oven" of agent "a1" does not offer __callAll__: its class info does not list it`
        )
      }
    })

    it('gives no reason, and does not throw, where it was not told the topic', async () => {
      // an internal call, made by a consumer's tests: without the topic a
      // request went to there is nothing to judge a missing answer by
      const err = await failure(() =>
        client._handleAgentAnswer({ i: 'no-topic-1', c: 'Kiln', f: 'rated', a: [] }, 'a1')
      )
      assert.strictEqual(err.message, 'Function call "Kiln::rated()" on agent "a1" timed out (> 300 ms)')
    })

    it('says of an instance that was not found that its agent is offline', async () => {
      const elsewhere = new VrpcAgent({ domain: DOMAIN, agent: 'a3', broker: broker.url, log: log() })
      await elsewhere.serve()
      const creator = new VrpcClient({ domain: DOMAIN, broker: broker.url, timeout: 2000, log: log() })
      await creator.connect()
      await creator.create({ agent: 'a3', className: 'Kiln', instance: 'k3', args: ['k3'] })
      await until(() => client.getAvailableInstances({ agent: 'a3', className: 'Kiln' }).includes('k3'))
      await creator.end()
      await elsewhere.end()
      await until(() => client._agents.a3.status === 'offline')
      // the adapter is one for the whole process, and every agent of the
      // process serves its instances: a1 lists k3 as well, until the
      // process deletes it. What a3 left retained lists it still
      await until(() => client.getAvailableInstances({ agent: 'a1', className: 'Kiln' }).includes('k3'))
      VrpcAdapter.delete('k3')
      await until(() => !client.getAvailableInstances({ agent: 'a1', className: 'Kiln' }).includes('k3'))
      const err = await failure(() => client.getInstance('k3'))
      assert.strictEqual(
        err.message,
        'Could not find instance: k3 (> 300 ms): agent "a3" lists it and is offline'
      )
    })

    it('says no more than before when it cannot tell', async () => {
      const err = await failure(() => client.getInstance('nowhere'))
      assert.strictEqual(err.message, 'Could not find instance: nowhere (> 300 ms)')
    })
  })
})
