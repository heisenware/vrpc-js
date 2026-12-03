'use strict'
const { expect } = require('chai')
const VrpcAdapter = require('../../vrpc/VrpcAdapter')
const VrpcBrowserAdapter = require('../../vrpc/VrpcBrowserAdapter')

/* global describe, it, before, after */

// A served function fails with whatever it throws or its promise rejects
// with: an Error mostly, but also a string, or the object some library
// rejects with. The answer carries what a person can read of it as
// `{ message, cause? }` (protocol MSG-7), whichever way the failure took
// through the adapter - and the Error a create in the agent's own process
// throws says the same.

const CLIENT = 'test.thrown/client-1/secret'
const INSTANCE = 'failing-1'

// what the classes below fail with: each test sets it
let reason

class Failing {
  throws () {
    throw reason
  }

  rejects () {
    return Promise.reject(reason)
  }
}

class Stillborn {
  constructor () {
    throw reason
  }
}

// says what is wrong through a toString() of its own
class Jam {
  toString () {
    return 'paper jam in tray 2'
  }
}

const CLASSES = [Failing, Stillborn]

const ADAPTERS = [
  ['VrpcAdapter', VrpcAdapter, Klass => VrpcAdapter.register(Klass)],
  [
    'VrpcBrowserAdapter',
    VrpcBrowserAdapter,
    Klass => VrpcBrowserAdapter.registerClass(Klass)
  ]
]

let counter = 0
const uniqueId = prefix => `${prefix}-${++counter}`
const flush = () => new Promise(resolve => setImmediate(resolve))

