'use strict'

const mqtt = require('mqtt')
const { expect } = require('chai')
const RoutingBroker = require('./routingBroker')
const { VrpcAdapter, VrpcAgent, VrpcClient } = require('../../index')
const VrpcBrowserAdapter = require('../../vrpc/VrpcBrowserAdapter')
const VrpcBrowserAgent = require('../../vrpc/VrpcBrowserAgent')

/* global describe, it, before, after */

// What changes while an agent serves (#96), checked on the wire with a raw
// MQTT client against both agents: a class registered after serve() is
// offered at once, an instance this program makes or deletes is announced
// like one a request made, a class info goes out once for all that happens
// in one go, and a class changes as the same code only.

const DOMAIN = 'test.serving'
const quiet = { debug () {}, info () {}, warn () {}, error () {} }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function until (condition, timeout = 4000) {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeout) throw new Error('condition not met in time')
    await sleep(10)
  }
}

const AGENTS = [
  [
    'VrpcAgent',
    VrpcAgent,
    VrpcAdapter,
    (Klass, options) => VrpcAdapter.register(Klass, options)
  ],
  [
    'VrpcBrowserAgent',
    VrpcBrowserAgent,
    VrpcBrowserAdapter,
    (Klass, options) => VrpcBrowserAdapter.registerClass(Klass, options)
  ]
]

