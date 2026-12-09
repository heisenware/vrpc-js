'use strict'

const { expect } = require('chai')
const Adapter = require('../../vrpc/VrpcAdapter')
const BrowserAdapter = require('../../vrpc/VrpcBrowserAdapter')

/* global describe, it, beforeEach, afterEach */

// What an adapter tells whoever serves it (#96): a class that was
// registered, an instance that is there, an instance that is gone - by
// whichever door it happened, once, and only what stays. A class that has
// instances is registered again as the code it is.

const ADAPTERS = [
  ['VrpcAdapter', Adapter, (Klass, options) => Adapter.register(Klass, options)],
  [
    'VrpcBrowserAdapter',
    BrowserAdapter,
    (Klass, options) => BrowserAdapter.registerClass(Klass, options)
  ]
]

for (const [name, adapter, register] of ADAPTERS) {
  describe(`what ${name} tells of`, () => {
    const sender = 'test/told/conn'
    const call = json => JSON.parse(adapter.call(JSON.stringify(json)))
    const named = (Klass, className) => {
      Object.defineProperty(Klass, 'name', { value: className })
      return Klass
    }
    const Lamp = named(
      class {
        glow () { return true }

        static count () { return 1 }
      },
      `Lamp${name}`
    )
    const Shade = `Shade${name}`
    let told
    const listeners = {}

    beforeEach(() => {
      told = []
      for (const event of ['register', 'instanceNew', 'instanceGone']) {
        listeners[event] = info => told.push([event, info])
        adapter.on(event, listeners[event])
      }
    })

    afterEach(() => {
      for (const [event, listener] of Object.entries(listeners)) adapter.off(event, listener)
      for (const [id, { className }] of Array.from(adapter._instances)) {
        if ([Lamp.name, Shade].includes(className)) adapter._instances.delete(id)
      }
      for (const className of [Lamp.name, Shade]) adapter._functionRegistry.delete(className)
    })

    it('a class that is registered, and registered again', () => {
      register(Lamp)
      register(Lamp, { exclude: ['count'] })
      expect(told).to.deep.equal([
        ['register', { className: Lamp.name }],
        ['register', { className: Lamp.name }]
      ])
    })

    it('an instance this program makes and deletes', () => {
      register(Lamp)
      told = []
      adapter.create({ className: Lamp.name, instance: 'lamp1' })
      adapter.create({ className: Lamp.name, instance: 'lamp2', isIsolated: true })
      expect(adapter.delete('lamp1')).to.equal(true)
      expect(adapter.delete(adapter.getInstance('lamp2'))).to.equal(true)
      expect(told).to.deep.equal([
        ['instanceNew', { instance: 'lamp1', className: Lamp.name, isIsolated: false, owner: undefined }],
        ['instanceNew', { instance: 'lamp2', className: Lamp.name, isIsolated: true, owner: undefined }],
        ['instanceGone', { instance: 'lamp1', className: Lamp.name, isIsolated: false, owner: undefined }],
        ['instanceGone', { instance: 'lamp2', className: Lamp.name, isIsolated: true, owner: undefined }]
      ])
    })

    it('an instance a request makes and deletes, with its owner', () => {
      register(Lamp)
      told = []
      const c = Lamp.name
      expect(call({ c, f: '__createShared__', a: ['lamp1'], i: '1', s: sender }).r).to.equal('lamp1')
      expect(call({ c, f: '__createIsolated__', a: ['lamp2'], i: '2', s: sender }).r).to.equal('lamp2')
      // a create of a name that exists makes nothing, and tells nothing
      expect(call({ c, f: '__createShared__', a: ['lamp1'], i: '3', s: sender }).r).to.equal('lamp1')
      expect(call({ c, f: '__delete__', a: ['lamp1'], i: '4', s: sender }).r).to.equal(true)
      expect(call({ c, f: '__delete__', a: ['lamp2'], i: '5', s: sender }).r).to.equal(true)
      expect(call({ c, f: '__delete__', a: ['lamp2'], i: '6', s: sender }).r).to.equal(false)
      expect(told.map(([event, info]) => [event, info.instance, info.isIsolated, info.owner])).to.deep.equal([
        ['instanceNew', 'lamp1', false, undefined],
        ['instanceNew', 'lamp2', true, sender],
        ['instanceGone', 'lamp1', false, undefined],
        ['instanceGone', 'lamp2', true, sender]
      ])
    })

    it('nothing of an instance a create listener refused', () => {
      register(Lamp)
      told = []
      const refuse = ({ instance }) => {
        adapter.delete(instance)
        throw new Error('not here')
      }
      adapter.on('create', refuse)
      try {
        const answer = call({ c: Lamp.name, f: '__createShared__', a: ['lamp1'], i: '1', s: sender })
        expect(answer.e.message).to.equal('not here')
        expect(() => adapter.create({ className: Lamp.name, instance: 'lamp2' })).to.throw('not here')
      } finally {
        adapter.off('create', refuse)
      }
      expect(adapter._instances.has('lamp1')).to.equal(false)
      expect(told).to.deep.equal([])
    })

    it('a registered instance, and the class its name brings along', () => {
      const lamp = new Lamp()
      adapter.registerInstance(lamp, { className: Shade, instance: 'shade1' })
      adapter.registerInstance(new Lamp(), { className: Shade, instance: 'shade2' })
      // the same name again is the same instance to the bus
      adapter.registerInstance(new Lamp(), { className: Shade, instance: 'shade1' })
      expect(told.map(([event, info]) => [event, info.className, info.instance])).to.deep.equal([
        ['register', Shade, undefined],
        ['instanceNew', Shade, 'shade1'],
        ['instanceNew', Shade, 'shade2']
      ])
      told = []
      // a name that moves to another class leaves the one it had
      register(Lamp)
      adapter.registerInstance(lamp, { className: Lamp.name, instance: 'shade2' })
      expect(told.map(([event, info]) => [event, info.className, info.instance])).to.deep.equal([
        ['register', Lamp.name, undefined],
        ['instanceGone', Shade, 'shade2'],
        ['instanceNew', Lamp.name, 'shade2']
      ])
    })

    describe('a class that has instances', () => {
      it('is registered again as the code it is, with other options', () => {
        register(Lamp)
        adapter.create({ className: Lamp.name, instance: 'lamp1' })
        register(Lamp, { include: ['glow'] })
        expect(adapter._getStaticFunctionsArray(Lamp.name)).to.not.include('count')
        expect(adapter._instances.has('lamp1')).to.equal(true)
      })

      it('refuses other code under its name, and stays as it is', () => {
        register(Lamp)
        for (let n = 1; n <= 7; n++) adapter.create({ className: Lamp.name, instance: `lamp${n}` })
        const Other = named(class { dim () {} }, Lamp.name)
        told = []
        expect(() => register(Other)).to.throw(
          `Cannot register class "${Lamp.name}" again with other code while it has instances (lamp1, lamp2, lamp3, lamp4, lamp5, ...): delete them first`
        )
        expect(told).to.deep.equal([])
        expect(adapter._getMemberFunctionsArray(Lamp.name)).to.deep.equal(['glow'])
        expect(adapter._functionRegistry.get(Lamp.name).Klass).to.equal(Lamp)
        // isolated ones count as well
        for (let n = 1; n <= 7; n++) adapter.delete(`lamp${n}`)
        adapter.create({ className: Lamp.name, instance: 'own', isIsolated: true })
        expect(() => register(Other)).to.throw(/other code while it has instances \(own\)/)
      })

      it('takes other code once they are deleted', () => {
        register(Lamp)
        adapter.create({ className: Lamp.name, instance: 'lamp1' })
        adapter.delete('lamp1')
        const Other = named(class { dim () {} }, Lamp.name)
        register(Other)
        expect(adapter._getMemberFunctionsArray(Lamp.name)).to.deep.equal(['dim'])
      })

      it('takes the class of a name that only instances were registered under', () => {
        adapter.registerInstance(new Lamp(), { className: Lamp.name, instance: 'lamp1' })
        register(Lamp)
        expect(adapter._getStaticFunctionsArray(Lamp.name)).to.include('count')
        expect(adapter._instances.has('lamp1')).to.equal(true)
      })
    })
  })
}
