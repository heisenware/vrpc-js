// An ES module that registers: its stack frames name this file as a URL
// (file:///...), and every relative path below is meant from here
import { VrpcAdapter } from '../../../../index.js'
import Sluice from './Sluice.js'

export function withJsdocPath () {
  VrpcAdapter.register(Sluice, { jsdocPath: './Sluice.js' })
}

export function byPath () {
  VrpcAdapter.register('./Weir.js')
}

export function esModuleByPath () {
  VrpcAdapter.register('./Lock.mjs')
}

export function instanceWithJsdocPath () {
  VrpcAdapter.registerInstance(new Sluice(), {
    className: 'SluiceGate',
    instance: 'sluice-gate-1',
    jsdocPath: './Sluice.js'
  })
}