for (const [name, Agent, Adapter, register] of AGENTS) {
  describe(`${name}, while it serves`, function () {
    this.timeout(15000)
    const AGENT = name === 'VrpcAgent' ? 'node' : 'browser'
    const AGENT_ID = `serving-${AGENT}`
    const BASE = `${DOMAIN}/${AGENT}`
    const S = `${DOMAIN}/raw-${AGENT}/secret`
    const inbox = []
    let broker
    let agent
    let raw
    let connects = 0
    let counter = 0
    const unique = prefix => `${prefix}-${AGENT}-${++counter}`

    // classes of this agent alone: both adapters live in one process
    const named = (Klass, className) => {
      Object.defineProperty(Klass, 'name', { value: className })
      return Klass
    }
    const Early = named(class { ping () { return 'early' } }, `Early${AGENT}`)
    const Late = named(
      class {
        ping () { return 'late' }

        onTick (handler) {
          this._tick = handler
          return { [Symbol.dispose]: () => { this._tick = null } }
        }

        tick (value) {
          if (this._tick) this._tick(value)
        }

        static who () { return 'Late' }

        static when () { return 'now' }
      },
      `Late${AGENT}`
    )
    const Bench = `Bench${AGENT}`

    // the class info the broker retains of a class, or null
    const classInfo = className => {
      const hits = broker
        .publishedOn(`${BASE}/${className}/__classInfo__`)
        .filter(m => m.payload.length > 0)
      return hits.length === 0 ? null : JSON.parse(hits[hits.length - 1].payload.toString())
    }
    // how often a class info of a class went out
    const announced = (className, info = '__classInfo__') =>
      broker.publishedOn(`${BASE}/${className}/${info}`).length
    const subscriptions = () => broker.subscriptionsOf(AGENT_ID)

    const answerTo = async (i, wait = 1000) => {
      const start = Date.now()
      while (Date.now() - start < wait) {
        const hit = inbox.find(m => m.json && m.json.i === i)
        if (hit) return hit.json
        await sleep(5)
      }
      return null
    }
    const request = (topic, body = {}, { wait } = {}) => {
      const i = unique('req')
      raw.publish(`${BASE}/${topic}`, JSON.stringify({ i, s: S, v: 4, ...body }))
      return answerTo(i, wait)
    }

    before(async () => {
      register(Early)
      broker = await new RoutingBroker().start()
      agent = new Agent({
        domain: DOMAIN,
        agent: AGENT,
        broker: broker.url,
        log: quiet,
        mqttClientId: AGENT_ID
      })
      agent.on('connect', () => { connects += 1 })
      await agent.serve()
      raw = mqtt.connect(broker.url, { clientId: `raw-${AGENT}`, reconnectPeriod: 0 })
      await new Promise(resolve => raw.on('connect', resolve))
      raw.on('message', (topic, payload) => {
        let json = null
        try {
          json = JSON.parse(payload.toString())
        } catch (err) {}
        inbox.push({ topic, json })
      })
      await new Promise((resolve, reject) =>
        raw.subscribe(`${S}/#`, err => (err ? reject(err) : resolve()))
      )
    })

    after(async () => {
      raw.end(true)
      await agent.end()
      await broker.stop()
      for (const [id, { className }] of Array.from(Adapter._instances)) {
        if ([Early.name, Late.name, Bench].includes(className)) Adapter._instances.delete(id)
      }
      for (const className of [Early.name, Late.name, Bench]) {
        Adapter._functionRegistry.delete(className)
      }
    })

    describe('a class registered after serve()', () => {
      it('is offered at once: its request topics subscribed, its class info published', async () => {
        expect(classInfo(Late.name)).to.equal(null)
        register(Late)
        await until(() => classInfo(Late.name) !== null)
        const info = classInfo(Late.name)
        expect(info.memberFunctions).to.include.members(['ping', 'onTick', 'tick'])
        expect(info.staticFunctions).to.include.members(['who', 'when', '__createShared__'])
        expect(info.instances).to.deep.equal([])
        for (const func of info.staticFunctions) {
          expect(subscriptions(), func).to.include(`${BASE}/${Late.name}/__static__/${func}`)
        }
        // served, not only listed - and by the connection that stood
        expect((await request(`${Late.name}/__static__/who`)).r).to.equal('Late')
        const made = await request(`${Late.name}/__static__/__createShared__`, { a: ['late1'] })
        expect(made.r).to.equal('late1')
        expect((await request(`${Late.name}/late1/ping`)).r).to.equal('late')
        expect(connects).to.equal(1)
      })

      it('lists what registerInstance brings, class and instance', async () => {
        Adapter.registerInstance(new Early(), { className: Bench, instance: 'bench1' })
        await until(() => classInfo(Bench) !== null)
        expect(classInfo(Bench).instances).to.deep.equal(['bench1'])
        expect(classInfo(Bench).memberFunctions).to.deep.equal(['ping'])
        expect((await request(`${Bench}/bench1/ping`)).r).to.equal('early')
        // a second one joins the class
        Adapter.registerInstance(new Early(), { className: Bench, instance: 'bench2' })
        await until(() => classInfo(Bench).instances.length === 2)
        expect((await request(`${Bench}/bench2/ping`)).r).to.equal('early')
      })
    })

    describe('an instance this program makes or deletes', () => {
      it('is announced like one a request made (INST-5)', async () => {
        Adapter.create({ className: Early.name, instance: 'early1' })
        await until(() => (classInfo(Early.name).instances || []).includes('early1'))
        expect(subscriptions()).to.include(`${BASE}/${Early.name}/early1/+`)
        expect((await request(`${Early.name}/early1/ping`)).r).to.equal('early')
      })

      it('leaves the bus when this program deletes it (INST-6)', async () => {
        expect(Adapter.delete('early1')).to.equal(true)
        await until(() => !classInfo(Early.name).instances.includes('early1'))
        expect(subscriptions()).to.not.include(`${BASE}/${Early.name}/early1/+`)
        // no request topic outlived it: nobody answers
        expect(await request(`${Early.name}/early1/ping`, {}, { wait: 200 })).to.equal(null)
      })

      it('is listed before a request that made it is answered', async () => {
        const before = broker.published.length
        const made = await request(`${Early.name}/__static__/__createShared__`, { a: ['early2'] })
        expect(made.r).to.equal('early2')
        const since = broker.published.slice(before).map(m => m.topic)
        const listed = since.indexOf(`${BASE}/${Early.name}/__classInfo__`)
        const answered = since.findIndex(topic => topic === S)
        expect(listed).to.be.at.least(0)
        expect(listed).to.be.below(answered)
        const gone = await request(`${Early.name}/__static__/__delete__`, { a: ['early2'] })
        expect(gone.r).to.equal(true)
      })

      it('announces its class once for all that happens in one go', async () => {
        await sleep(50)
        const before = announced(Early.name)
        for (let n = 0; n < 20; n++) {
          Adapter.create({ className: Early.name, instance: `many${n}` })
        }
        await until(() => classInfo(Early.name).instances.length === 20)
        await sleep(50)
        expect(announced(Early.name) - before).to.equal(1)
        for (let n = 0; n < 20; n++) {
          expect(subscriptions()).to.include(`${BASE}/${Early.name}/many${n}/+`)
        }
        const then = announced(Early.name)
        for (let n = 0; n < 20; n++) Adapter.delete(`many${n}`)
        await until(() => classInfo(Early.name).instances.length === 0)
        await sleep(50)
        expect(announced(Early.name) - then).to.equal(1)
      })

      it('announces its class once for a batch, however long it waits in between', async () => {
        await sleep(50)
        const before = announced(Early.name)
        const result = await agent.batch(async () => {
          for (let n = 0; n < 5; n++) {
            Adapter.create({ className: Early.name, instance: `batch${n}` })
            await sleep(20)
          }
          Adapter.delete('batch0')
          await sleep(20)
          // held back so far
          expect(announced(Early.name) - before).to.equal(0)
          return 'done'
        })
        expect(result).to.equal('done')
        await until(() => announced(Early.name) - before === 1)
        expect(classInfo(Early.name).instances).to.have.members([
          'batch1', 'batch2', 'batch3', 'batch4'
        ])
        // what it made is served meanwhile, and a batch that fails lets go
        expect((await request(`${Early.name}/batch1/ping`)).r).to.equal('early')
        expect(() =>
          agent.batch(() => {
            Adapter.delete('batch1')
            throw new Error('halfway')
          })
        ).to.throw('halfway')
        await until(() => !classInfo(Early.name).instances.includes('batch1'))
        for (const id of ['batch2', 'batch3', 'batch4']) Adapter.delete(id)
        await until(() => classInfo(Early.name).instances.length === 0)
      })
    })

    describe('a class registered again', () => {
      it('publishes what its options say now, and serves no function that left', async () => {
        register(Late, { exclude: ['who'] })
        await until(() => !classInfo(Late.name).staticFunctions.includes('who'))
        expect(classInfo(Late.name).staticFunctions).to.include('when')
        // the instance it has stays
        expect(classInfo(Late.name).instances).to.deep.equal(['late1'])
        expect((await request(`${Late.name}/late1/ping`)).r).to.equal('late')
        await until(() => !subscriptions().includes(`${BASE}/${Late.name}/__static__/who`))
        expect(await request(`${Late.name}/__static__/who`, {}, { wait: 200 })).to.equal(null)
        expect((await request(`${Late.name}/__static__/when`)).r).to.equal('now')
        // and back
        register(Late)
        await until(() => classInfo(Late.name).staticFunctions.includes('who'))
        expect((await request(`${Late.name}/__static__/who`)).r).to.equal('Late')
        expect(connects).to.equal(1)
      })

      it('ends the subscriptions on a function that left, and tells them (EV-18)', async () => {
        const eventId = `__e__${S}/${unique('ev')}`
        const declared = await request(`${Late.name}/late1/onTick`, { a: [eventId] })
        expect(declared.e).to.equal(undefined)
        const real = Adapter.getInstance('late1')
        real.tick(1)
        await until(() => inbox.some(m => m.json && m.json.i === eventId && m.json.a))
        register(Late, { exclude: ['onTick'] })
        await until(() => inbox.some(m => m.json && m.json.i === eventId && m.json.end))
        const { end } = inbox.find(m => m.json && m.json.i === eventId && m.json.end).json
        expect(end).to.deep.equal({ reason: 'no longer offered', by: 'agent', context: 'late1' })
        // released: the source no longer calls anybody
        expect(real._tick).to.equal(null)
        const events = inbox.filter(m => m.json && m.json.i === eventId && m.json.a).length
        real.tick(2)
        await sleep(100)
        expect(inbox.filter(m => m.json && m.json.i === eventId && m.json.a).length).to.equal(events)
        const refused = await request(`${Late.name}/late1/onTick`, { a: [eventId] })
        expect(refused.e.message).to.equal('Could not find function: onTick')
        register(Late)
        await until(() => classInfo(Late.name).memberFunctions.includes('onTick'))
      })

      it('is refused as other code while the class has instances, and nothing changes', async () => {
        const Other = named(class { pong () { return 'other' } }, Late.name)
        const before = announced(Late.name)
        expect(() => register(Other)).to.throw(
          `Cannot register class "${Late.name}" again with other code while it has instances (late1): delete them first`
        )
        await sleep(50)
        expect(announced(Late.name)).to.equal(before)
        expect((await request(`${Late.name}/late1/ping`)).r).to.equal('late')
      })

      it('is taken as other code once its instances are deleted', async () => {
        const Other = named(
          class {
            pong () { return 'other' }

            static what () { return 'Other' }
          },
          Late.name
        )
        Adapter.delete('late1')
        register(Other)
        await until(() => classInfo(Late.name).memberFunctions.includes('pong'))
        const info = classInfo(Late.name)
        expect(info.memberFunctions).to.deep.equal(['pong'])
        expect(info.staticFunctions).to.include('what')
        expect(info.staticFunctions).to.not.include.members(['who', 'when'])
        expect(info.instances).to.deep.equal([])
        expect((await request(`${Late.name}/__static__/what`)).r).to.equal('Other')
        await until(() => !subscriptions().includes(`${BASE}/${Late.name}/__static__/who`))
        expect(await request(`${Late.name}/__static__/who`, {}, { wait: 200 })).to.equal(null)
        const made = await request(`${Late.name}/__static__/__createShared__`, { a: ['late2'] })
        expect(made.r).to.equal('late2')
        expect((await request(`${Late.name}/late2/pong`)).r).to.equal('other')
        expect(connects).to.equal(1)
      })
    })

    describe('without a connection', () => {
      it('announces nothing, and all of it with the next connect', async () => {
        const Away = named(class { ping () { return 'away' } }, `Away${AGENT}`)
        broker.cut(AGENT_ID)
        await until(() => !agent._client.connected)
        const before = broker.published.length
        register(Away)
        Adapter.create({ className: Away.name, instance: 'away1' })
        Adapter.create({ className: Early.name, instance: 'early3' })
        await sleep(50)
        expect(broker.published.slice(before).filter(m => m.from === AGENT_ID)).to.deep.equal([])
        await until(() => connects === 2, 10000)
        await until(() => classInfo(Away.name) !== null)
        expect(classInfo(Away.name).instances).to.deep.equal(['away1'])
        expect(classInfo(Early.name).instances).to.include('early3')
        expect((await request(`${Away.name}/away1/ping`)).r).to.equal('away')
        expect((await request(`${Early.name}/early3/ping`)).r).to.equal('early')
        Adapter.delete('away1')
        Adapter.delete('early3')
        Adapter._functionRegistry.delete(Away.name)
      })
    })
  })
}