for (const [adapterName, Adapter, register] of ADAPTERS) {
  describe(`what a failure is answered with on ${adapterName}`, () => {
    const published = []

    before(() => {
      CLASSES.forEach(register)
      Adapter.onCallback(message => published.push(message))
      Adapter.create({ className: 'Failing', instance: INSTANCE })
    })

    // the adapters are process-wide singletons: leave them as found for
    // the specs that run after this one (they assert the class list)
    after(() => {
      for (const Klass of CLASSES) {
        for (const id of Adapter.getAvailableInstances(Klass.name)) {
          Adapter._instances.delete(id)
        }
        Adapter._functionRegistry.delete(Klass.name)
      }
    })

    // the answer to a request once it is final: the id a promise is
    // answered with is followed to the answer that settles it
    const answer = async request => {
      const json = { s: CLIENT, a: [], ...request }
      Adapter._call(json)
      if (typeof json.r !== 'string' || !json.r.startsWith('__p__')) return json
      await flush()
      return published.find(message => message.i === json.r)
    }

    // the ways a failure takes through the adapter, each to its error
    const WAYS = {
      'a function throws': async () =>
        (await answer({ c: INSTANCE, f: 'throws' })).e,
      'a promise rejects': async () =>
        (await answer({ c: INSTANCE, f: 'rejects' })).e,
      'a constructor throws': async () =>
        (await answer({
          c: 'Stillborn',
          f: '__createShared__',
          a: [uniqueId('stillborn')]
        })).e,
      'a function throws under callAll': async () =>
        (await answer({ c: 'Failing', f: '__callAll__', a: ['throws'] })).r[0].err,
      'a promise rejects under callAll': async () =>
        (await answer({ c: 'Failing', f: '__callAll__', a: ['rejects'] })).r[0].err
    }

    // the error a failure is answered with, as JSON carries it
    const answered = async (way, failure) => {
      reason = failure
      return JSON.stringify(await WAYS[way]())
    }

    // its message alone
    const messageOf = async (way, failure) =>
      JSON.parse(await answered(way, failure)).message

    for (const way of Object.keys(WAYS)) {
      describe(`when ${way}`, () => {
        it('answers an Error as ever: its message, and its cause when it has one', async () => {
          expect(await answered(way, new Error('boom'))).to.equal(
            '{"message":"boom"}'
          )
          expect(
            await answered(way, new Error('boom', { cause: { code: 7 } }))
          ).to.equal('{"message":"boom","cause":{"code":7}}')
          // what else an Error carries stays behind
          expect(
            await answered(
              way,
              Object.assign(new RangeError('too far'), { statusCode: 416 })
            )
          ).to.equal('{"message":"too far"}')
          expect(await answered(way, new Error(''))).to.equal('{"message":""}')
        })

        it('answers an object that carries a message as it does an Error', async () => {
          expect(await answered(way, { message: 'x' })).to.equal(
            '{"message":"x"}'
          )
          expect(
            await answered(way, { message: 'x', cause: 'y', statusCode: 503 })
          ).to.equal('{"message":"x","cause":"y"}')
        })

        it('answers a string with that string', async () => {
          expect(await answered(way, 'out of paper')).to.equal(
            '{"message":"out of paper"}'
          )
        })

        it('answers an object without a message with its fields, where String() has but [object Object]', async () => {
          expect(await messageOf(way, { statusCode: 503 })).to.equal(
            '{"statusCode":503}'
          )
          expect(
            await messageOf(way, { status: 404, statusText: 'Not Found', ok: false })
          ).to.equal('{"status":404,"statusText":"Not Found","ok":false}')
          // a message that says nothing is none
          expect(await messageOf(way, { message: '', statusCode: 503 })).to.equal(
            '{"message":"","statusCode":503}'
          )
          expect(
            await messageOf(way, { message: undefined, statusCode: 503 })
          ).to.equal('{"statusCode":503}')
          // a cause without a message is a field as the others are
          expect(
            await answered(way, { statusCode: 503, cause: { code: 7 } })
          ).to.equal(
            JSON.stringify({ message: '{"statusCode":503,"cause":"[Object]"}' })
          )
        })

        it('answers an object without a message as String() has it, where that says anything', async () => {
          // a toString() of its own
          expect(await messageOf(way, new Jam())).to.equal('paper jam in tray 2')
          expect(await messageOf(way, ['a', 'b'])).to.equal('a,b')
          // its kind at least
          expect(await messageOf(way, new Map())).to.equal('[object Map]')
        })

        it('answers a number, null or nothing at all as String() has it', async () => {
          expect(await messageOf(way, 404)).to.equal('404')
          expect(await messageOf(way, null)).to.equal('null')
          expect(await messageOf(way, undefined)).to.equal('undefined')
        })
      })
    }

    describe('the fields of an object without a message', () => {
      it('are read one level deep: what is nested is named, never opened', async () => {
        const failure = {
          statusCode: 500,
          body: { token: 'secret' },
          tried: ['a', 'b'],
          exception: new Error('connect ECONNREFUSED'),
          retry: undefined,
          again () {}
        }
        for (const way of Object.keys(WAYS)) {
          expect(await messageOf(way, failure), way).to.equal(
            '{"statusCode":500,"body":"[Object]","tried":"[Array]","exception":"connect ECONNREFUSED"}'
          )
        }
        expect(await messageOf('a promise rejects', [{ statusCode: 503 }, 7])).to.equal(
          '["[Object]",7]'
        )
      })

      it('are cut where they grow long: a field at 100 characters, the whole at 300', async () => {
        const long = { body: 'x'.repeat(5000), statusCode: 503 }
        const many = Object.fromEntries(
          Array.from({ length: 1000 }, (_, n) => [`field${n}`, n])
        )
        for (const way of Object.keys(WAYS)) {
          expect(await messageOf(way, long), way).to.equal(
            `{"body":"${'x'.repeat(97)}...","statusCode":503}`
          )
          const message = await messageOf(way, many)
          expect(message, way).to.have.lengthOf(300)
          expect(message.startsWith('{"field0":0,"field1":1,'), way).to.equal(true)
          expect(message.endsWith('...'), way).to.equal(true)
        }
      })

      it('never fail the answer themselves', async () => {
        const loop = { name: 'loop' }
        loop.self = loop
        const refusing = () => {
          throw new Error('refused')
        }
        const closed = new Proxy(
          {},
          {
            get: refusing,
            has: refusing,
            ownKeys: refusing,
            getPrototypeOf: refusing,
            getOwnPropertyDescriptor: refusing
          }
        )
        const failures = [
          [loop, '{"name":"loop","self":"[Object]"}'],
          [{ count: 10n }, '{"count":10}'],
          [
            {
              statusCode: 503,
              get body () {
                throw new Error('unread')
              }
            },
            '{"statusCode":503,"body":"[Unreadable]"}'
          ],
          [
            {
              get message () {
                throw new Error('unread')
              },
              statusCode: 503
            },
            '{"message":"[Unreadable]","statusCode":503}'
          ],
          [
            Object.assign(Object.create(null), { statusCode: 503 }),
            '{"statusCode":503}'
          ],
          [closed, 'The thrown value cannot be read']
        ]
        for (const way of Object.keys(WAYS)) {
          for (const [failure, message] of failures) {
            expect(await messageOf(way, failure), way).to.equal(message)
          }
        }
      })
    })

    // create() hands the object to code beside the adapter and throws where
    // a remote create is answered with an error
    describe('a create in the agent\'s own process', () => {
      const failed = (failure, options = {}) => {
        reason = failure
        try {
          Adapter.create({
            className: 'Stillborn',
            instance: uniqueId('stillborn'),
            ...options
          })
        } catch (err) {
          return err
        }
        return null
      }

      it('throws an Error with the message and the cause of what the constructor threw', () => {
        const thrown = failed(new Error('no power', { cause: { fuse: 3 } }))
        expect(thrown).to.be.an('error')
        expect(thrown.message).to.equal('no power')
        expect(thrown.cause).to.deep.equal({ fuse: 3 })
        const isolated = failed(new Error('no power'), { isIsolated: true })
        expect(isolated).to.be.an('error')
        expect(isolated.message).to.equal('no power')
      })

      it('throws an Error with the reason when the constructor threw something else', () => {
        expect(failed('out of paper').message).to.equal('out of paper')
        expect(failed({ statusCode: 503 }).message).to.equal('{"statusCode":503}')
        const carrying = failed({ message: 'x', cause: 'y' })
        expect(carrying.message).to.equal('x')
        expect(carrying.cause).to.equal('y')
      })

      it('says so when the class is not registered', () => {
        let thrown = null
        try {
          Adapter.create({ className: 'Nowhere' })
        } catch (err) {
          thrown = err
        }
        expect(thrown).to.be.an('error')
        expect(thrown.message).to.equal('"Nowhere" is not a registered class')
      })
    })
  })
}
