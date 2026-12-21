// What the declarations promise, checked by the compiler: this file must
// compile as it stands (`npm run test:types`). Every `@ts-expect-error`
// marks a mistake the types catch - it fails the build once they no longer
// do. Nothing here runs.
//
// The project targets ES2020 on purpose, without the library that knows
// `Symbol.dispose`: the declarations bring it along.

import {
  VrpcAdapter,
  VrpcAgent,
  VrpcClient,
  VrpcPersistor,
  VrpcNative,
  nosideeffects,
  type AnsweredError,
  type Registration,
  type Remote
} from '../../index'

// ---- a class as an agent offers it

interface Reading { room: string, celsius: number }

class Thermostat {
  private reading: Reading | undefined
  private handlers = new Set<(reading: Reading) => void>()

  constructor (private room: string) {}

  setTarget (celsius: number): number {
    return celsius
  }

  async calibrate (): Promise<{ offset: number }> {
    return { offset: 0 }
  }

  // an event function: named on<Name>, returns a registration
  onReading (handler: (reading: Reading) => void): Registration {
    this.handlers.add(handler)
    return {
      [Symbol.dispose]: () => { this.handlers.delete(handler) },
      greet: greeting => { if (this.reading !== undefined) greeting(this.reading) }
    }
  }

  // a registration that answers a value, released asynchronously
  async onAlarm (handler: (level: number) => void, above: number): Promise<Registration<string>> {
    return {
      value: `alarm-${above}`,
      [Symbol.asyncDispose]: async () => {},
      ended: new Promise<string>(() => {})
    }
  }

  _internal (): void {}

  private secret (): string { return this.room }

  [Symbol.dispose] (): void {}

  static rated (): number { return 30 }
}

// a registration needs a dispose
// @ts-expect-error
const noDispose: Registration = { greet: () => {} }

// ---- the agent

VrpcAdapter.register(Thermostat)
VrpcAdapter.register(Thermostat, { jsdocPath: './Thermostat.ts', onlyPublic: true })
VrpcAdapter.register('./Thermostat')
// the list of functions a class publishes, or the one it keeps
VrpcAdapter.register(Thermostat, { include: ['@nosideeffects', 'setTarget', '@create'] })
VrpcAdapter.register(Thermostat, { exclude: ['@delete', '@createShared'] })
VrpcAdapter.register(Thermostat, { include: ['setTarget', '@createIsolated'] })
VrpcAdapter.registerClass(Thermostat, { include: ['setTarget'] })
VrpcAdapter.registerInstance(new Thermostat('hall'), { className: 'Probe', instance: 'probe1', include: ['setTarget'] })
// @ts-expect-error a list is a list of names
VrpcAdapter.register(Thermostat, { include: 'setTarget' })
// @ts-expect-error an option nobody reads
VrpcAdapter.register(Thermostat, { jsdoc: './Thermostat.ts' })
VrpcAdapter.on('register', ({ className }) => { className.toUpperCase() })
VrpcAdapter.on('instanceNew', ({ className, instance, isIsolated, owner }) => {
  const told: [string, string, boolean, string | undefined] = [className, instance, isIsolated, owner]
  told.length
})
VrpcAdapter.on('instanceGone', ({ instance }) => { instance.toUpperCase() })
VrpcAdapter.on('disposeFailed', ({ className, instance, error }) => {
  const text: string = `${className}/${instance}: ${error.message}`
  return text
})
const real: Thermostat = VrpcAdapter.getInstance<Thermostat>('kitchen')
const names: string[] = VrpcAdapter.getAvailableInstances('Thermostat')

const agent = new VrpcAgent({ domain: 'd', agent: 'house', broker: 'mqtt://localhost:1883', presenceWindow: 0 })
// @ts-expect-error a misspelt option
const typo = new VrpcAgent({ domain: 'd', brokerUrl: 'mqtt://localhost:1883' })
agent.on('clientGone', (connectionId, { clientId }) => {
  const a: string = connectionId
  const b: string | undefined = clientId
  return [a, b]
})
// @ts-expect-error clientGone names a connection id first, a string
agent.on('clientGone', (connectionId: number) => connectionId)
const local: Thermostat = agent.create<Thermostat>({ className: 'Thermostat', instance: 'hall', args: ['hall'] })

// ---- the client

// @ts-expect-error a client needs a domain
const noDomain = new VrpcClient({ broker: 'mqtt://localhost:1883' })
// @ts-expect-error the options are one object
const positional = new VrpcClient('d')
const client = new VrpcClient({ domain: 'd', agent: 'house', broker: 'mqtt://localhost:1883', timeout: 5000 })