describe('a client that was connected before', function () {
  this.timeout(15000)
  const DOMAIN = 'test.serving.client'
  class Hall {
    seats () { return 40 }
  }
  class Stage {
    constructor (name) { this._name = name }

    name () { return this._name }

    static rows () { return 12 }
  }
  let broker
  let agent
  let client
  let connects = 0
  const events = []
  const classes = () => Object.keys(client.getSystemInformation().a1.classes)
  const instances = className =>
    client.getAvailableInstances({ agent: 'a1', className })

  before(async () => {
    VrpcAdapter.register(Hall)
    broker = await new RoutingBroker().start()
    agent = new VrpcAgent({ domain: DOMAIN, agent: 'a1', broker: broker.url, log: quiet })
    agent.on('connect', () => { connects += 1 })
    await agent.serve()
    client = new VrpcClient({ domain: DOMAIN, broker: broker.url, timeout: 400, log: quiet })
    client.on('error', () => {})
    for (const event of ['instanceNew', 'instanceGone']) {
      client.on(event, (names, { className }) => events.push([event, className, names]))
    }
    await client.connect()
    await until(() => classes().includes('Hall'))
  })

  after(async () => {
    await client.end()
    await agent.end()
    await broker.stop()
    for (const id of ['s1', 's2', 's3']) VrpcAdapter._instances.delete(id)
    for (const className of ['Hall', 'Stage']) VrpcAdapter._functionRegistry.delete(className)
  })

  it('sees a class registered after serve() and calls it, and the agent never connected anew', async () => {
    expect(classes()).to.not.include('Stage')
    VrpcAdapter.register(Stage)
    await until(() => classes().includes('Stage'))
    expect(
      await client.callStatic({ agent: 'a1', className: 'Stage', functionName: 'rows' })
    ).to.equal(12)
    const stage = await client.create({ agent: 'a1', className: 'Stage', instance: 's1', args: ['main'] })
    expect(await stage.name()).to.equal('main')
    expect(connects).to.equal(1)
  })

  it('learns of the instances the agent makes and deletes in its own program', async () => {
    events.length = 0
    VrpcAdapter.create({ className: 'Stage', instance: 's2', args: ['side'] })
    await until(() => instances('Stage').includes('s2'))
    const stage = await client.getInstance('s2', { agent: 'a1', className: 'Stage' })
    expect(await stage.name()).to.equal('side')
    VrpcAdapter.delete('s2')
    await until(() => !instances('Stage').includes('s2'))
    expect(events).to.deep.equal([
      ['instanceNew', 'Stage', ['s2']],
      ['instanceGone', 'Stage', ['s2']]
    ])
    // nobody listens for it any more: the call says why it got no answer
    let failed
    try {
      await stage.name()
    } catch (err) {
      failed = err
    }
    expect(failed.message).to.include('agent "a1" lists no instance "s2"')
  })

  it('hears nothing of an instance a create listener refused, but why', async () => {
    const refuse = ({ className, instance }) => {
      if (className !== 'Stage') return
      VrpcAdapter.delete(instance)
      throw new Error('Stage is full')
    }
    VrpcAdapter.on('create', refuse)
    events.length = 0
    const before = broker.publishedOn(`${DOMAIN}/a1/Stage/__classInfo__`).length
    let failed
    try {
      await client.create({ agent: 'a1', className: 'Stage', instance: 's3' })
    } catch (err) {
      failed = err
    } finally {
      VrpcAdapter.off('create', refuse)
    }
    expect(failed.message).to.include('Stage is full')
    await sleep(100)
    expect(events).to.deep.equal([])
    expect(broker.publishedOn(`${DOMAIN}/a1/Stage/__classInfo__`).length).to.equal(before)
    expect(broker.subscriptionsOf(agent._mqttClientId)).to.not.include(`${DOMAIN}/a1/Stage/s3/+`)
  })
})
