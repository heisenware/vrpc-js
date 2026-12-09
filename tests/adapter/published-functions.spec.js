'use strict'

const { expect } = require('chai')
const Adapter = require('../../vrpc/VrpcAdapter')
const BrowserAdapter = require('../../vrpc/VrpcBrowserAdapter')
const { Oven } = require('./fixtures/TestPublished')

/* global describe, it, afterEach */

// What a class publishes is its registration's to say: `include` names the
// functions an agent offers, `exclude` the ones it keeps. A name stands for
// the static and the member function alike, `@nosideeffects` for every
// function the class declares free of side effects, `@create` for making
// instances by request and `@delete` for deleting them. The fan-outs reach
// the member functions a list publishes and need no name. What a list
// leaves out is not there: not in the class info, not in its meta data, and
// not for a request. A call inside the process is no request.

const call = json => JSON.parse(Adapter.call(JSON.stringify(json)))
const browserCall = json => JSON.parse(BrowserAdapter.call(JSON.stringify(json)))
const sender = 'test/published/conn'
const docs = './fixtures/TestPublished.js'

const PROTOCOL = [
  '__callAll__',
  '__callMatching__',
  '__createIsolated__',
  '__createShared__',
  '__delete__'
]
const FAN_OUTS = ['__callAll__', '__callMatching__']
const CREATES = ['__createIsolated__', '__createShared__']
const EMITTER = ['addListener', 'off', 'on', 'once', 'removeAllListeners', 'removeListener']
const sorted = names => [...names].sort()

const info = (className, adapter = Adapter) => ({
  member: sorted(adapter._getMemberFunctionsArray(className)),
  static: sorted(adapter._getStaticFunctionsArray(className)),
  meta: adapter._getMetaData(className)
})