async function use (): Promise<void> {
  await client.connect()
  await client.connect({ keepTrying: true })

  const kitchen = await client.create<Thermostat>({
    className: 'Thermostat',
    instance: 'kitchen',
    args: ['kitchen']
  })

  // a function answers a promise of what it returns on the agent
  const target: number = await kitchen.setTarget(21)
  const { offset } = await kitchen.calibrate()
  const n: number = offset + target
  // @ts-expect-error setTarget takes a number
  await kitchen.setTarget('warm')
  // @ts-expect-error and answers one
  const wrong: string = await kitchen.setTarget(21)
  // @ts-expect-error no such function
  await kitchen.setTemperature(21)
  // @ts-expect-error a name beginning with an underscore is not published
  await kitchen._internal()
  // @ts-expect-error nor is what TypeScript keeps private
  await kitchen.secret()

  // an event function takes its handler and answers true, or its value
  const onReading = (reading: Reading): void => { console.log(reading.celsius) }
  const subscribed: true = await kitchen.onReading(onReading)
  const alarm: string = await kitchen.onAlarm(level => console.log(level), 28)
  // @ts-expect-error the handler gets a reading, not a number
  await kitchen.onReading((reading: number) => reading)
  await client.unsubscribe(onReading)
  await client.unsubscribe('__e__some-id', { instance: 'kitchen' })

  // what every proxy carries
  const id: string = kitchen.vrpcInstanceId
  await kitchen.vrpcOn('monitor', 'address', onReading)

  // without a type argument a proxy has any function
  const loose = await client.getInstance('kitchen', { agent: 'house', className: 'Thermostat' })
  const anything: number = await loose.whatever(1, 2, 3)
  const looseId: string = loose.vrpcInstanceId

  // the arguments are one object
  // @ts-expect-error
  await client.create('Thermostat', 'kitchen')
  // @ts-expect-error
  await client.callStatic('Thermostat', 'rated')
  // @ts-expect-error
  client.getAvailableInstances('Thermostat', 'house')
  // @ts-expect-error an instance is named first
  await client.getInstance({ instance: 'kitchen' })
  // @ts-expect-error args is an array
  await client.create({ className: 'Thermostat', args: 'kitchen' })
  // @ts-expect-error a misspelt option
  await client.create({ class: 'Thermostat' })

  const rated = await client.callStatic<number>({ className: 'Thermostat', functionName: 'rated' })
  const sum: number = rated + 1
  const all = await client.callAll<number>({ className: 'Thermostat', functionName: 'setTarget', args: [20], instances: 'k*' })
  for (const { id, val, err } of all) console.log(id, val === undefined ? err?.message : val + 1)

  // listings answer at once
  const agents: string[] = client.getAvailableAgents()
  const instances: string[] = client.getAvailableInstances({ className: 'Thermostat' })
  // @ts-expect-error no promise
  client.getAvailableAgents().then(() => {})

  // what the client tells
  client.on('agent', ({ agent, status }) => console.log(agent, status === 'online'))
  client.on('lost', (id, reason, { agent, functionName }) => console.log(id, reason, agent, functionName))
  client.on('instanceNew', (added, { className }) => console.log(added.length, className))
  client.on('classGone', ({ agent, className }) => console.log(agent, className))
  client.on('agentGone', ({ domain, agent }) => console.log(domain, agent))
  // @ts-expect-error an agent that is gone has no status left
  client.on('agentGone', ({ status }) => status)
  client.on('close', () => console.log('closed'))
  client.on('end', () => console.log('ended'))
  // @ts-expect-error an agent's status is online or offline
  client.on('agent', ({ status }) => status === 'away')
  // any other event of an emitter
  client.on('custom', (...args: unknown[]) => args)

  // an error its agent answered says so in vrpc
  try {
    await kitchen.setTarget(99)
  } catch (err) {
    const answered = err as AnsweredError
    if (answered.vrpc) console.log(answered.vrpc.agent, answered.vrpc.message)
  }

  // a client shared by many listeners raises the limit of its emitter; it
  // is an emitter of Node's with all that one has
  client.setMaxListeners(client.getMaxListeners() + 10)
  client.prependListener('agent', ({ agent }) => console.log(agent))
  client.prependOnceListener('connect', () => {})
  const heard: number = client.listeners('agent').length + client.rawListeners('lost').length
  const eventNames: Array<string | symbol> = client.eventNames()
  agent.setMaxListeners(0)
  // @ts-expect-error a known event takes its own listener, prepended or not
  client.prependListener('agent', (info: number) => info)
  // one the client does not know fails at once, as with getInstance
  await client.delete('pantry', { agent: 'house', noWait: true })
  const deleted: boolean = await client.delete('kitchen', { agent: 'house' })
  await client.end()
  console.log(n, wrong, subscribed, alarm, id, anything, looseId, sum, agents, instances, deleted, heard, eventNames)
}

// a proxy of a class that extends an emitter: `on` answers a promise
declare class Emitting {
  on (event: string, listener: (...args: any[]) => void): this
  emit (event: string, ...args: any[]): boolean
  read (): number
}
declare const emitting: Remote<Emitting>
const listening: Promise<boolean> = emitting.on('data', () => {})
// @ts-expect-error emit is never published
emitting.emit('data')

// ---- the rest

async function rest (): Promise<void> {
  const persistor = new VrpcPersistor({ agentInstance: agent, dir: '/var/lib/agent' })
  const { restored, quarantined } = await persistor.restore()
  console.log(restored.length, quarantined.map(q => q.error))
  const native = new VrpcNative({})
  console.log(native.getAvailableClasses().length)
  const free: boolean = nosideeffects({ meta: { read: { nosideeffects: true } } }, 'read')
  await agent.serve()
  await agent.end({ unregister: true })
  console.log(free, real, names, local, noDispose, typo, noDomain, positional, listening)
}

export { use, rest }