describe('a class registered with the list of functions it publishes', () => {
  afterEach(() => {
    for (const adapter of [Adapter, BrowserAdapter]) {
      for (const id of ['oven1', 'oven2', 'kiln1']) adapter._instances.delete(id)
      for (const name of ['Oven', 'Kiln']) adapter._functionRegistry.delete(name)
    }
  })

  it('publishes the whole class without a list, as before', () => {
    Adapter.register(Oven, { jsdocPath: docs })
    const oven = info('Oven')
    expect(oven.member).to.deep.equal(
      sorted([...EMITTER, 'configure', 'heat', 'limit', 'state', 'temperature'])
    )
    expect(oven.static).to.deep.equal(sorted([...PROTOCOL, 'models', 'reset', 'state']))
    expect(oven.meta).to.include.keys('__createShared__', 'configure', 'reset')
  })

  describe('include', () => {
    it('publishes the listed functions and nothing else', () => {
      Adapter.register(Oven, { jsdocPath: docs, include: ['heat', 'models'] })
      expect(info('Oven').member).to.deep.equal(['heat'])
      // and the fan-outs, which reach what is listed and need no name
      expect(info('Oven').static).to.deep.equal([...FAN_OUTS, 'models'])
    })

    it('has no fan-out where it publishes no member function', () => {
      Adapter.register(Oven, { jsdocPath: docs, include: ['models'] })
      expect(info('Oven').member).to.deep.equal([])
      expect(info('Oven').static).to.deep.equal(['models'])
      Adapter.register(Oven, { jsdocPath: docs, include: [] })
      expect(info('Oven').static).to.deep.equal([])
    })

    it('takes a name for the static and the member function alike', () => {
      Adapter.register(Oven, { jsdocPath: docs, include: ['state'] })
      expect(info('Oven').member).to.deep.equal(['state'])
      expect(info('Oven').static).to.deep.equal([...FAN_OUTS, 'state'])
    })

    it("takes @nosideeffects for every function the class declares so, an EventEmitter's included", () => {
      Adapter.register(Oven, { jsdocPath: docs, include: ['@nosideeffects', 'heat'] })
      expect(info('Oven').member).to.deep.equal(
        sorted([...EMITTER, 'heat', 'limit', 'temperature'])
      )
      expect(info('Oven').static).to.deep.equal([...FAN_OUTS, 'models'])
    })

    it('takes into @nosideeffects what the registration declares, too', () => {
      Adapter.register(Oven, {
        include: ['@nosideeffects'],
        meta: { state: { nosideeffects: true }, on: { nosideeffects: false } }
      })
      // no documentation read: the emitter's functions, but the withdrawn
      // one, and the declared name
      expect(info('Oven').member).to.deep.equal(
        sorted([...EMITTER.filter(f => f !== 'on'), 'state'])
      )
      expect(info('Oven').static).to.deep.equal([...FAN_OUTS, 'state'])
    })

    it("never takes @nosideeffects for one of the protocol's own functions, whatever is declared", () => {
      const meta = {
        temperature: { nosideeffects: true },
        __delete__: { nosideeffects: true },
        __createShared__: { nosideeffects: true }
      }
      Adapter.register(Oven, { include: ['@nosideeffects'], meta })
      expect(info('Oven').member).to.deep.equal(sorted([...EMITTER, 'temperature']))
      expect(info('Oven').static).to.deep.equal(FAN_OUTS)
      // nor does it keep one: by its own name alone
      Adapter.register(Oven, { exclude: ['@nosideeffects'], meta })
      expect(info('Oven').static).to.include.members(['__delete__', '__createShared__'])
    })

    it('takes @create for making instances by request, and @delete for deleting them', () => {
      Adapter.register(Oven, { jsdocPath: docs, include: ['heat', '@create'] })
      expect(info('Oven').static).to.deep.equal(sorted([...FAN_OUTS, ...CREATES]))
      Adapter.register(Oven, { jsdocPath: docs, include: ['heat', '@delete'] })
      expect(info('Oven').static).to.deep.equal(sorted([...FAN_OUTS, '__delete__']))
      Adapter.register(Oven, { jsdocPath: docs, include: ['heat', '@create', '@delete'] })
      expect(info('Oven').static).to.deep.equal(sorted([...FAN_OUTS, ...CREATES, '__delete__']))
    })

    it('takes @createShared and @createIsolated for the one kind of create alone', () => {
      Adapter.register(Oven, { jsdocPath: docs, include: ['heat', '@createIsolated'] })
      expect(info('Oven').static).to.deep.equal([...FAN_OUTS, '__createIsolated__'])
      const shared = call({ c: 'Oven', f: '__createShared__', a: ['oven2'], i: 's', s: sender })
      expect(shared.e.message).to.equal('Could not find function: __createShared__')
      expect(Adapter._instances.has('oven2')).to.equal(false)
      const own = call({ c: 'Oven', f: '__createIsolated__', a: ['oven2'], i: 'i', s: sender })
      expect(own.r).to.equal('oven2')
      expect(Adapter._instances.get('oven2').isIsolated).to.equal(true)
      Adapter.delete('oven2')
      Adapter.register(Oven, { jsdocPath: docs, include: ['heat', '@createShared'] })
      expect(info('Oven').static).to.deep.equal([...FAN_OUTS, '__createShared__'])
      const refused = call({ c: 'Oven', f: '__createIsolated__', a: ['oven2'], i: 'i', s: sender })
      expect(refused.e.message).to.equal('Could not find function: __createIsolated__')
      // the two together are @create
      Adapter.register(Oven, {
        jsdocPath: docs,
        include: ['heat', '@createShared', '@createIsolated']
      })
      expect(info('Oven').static).to.deep.equal(sorted([...FAN_OUTS, ...CREATES]))
    })

    it("takes the protocol's own names as well, each for itself", () => {
      Adapter.register(Oven, {
        jsdocPath: docs,
        include: ['heat', '__createIsolated__', '__callAll__']
      })
      expect(info('Oven').static).to.deep.equal(sorted([...FAN_OUTS, '__createIsolated__']))
      // a fan-out that is named is published, whatever else is
      Adapter.register(Oven, { jsdocPath: docs, include: ['models', '__callAll__'] })
      expect(info('Oven').static).to.deep.equal(['__callAll__', 'models'])
    })

    it('answers a request for what it leaves out as for a function the class does not have', () => {
      Adapter.register(Oven, { jsdocPath: docs, include: ['heat', 'temperature'] })
      Adapter.create({ className: 'Oven', instance: 'oven1' })
      const unknown = call({ c: 'oven1', f: 'bake', a: [], i: '1', s: sender })
      const left = call({ c: 'oven1', f: 'configure', a: [500], i: '2', s: sender })
      expect(left).to.not.have.property('r')
      expect(left.e.message).to.equal(unknown.e.message.replace('bake', 'configure'))
      const reset = call({ c: 'Oven', f: 'reset', a: [], i: '3', s: sender })
      expect(reset).to.not.have.property('r')
      expect(reset.e.message).to.equal(unknown.e.message.replace('bake', 'reset'))
      // nothing ran: the limit stands
      expect(call({ c: 'oven1', f: 'heat', a: [400], i: '4', s: sender }).r).to.equal(300)
    })

    it('reaches nothing it leaves out through a fan-out', () => {
      Adapter.register(Oven, { jsdocPath: docs, include: ['heat', 'temperature'] })
      Adapter.create({ className: 'Oven', instance: 'oven1' })
      for (const [f, a] of [
        ['__callAll__', ['configure', 500]],
        ['__callMatching__', ['oven*', 'configure', 500]]
      ]) {
        const answer = call({ c: 'Oven', f, a, i: f, s: sender })
        expect(answer.e.message, f).to.equal('Could not find function: configure')
        expect(answer, f).to.not.have.property('r')
      }
      // the limit stands, and a listed function fans out
      expect(call({ c: 'oven1', f: 'heat', a: [400], i: 'h', s: sender }).r).to.equal(300)
      const fanned = call({ c: 'Oven', f: '__callAll__', a: ['heat', 250], i: 'a', s: sender })
      expect(fanned).to.not.have.property('e')
      expect(call({ c: 'oven1', f: 'temperature', a: [], i: 't', s: sender }).r).to.equal(250)
    })

    it('refuses a fan-out the class does not publish', () => {
      // no member function listed: nothing to fan out to
      Adapter.register(Oven, { jsdocPath: docs, include: ['models'] })
      Adapter.create({ className: 'Oven', instance: 'oven1' })
      for (const [f, a] of [
        ['__callAll__', ['heat', 250]],
        ['__callMatching__', ['oven*', 'heat', 250]]
      ]) {
        const answer = call({ c: 'Oven', f, a, i: f, s: sender })
        expect(answer.e.message, f).to.equal(`Could not find function: ${f}`)
      }
      expect(Adapter.getInstance('oven1').temperature()).to.equal(20)
    })

    it('makes and deletes no instance for a request without @create and @delete, and both inside the process', () => {
      Adapter.register(Oven, { jsdocPath: docs, include: ['heat'] })
      for (const f of ['__createShared__', '__createIsolated__']) {
        const answer = call({ c: 'Oven', f, a: ['oven2'], i: f, s: sender })
        expect(answer.e, f).to.be.an('object')
        expect(answer, f).to.not.have.property('r')
        expect(Adapter._instances.has('oven2'), f).to.equal(false)
      }
      // a call inside the process is no request
      const oven = Adapter.create({ className: 'Oven', instance: 'oven1' })
      expect(oven).to.be.an.instanceof(Oven)
      const gone = call({ c: 'Oven', f: '__delete__', a: ['oven1'], i: 'd', s: sender })
      expect(gone.e).to.be.an('object')
      expect(Adapter._instances.has('oven1')).to.equal(true)
      expect(Adapter.delete('oven1')).to.equal(true)
      expect(Adapter._instances.has('oven1')).to.equal(false)
    })

    it('makes and deletes an instance for a request with @create and @delete', () => {
      Adapter.register(Oven, { jsdocPath: docs, include: ['heat', '@create', '@delete'] })
      for (const f of CREATES) {
        const made = call({ c: 'Oven', f, a: ['oven2'], i: 'c', s: sender })
        expect(made.r, f).to.equal('oven2')
        const gone = call({ c: 'Oven', f: '__delete__', a: ['oven2'], i: 'd', s: sender })
        expect(gone, f).to.not.have.property('e')
        expect(Adapter._instances.has('oven2'), f).to.equal(false)
      }
    })

    it('makes with @create alone what only this program deletes', () => {
      Adapter.register(Oven, { jsdocPath: docs, include: ['heat', '@create'] })
      const made = call({ c: 'Oven', f: '__createShared__', a: ['oven2'], i: 'c', s: sender })
      expect(made.r).to.equal('oven2')
      const gone = call({ c: 'Oven', f: '__delete__', a: ['oven2'], i: 'd', s: sender })
      expect(gone.e.message).to.equal('Could not find function: __delete__')
      expect(Adapter._instances.has('oven2')).to.equal(true)
      expect(Adapter.delete('oven2')).to.equal(true)
    })

    it("keeps the documentation of what it leaves out inside, the constructor's too", () => {
      Adapter.register(Oven, { jsdocPath: docs, include: ['heat'] })
      expect(Object.keys(info('Oven').meta)).to.deep.equal(['heat'])
      Adapter.register(Oven, { jsdocPath: docs, include: ['heat', '@create'] })
      expect(sorted(Object.keys(info('Oven').meta))).to.deep.equal(['__createShared__', 'heat'])
    })

    it("publishes the constructor's documentation while a request can construct at all", () => {
      // it travels as __createShared__, whichever of the two creates is listed
      Adapter.register(Oven, { jsdocPath: docs, include: ['heat', '__createIsolated__'] })
      expect(info('Oven').static).to.deep.equal([...FAN_OUTS, '__createIsolated__'])
      expect(sorted(Object.keys(info('Oven').meta))).to.deep.equal(['__createShared__', 'heat'])
      Adapter.register(Oven, { jsdocPath: docs, exclude: ['__createShared__'] })
      expect(info('Oven').static).to.not.include('__createShared__')
      expect(info('Oven').meta).to.include.keys('__createShared__')
      Adapter.register(Oven, {
        jsdocPath: docs,
        exclude: ['__createShared__', '__createIsolated__']
      })
      expect(info('Oven').meta).to.not.have.any.keys('__createShared__')
    })

    it('leaves the subscription protocol alone, which is no function of a class', () => {
      Adapter.register(Oven, { jsdocPath: docs, include: ['heat'] })
      Adapter.create({ className: 'Oven', instance: 'oven1' })
      const listed = call({ c: 'oven1', f: '__registrations__', a: [], i: 'r', s: sender })
      expect(listed).to.not.have.property('e')
      expect(listed.r).to.deep.equal([])
    })
  })

  describe('exclude', () => {
    it('publishes all but the listed functions', () => {
      Adapter.register(Oven, { jsdocPath: docs, exclude: ['configure', 'reset', '@delete'] })
      const oven = info('Oven')
      expect(oven.member).to.deep.equal(
        sorted([...EMITTER, 'heat', 'limit', 'state', 'temperature'])
      )
      expect(oven.static).to.deep.equal(
        sorted([...PROTOCOL.filter(f => f !== '__delete__'), 'models', 'state'])
      )
      expect(oven.meta).to.not.have.any.keys('configure', 'reset')
    })

    it('takes a name for the static and the member function alike, and @nosideeffects', () => {
      Adapter.register(Oven, { jsdocPath: docs, exclude: ['state', '@nosideeffects'] })
      expect(info('Oven').member).to.deep.equal(['configure', 'heat'])
      expect(info('Oven').static).to.deep.equal(sorted([...PROTOCOL, 'reset']))
    })

    it('serves isolated instances only without @createShared', () => {
      Adapter.register(Oven, { jsdocPath: docs, exclude: ['@createShared'] })
      expect(info('Oven').static).to.deep.equal(
        sorted([...PROTOCOL.filter(f => f !== '__createShared__'), 'models', 'reset', 'state'])
      )
      // a client can construct: the constructor's documentation is there
      expect(info('Oven').meta).to.include.keys('__createShared__')
      const shared = call({ c: 'Oven', f: '__createShared__', a: ['oven2'], i: 's', s: sender })
      expect(shared.e.message).to.equal('Could not find function: __createShared__')
      expect(Adapter._instances.has('oven2')).to.equal(false)
      const own = call({ c: 'Oven', f: '__createIsolated__', a: ['oven2'], i: 'i', s: sender })
      expect(own.r).to.equal('oven2')
      const gone = call({ c: 'Oven', f: '__delete__', a: ['oven2'], i: 'd', s: sender })
      expect(gone.r).to.equal(true)
      // and the other way round
      Adapter.register(Oven, { jsdocPath: docs, exclude: ['@createIsolated'] })
      expect(info('Oven').static).to.include('__createShared__')
      expect(info('Oven').static).to.not.include('__createIsolated__')
    })

    it("takes @create and @delete, and the protocol's own names each for itself", () => {
      Adapter.register(Oven, { jsdocPath: docs, exclude: ['@create', '@delete'] })
      expect(info('Oven').static).to.deep.equal(sorted([...FAN_OUTS, 'models', 'reset', 'state']))
      expect(info('Oven').meta).to.not.have.any.keys('__createShared__')
      Adapter.register(Oven, {
        jsdocPath: docs,
        exclude: ['__createShared__', '__callAll__', '__callMatching__']
      })
      expect(info('Oven').static).to.deep.equal(
        sorted(['__createIsolated__', '__delete__', 'models', 'reset', 'state'])
      )
    })

    it('answers a request for what it leaves out as for a function the class does not have', () => {
      Adapter.register(Oven, { jsdocPath: docs, exclude: ['configure', '@delete'] })
      const made = call({ c: 'Oven', f: '__createShared__', a: ['oven2'], i: 'c', s: sender })
      expect(made.r).to.equal('oven2')
      expect(call({ c: 'oven2', f: 'configure', a: [500], i: '1', s: sender }).e).to.be.an('object')
      for (const [f, a] of [
        ['__callAll__', ['configure', 500]],
        ['__callMatching__', ['oven*', 'configure', 500]],
        ['__delete__', ['oven2']]
      ]) {
        expect(call({ c: 'Oven', f, a, i: f, s: sender }).e, f).to.be.an('object')
      }
      expect(Adapter._instances.has('oven2')).to.equal(true)
      expect(call({ c: 'oven2', f: 'heat', a: [400], i: '2', s: sender }).r).to.equal(300)
    })
  })

  describe('a list that cannot be meant', () => {
    it('fails the registration on a name the class does not have', () => {
      expect(() => Adapter.register(Oven, { jsdocPath: docs, include: ['heet'] })).to.throw(/heet/)
      expect(() => Adapter.register(Oven, { jsdocPath: docs, exclude: ['bake'] })).to.throw(/bake/)
      // a name the class keeps inside is none it has to publish
      expect(() => Adapter.register(Oven, { jsdocPath: docs, include: ['emit'] })).to.throw(/emit/)
      // and nothing stands for anything but what is said to
      expect(() => Adapter.register(Oven, { jsdocPath: docs, include: ['@all'] })).to.throw(/@all/)
      expect(Adapter._functionRegistry.has('Oven')).to.equal(false)
    })

    it('fails the registration when both lists are given', () => {
      expect(() =>
        Adapter.register(Oven, { jsdocPath: docs, include: ['heat'], exclude: ['configure'] })
      ).to.throw(/include.*exclude/)
      expect(Adapter._functionRegistry.has('Oven')).to.equal(false)
    })

    it('fails the registration on what is no list of names', () => {
      for (const list of ['heat', [42], {}]) {
        expect(() => Adapter.register(Oven, { include: list }), JSON.stringify(list)).to.throw(/include/)
        expect(() => Adapter.register(Oven, { exclude: list }), JSON.stringify(list)).to.throw(/exclude/)
      }
      expect(Adapter._functionRegistry.has('Oven')).to.equal(false)
    })
  })

  describe('a registered instance', () => {
    it('publishes by the same lists', () => {
      Adapter.registerInstance(new Oven(), {
        className: 'Kiln',
        instance: 'kiln1',
        jsdocPath: docs,
        include: ['@nosideeffects', 'heat']
      })
      expect(info('Kiln').member).to.deep.equal(
        sorted([...EMITTER, 'heat', 'limit', 'temperature'])
      )
      expect(info('Kiln').meta).to.not.have.any.keys('configure', 'state')
      expect(call({ c: 'kiln1', f: 'configure', a: [500], i: 'c', s: sender }).e).to.be.an('object')
      expect(call({ c: 'kiln1', f: 'heat', a: [100], i: 'h', s: sender }).r).to.equal(100)
    })

    it('excludes by them as well', () => {
      Adapter.registerInstance(new Oven(), {
        className: 'Kiln',
        instance: 'kiln1',
        exclude: ['configure']
      })
      expect(info('Kiln').member).to.deep.equal(
        sorted([...EMITTER, 'heat', 'limit', 'state', 'temperature'])
      )
    })

    it('joins a registered class by the list the class stands on, or by none', () => {
      const register = (instance, options) =>
        Adapter.registerInstance(new Oven(), { className: 'Kiln', instance, ...options })
      register('kiln1', { include: ['heat'] })
      // a list that says otherwise would be read by nobody: it fails
      expect(() => register('oven1', { include: ['heat', 'configure'] })).to.throw(/other functions/)
      expect(() => register('oven1', { exclude: ['configure'] })).to.throw(/other functions/)
      expect(Adapter._instances.has('oven1')).to.equal(false)
      register('oven1', { include: ['heat'] })
      register('oven2')
      expect(info('Kiln').member).to.deep.equal(['heat'])
      expect(call({ c: 'oven2', f: 'configure', a: [500], i: 'c', s: sender }).e).to.be.an('object')
      expect(call({ c: 'oven2', f: 'heat', a: [100], i: 'h', s: sender }).r).to.equal(100)
    })

    it('is not made or deleted by a request, has no fan-out, and fails as a class does', () => {
      const register = options =>
        Adapter.registerInstance(new Oven(), { className: 'Kiln', instance: 'kiln1', ...options })
      expect(() => register({ include: ['heat', '@create'] })).to.throw(/@create.*no request makes or deletes/)
      expect(() => register({ exclude: ['@delete'] })).to.throw(/@delete.*no request makes or deletes/)
      expect(() => register({ include: ['heat', '@createIsolated'] })).to.throw(/@createIsolated/)
      expect(() => register({ exclude: ['@createShared'] })).to.throw(/@createShared/)
      expect(() => register({ include: ['__delete__'] })).to.throw(/__delete__/)
      expect(() => register({ include: ['heet'] })).to.throw(/heet/)
      expect(() => register({ include: ['heat'], exclude: ['configure'] })).to.throw(/include.*exclude/)
      expect(Adapter._instances.has('kiln1')).to.equal(false)
      expect(Adapter._functionRegistry.has('Kiln')).to.equal(false)
      register({ include: ['heat'] })
      expect(info('Kiln').static).to.deep.equal([])
    })
  })

  describe('the browser adapter', () => {
    it('publishes a class by the same lists', () => {
      BrowserAdapter.registerClass(Oven, {
        include: ['@nosideeffects', 'heat', '@create'],
        meta: { temperature: { nosideeffects: true } }
      })
      const oven = info('Oven', BrowserAdapter)
      expect(oven.member).to.deep.equal(sorted([...EMITTER, 'heat', 'temperature']))
      expect(oven.static).to.deep.equal(sorted([...FAN_OUTS, ...CREATES]))
      BrowserAdapter.registerClass(Oven, { include: ['models'] })
      expect(info('Oven', BrowserAdapter).static).to.deep.equal(['models'])
      BrowserAdapter.registerClass(Oven, { include: ['heat', '@createIsolated', '@delete'] })
      expect(info('Oven', BrowserAdapter).static).to.deep.equal(
        sorted([...FAN_OUTS, '__createIsolated__', '__delete__'])
      )
      BrowserAdapter.registerClass(Oven, { exclude: ['configure', 'state', '@delete'] })
      const rest = info('Oven', BrowserAdapter)
      expect(rest.member).to.deep.equal(sorted([...EMITTER, 'heat', 'limit', 'temperature']))
      expect(rest.static).to.deep.equal(
        sorted([...PROTOCOL.filter(f => f !== '__delete__'), 'models', 'reset'])
      )
    })

    it('answers a request for what a list leaves out as for a function the class does not have', () => {
      BrowserAdapter.registerClass(Oven, { include: ['heat'] })
      for (const f of ['__createShared__', '__createIsolated__']) {
        const answer = browserCall({ c: 'Oven', f, a: ['oven2'], i: f, s: sender })
        expect(answer.e, f).to.be.an('object')
        expect(BrowserAdapter._instances.has('oven2'), f).to.equal(false)
      }
      BrowserAdapter.create({ className: 'Oven', instance: 'oven1' })
      expect(browserCall({ c: 'oven1', f: 'configure', a: [500], i: '1', s: sender }).e).to.be.an('object')
      const fanned = browserCall({ c: 'Oven', f: '__callAll__', a: ['configure', 500], i: '2', s: sender })
      expect(fanned.e).to.be.an('object')
      const gone = browserCall({ c: 'Oven', f: '__delete__', a: ['oven1'], i: '3', s: sender })
      expect(gone.e).to.be.an('object')
      expect(BrowserAdapter._instances.has('oven1')).to.equal(true)
      expect(browserCall({ c: 'oven1', f: 'heat', a: [400], i: '4', s: sender }).r).to.equal(300)
    })

    it('publishes a registered instance by the same lists', () => {
      BrowserAdapter.registerInstance(new Oven(), {
        className: 'Kiln',
        instance: 'kiln1',
        include: ['heat']
      })
      expect(info('Kiln', BrowserAdapter).member).to.deep.equal(['heat'])
    })

    it('fails the registration on a list that cannot be meant', () => {
      expect(() => BrowserAdapter.registerClass(Oven, { include: ['heet'] })).to.throw(/heet/)
      expect(() =>
        BrowserAdapter.registerClass(Oven, { include: ['heat'], exclude: ['configure'] })
      ).to.throw(/include.*exclude/)
      expect(() => BrowserAdapter.registerClass(Oven, { exclude: 'heat' })).to.throw(/exclude/)
      expect(() =>
        BrowserAdapter.registerInstance(new Oven(), {
          className: 'Kiln',
          instance: 'kiln1',
          include: ['heat', '@create']
        })
      ).to.throw(/@create/)
      expect(BrowserAdapter._functionRegistry.has('Oven')).to.equal(false)
    })
  })
})
