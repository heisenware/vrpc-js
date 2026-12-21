// Type declarations of vrpc, written by hand to say what the JSDoc of the
// sources says - and what JSDoc cannot: what a proxy looks like, given the
// class it stands for.
//
// `Symbol.dispose` and `Symbol.asyncDispose` belong to a library TypeScript
// includes only for newer targets; a class that releases what it runs, or
// an event function that returns a registration, needs them whatever the
// project targets.
/// <reference lib="esnext.disposable" />

// ---------------------------------------------------------------- basics

/** A logger: `console` is one. */
export interface Logger {
  debug (...args: any[]): void
  info (...args: any[]): void
  warn (...args: any[]): void
  error (...args: any[]): void
}

/**
 * TLS settings for a secure broker. Without them the broker's certificate
 * is not verified; with `ca` the broker must present a chain the given
 * certificates anchor.
 */
export interface TlsOptions {
  ca?: string | Uint8Array | Array<string | Uint8Array>
  rejectUnauthorized?: boolean
}

// Node's EventEmitter as the classes below are one, with the events each of
// them emits (no dependency on Node's own types: a browser project has
// none). All of it: a function left out here is one a program cannot call
// without the compiler refusing it.
// any name but those of the events listed: a known event takes its own
// listener and nothing else
type OtherEvent<Events, E> = E extends keyof Events ? never : E

interface Emitter<Events> {
  on<E extends keyof Events> (event: E, listener: Events[E]): this
  on<E extends string | symbol> (event: OtherEvent<Events, E>, listener: (...args: any[]) => void): this
  once<E extends keyof Events> (event: E, listener: Events[E]): this
  once<E extends string | symbol> (event: OtherEvent<Events, E>, listener: (...args: any[]) => void): this
  off<E extends keyof Events> (event: E, listener: Events[E]): this
  off<E extends string | symbol> (event: OtherEvent<Events, E>, listener: (...args: any[]) => void): this
  addListener<E extends keyof Events> (event: E, listener: Events[E]): this
  addListener<E extends string | symbol> (event: OtherEvent<Events, E>, listener: (...args: any[]) => void): this
  removeListener<E extends keyof Events> (event: E, listener: Events[E]): this
  removeListener<E extends string | symbol> (event: OtherEvent<Events, E>, listener: (...args: any[]) => void): this
  prependListener<E extends keyof Events> (event: E, listener: Events[E]): this
  prependListener<E extends string | symbol> (event: OtherEvent<Events, E>, listener: (...args: any[]) => void): this
  prependOnceListener<E extends keyof Events> (event: E, listener: Events[E]): this
  prependOnceListener<E extends string | symbol> (event: OtherEvent<Events, E>, listener: (...args: any[]) => void): this
  removeAllListeners (event?: string | symbol): this
  emit (event: string | symbol, ...args: any[]): boolean
  listenerCount (event: string | symbol): number
  listeners (event: string | symbol): Function[]
  rawListeners (event: string | symbol): Function[]
  eventNames (): Array<string | symbol>
  setMaxListeners (n: number): this
  getMaxListeners (): number
}

// ------------------------------------------------------- event functions

/**
 * What an event function returns: an object that undoes exactly this call.
 * The agent calls the function once, however many clients subscribe, and
 * releases the registration when the last one leaves.
 *
 * ```ts
 * onReading (handler: (reading: number) => void): Registration {
 *   this.emitter.on('reading', handler)
 *   return {
 *     [Symbol.dispose]: () => this.emitter.off('reading', handler),
 *     greet: greeting => { if (this.reading !== undefined) greeting(this.reading) }
 *   }
 * }
 * ```
 *
 * A client takes a function for an event function when its name is `on`
 * followed by a capital letter (`onReading`) - the safe choice -, or when
 * the class info declares `@returns {Registration}` in its JSDoc and the
 * client reads meta data. TypeScript's return type alone tells a client
 * nothing: it is gone once the code is compiled.
 *
 * @typeParam V What the subscribing call answers instead of `true`
 */
export type Registration<V = true> = (
  | { [Symbol.dispose] (): void }
  | { [Symbol.asyncDispose] (): PromiseLike<void> }
) & {
  /**
   * Greets one new subscriber: called once for every subscriber, the first
   * included, with one handler per handler of the event function, each
   * reaching the newcomer alone.
   */
  greet? (...handlers: Array<(...args: any[]) => void>): void | PromiseLike<void>
  /**
   * Settles when the source ends the registration by itself: fulfilled
   * (with the reason, if a string) when it ended, rejected when it failed.
   */
  ended?: PromiseLike<unknown>
  /** What the subscribing call answers instead of `true`. */
  value?: V
}

// ----------------------------------------------------------------- proxies

/** What every proxy carries besides the functions of its instance. */
export interface VrpcProxy {
  /** The id of the client's identity, the same for all its connections */
  readonly vrpcClientId: string
  /** The id of the connection the proxy belongs to */
  readonly vrpcConnectionId: string
  /** The name of the instance the proxy stands for */
  readonly vrpcInstanceId: string
  readonly vrpcProxyId: string
  /**
   * Calls a function as an event function, whatever its name: the handlers
   * among `args` are subscribed, not called once.
   */
  vrpcOn (functionName: string, ...args: any[]): Promise<any>
  /** Withdraws what `vrpcOn` subscribed for that function. */
  vrpcOff (functionName: string): Promise<any>
}

// what Node's EventEmitter has and an agent never publishes
type EmitterInternals =
  | 'emit' | 'eventNames' | 'getMaxListeners' | 'setMaxListeners'
  | 'listenerCount' | 'listeners' | 'rawListeners'
  | 'prependListener' | 'prependOnceListener'

type EmitterFunctions = 'on' | 'addListener' | 'once' | 'off' | 'removeListener'

// what a call answers: a registration answers `true` or its value, an
// emitter (`return this`) answers `true`, anything else itself
type Answer<R> =
  [Awaited<R>] extends [{ [Symbol.dispose] (): void } | { [Symbol.asyncDispose] (): PromiseLike<void> }]
    ? ([Awaited<R>] extends [{ value?: infer V }]
        ? (unknown extends V ? true : Exclude<V, undefined>)
        : true)
    : Awaited<R>

type PublishedKeys<T> = {
  [K in keyof T]: K extends string
    ? K extends `_${string}` | 'constructor' | EmitterInternals
      ? never
      : T[K] extends (...args: any[]) => any ? K : never
    : never
}[keyof T]

type AnyProxy = VrpcProxy & { [functionName: string]: any }

/**
 * A proxy to an instance of `T` on an agent: every function the agent
 * publishes - the public functions of the class, none whose name begins
 * with `_` - with the arguments it takes there, answering a promise of what
 * it returns there. An event function answers `true`, or its
 * registration's `value`.
 *
 * ```ts
 * const kitchen = await client.create<Thermostat>({ agent, className: 'Thermostat', instance: 'kitchen' })
 * const target: number = await kitchen.setTarget(21)
 * ```
 *
 * The type is the caller's word: nothing checks at run time that the agent
 * serves that class. Share the class, or an interface of it, between the
 * program that offers it and the one that uses it. Without a type argument
 * a proxy has any function, answering `Promise<any>`.
 */
export type Remote<T> = 0 extends (1 & T)
  ? AnyProxy
  : {
      [K in PublishedKeys<T>]: K extends EmitterFunctions
        ? (event: string, listener: (...args: any[]) => void) => Promise<boolean>
        : K extends 'removeAllListeners'
          ? (event: string) => Promise<boolean>
          : T[K] extends (...args: infer A) => infer R
            ? (...args: A) => Promise<Answer<R>>
            : never
    } & VrpcProxy

// ------------------------------------------------------------- class info

/** What a class says about one of its functions (from its JSDoc). */
export interface FunctionMeta {
  description?: string
  params?: ParamMeta[]
  ret?: { description?: string, type?: string } | null
  /** Calling it changes nothing another caller could observe */
  nosideeffects?: boolean
  /** On its way out: what to use instead, or `true` */
  deprecated?: string | true
  [key: string]: any
}

export interface ParamMeta {
  name: string
  optional?: boolean
  description?: string
  type?: string
  defaultValue?: any
  /** The signature of a function-typed parameter (`@callback`) */
  callback?: { name: string, description?: string, params: ParamMeta[] }
}

/** Meta data per function name; the constructor's under `__createShared__`. */
export type MetaData = Record<string, FunctionMeta>

export interface ClassInfo {
  className: string
  instances: string[]
  memberFunctions: string[]
  staticFunctions: string[]
  /** Published when a client asks for it (`requiresSchema`) */
  meta?: MetaData
}

export interface SystemInformation {
  [agent: string]: {
    status: 'online' | 'offline'
    hostname: string
    version: string
    /** The agent's protocol version */
    v?: number
    classes: Record<string, ClassInfo>
  }
}

// ------------------------------------------------------------------ client

export interface VrpcClientOptions {
  /** The domain: agents and clients of one domain see each other */
  domain: string
  /** The agent a call addresses when it names none (default: none, `'*'`) */
  agent?: string
  /**
   * Broker url, `<scheme>://<host>:<port>`. Default: the public test broker
   * `mqtts://broker.hivemq.com:8883` - anybody can read what travels there.
   */
  broker?: string
  /** Access token (travels as the MQTT password) */
  token?: string
  /** MQTT username */
  username?: string
  /** MQTT password (if no token is given) */
  password?: string
  /** Milliseconds to wait for an answer (default 12000) */
  timeout?: number
  /** Default `console`, without debug */
  log?: Logger
  /** `true` (default): QoS 0, nothing is kept while offline; `false`: QoS 1 */
  bestEffort?: boolean
  mqttClientId?: string
  /** Names this client: part of its client id (default: random per client) */
  identity?: string
  /** MQTT keepalive in seconds (default 30) */
  keepalive?: number
  /** Ask agents for the meta data of their classes (default false) */
  requiresSchema?: boolean
  /**
   * The client only observes: it sends no request for a function its class
   * does not declare free of side effects. Implies `requiresSchema`.
   */
  nosideeffects?: boolean
  tls?: TlsOptions | null
}

export interface CreateOptions {
  /** Default: the client's default agent */
  agent?: string
  className: string
  /** The instance's name (default: a generated id) */
  instance?: string
  /** The constructor's arguments */
  args?: any[]
  /** Keep the proxy and hand it out again for this instance (default false) */
  cacheProxy?: boolean
  /** Visible to this connection only, and deleted when it goes (default false) */
  isIsolated?: boolean
}

export interface InstanceOptions {
  agent?: string
  className?: string
}

export interface GetInstanceOptions extends InstanceOptions {
  /** Fail at once when the instance is not known, instead of waiting for it */
  noWait?: boolean
}

export interface CallStaticOptions {
  agent?: string
  className: string
  functionName: string
  args?: any[]
}

export interface CallAllOptions {
  /** An agent, a name pattern (`edge-*`) or a list of agents */
  agent?: string | string[]
  className: string
  functionName: string
  args?: any[]
  /** The instances to call: a name pattern, or a list of names and patterns (default: all) */
  instances?: string | string[]
}

/** One instance's answer to a `callAll`. */
export interface CallAllEntry<R = any> {
  /** The instance (absent when an agent failed as a whole and lists none) */
  id?: string
  val?: R
  err?: { message: string, cause?: any }
  /** Present when the call addressed several agents */
  agent?: string
}

/** A callback, or what stands for one: an emitter and the event it emits. */
export type Subscriber = ((...args: any[]) => void) | { emitter: any, event: string }

export interface SubscriptionInfo {
  agent: string
  className: string
  instance?: string
  functionName: string
  event?: string
  callAll: boolean
  /** The instances a callAll subscription selects */
  instances?: string | string[]
}

export interface Subscription extends SubscriptionInfo {
  id: string
  /** A protocol-4 agent answered that it holds it */
  confirmed: boolean
  /** Its agent is offline: declared again once the agent is back */
  lost: boolean
}

export interface RegistrationInfo {
  function: string
  args: any[]
  subscriptions: Array<{ label: string | null, [key: string]: any }>
  events: number
  rate: number
  [key: string]: any
}

/**
 * The Error a call rejects with when its agent answered a failure. `vrpc`
 * holds the agent's words apart from the call; a call that failed for want
 * of an answer (a timeout, a lost answer) carries no `vrpc`.
 */
export interface AnsweredError extends Error {
  vrpc?: {
    agent: string
    /** The instance or class that was called */
    context: string
    function: string
    /** What the agent said, without the call in front */
    message: string
  }
}

export interface VrpcClientEvents {
  /** An agent appeared, or went online or offline */
  agent: (info: { domain: string, agent: string, status: 'online' | 'offline', hostname: string, version: string }) => void
  /** An agent was unregistered: it left the list with its classes and instances */
  agentGone: (info: { domain: string, agent: string }) => void
  /** A class appeared, or its instances or functions changed */
  class: (info: { domain: string, agent: string, className: string, instances: string[], memberFunctions: string[], staticFunctions: string[], meta: MetaData }) => void
  /** A class is no longer offered: it left the list with its instances */
  classGone: (info: { domain: string, agent: string, className: string }) => void
  instanceNew: (addedInstances: string[], info: { domain: string, agent: string, className: string }) => void
  instanceGone: (removedInstances: string[], info: { domain: string, agent: string, className: string }) => void
  /** A registration a subscription held ended, not by the subscriber */
  ended: (id: string, reason: string, by: string | null, info: SubscriptionInfo & { context: string, failed: boolean }) => void
  /** An event, or a one-shot callback, whose arguments could not travel */
  undelivered: (id: string, error: { message: string }, info: Partial<SubscriptionInfo>) => void
  /** A subscription was lost: `'agentOffline'`, `'instanceGone'`, `'classGone'` or an error message */
  lost: (id: string, reason: string, info: SubscriptionInfo) => void
  /** A subscription lost with its agent is back */
  healed: (id: string, info: SubscriptionInfo) => void
  connect: () => void
  reconnect: () => void
  close: () => void
  offline: () => void
  error: (error: Error & { code?: string | number }) => void
  end: () => void
}

/**
 * Uses what agents offer: creates instances, calls functions, listens to
 * events. Every client holds a connection of its own to the broker.
 *
 * ```ts
 * const client = new VrpcClient({ domain: 'my-domain', broker: 'mqtt://localhost:1883' })
 * await client.connect()
 * const kitchen = await client.create<Thermostat>({
 *   agent: 'house', className: 'Thermostat', instance: 'kitchen', args: ['kitchen']
 * })
 * await kitchen.onReading(reading => console.log(reading))
 * ```
 */
export class VrpcClient {
  constructor (options: VrpcClientOptions)

  /** The identity-derived id, the same for all connections of one identity */
  getClientId (): string
  /** The id of this connection, where its answers and events arrive */
  getConnectionId (): string

  /**
   * Connects to the broker; resolves once the client's own subscriptions
   * stand, rejects after `timeout`. With `keepTrying` the client goes on
   * trying in the background after the rejection, until `end()`.
   */
  connect (options?: { keepTrying?: boolean }): Promise<void>
  /** Replaces the credentials the next connection logs in with */
  updateCredentials (credentials: { username?: string, password?: string, token?: string }): void
  reconnectWithToken (token: string, options?: { agent?: string }): Promise<void>
  /** Ends the connection for good */
  end (): Promise<void>

  /**
   * Creates an instance on an agent - or finds the one of that name - and
   * answers a proxy to it.
   */
  create<T = any> (options: CreateOptions): Promise<Remote<T>>
  /** A proxy to an instance that exists; waits for it up to `timeout` */
  getInstance<T = any> (instance: string, options?: GetInstanceOptions): Promise<Remote<T>>
  /** Deletes an instance; resolves `false` when the agent had none of that name */
  delete (instance: string, options?: GetInstanceOptions): Promise<boolean>
  /** Calls a static function of a class */
  callStatic<R = any> (options: CallStaticOptions): Promise<R>
  /** Calls one function on every instance of a class, or on those selected */
  callAll<R = any> (options: CallAllOptions): Promise<Array<CallAllEntry<R>>>

  /**
   * Withdraws subscriptions: by id (or several), by callback (all it
   * holds), or by an `{ emitter, event }` contract. With `instance`, at
   * that instance only. Resolves `true` if anything was withdrawn.
   */
  unsubscribe (target: string | string[] | Subscriber, options?: { instance?: string }): Promise<boolean>
  getSubscriptions (filter?: { callback?: Subscriber }): Subscription[]
  /** A label agents list with their registrations, e.g. who listens */
  setSubscriberLabel (callback: Subscriber, label: string): void
  getRegistrations (options: { agent?: string, className: string, instance?: string }): Promise<RegistrationInfo[]>
  endRegistration (options: { agent?: string, className: string, instance?: string, functionName: string, args?: any[], by?: string | null }): Promise<boolean>

  getSystemInformation (): SystemInformation
  getAvailableAgents (options?: { mustBeOnline?: boolean }): string[]
  getAvailableClasses (options?: { agent?: string, mustBeOnline?: boolean }): string[]
  getAvailableInstances (options: { agent?: string, className: string, mustBeOnline?: boolean }): string[]
  getAvailableMemberFunctions (options: { agent?: string, className: string, mustBeOnline?: boolean }): string[]
  getAvailableStaticFunctions (options: { agent?: string, className: string, mustBeOnline?: boolean }): string[]
  /** Removes what the broker retains of an agent that is offline */
  unregisterAgent (agent: string): Promise<boolean>
}
export interface VrpcClient extends Emitter<VrpcClientEvents> {}

// ------------------------------------------------------------------- agent

export interface VrpcAgentOptions {
  /** Default `'vrpc'` */
  domain?: string
  /** This agent's name (default: one that is stable for the installation) */
  agent?: string
  /**
   * Broker url, `<scheme>://<host>:<port>`. Default: the public test broker
   * `mqtts://broker.hivemq.com:8883` - anybody can read what travels there.
   */
  broker?: string
  token?: string
  username?: string
  password?: string
  log?: Logger
  /** `true` (default): QoS 0; `false`: QoS 1 */
  bestEffort?: boolean
  /** The (user-defined) version of this agent */
  version?: string
  mqttClientId?: string
  /** Node.js only */
  tls?: TlsOptions | null
  /**
   * After the agent connected anew, the milliseconds a client connection
   * has to show that it is still there (default 90000; 0 checks nothing)
   */
  presenceWindow?: number
}

export interface VrpcAgentEvents {
  /** The agent serves: connected, subscribed, announced */
  connect: () => void
  reconnect: () => void
  close: () => void
  offline: () => void
  error: (error: Error & { code?: string | number }) => void
  end: () => void
  /** A client connection that held something here is gone */
  clientGone: (connectionId: string, info: { clientId?: string }) => void
}

/**
 * Offers the classes registered with `VrpcAdapter` to clients.
 *
 * ```ts
 * VrpcAdapter.register(Thermostat)
 * const agent = new VrpcAgent({ domain: 'my-domain', agent: 'house', broker: 'mqtt://localhost:1883' })
 * await agent.serve()
 * ```
 */
export class VrpcAgent {
  constructor (options?: VrpcAgentOptions)
  /** Node.js only: an agent from the command line's arguments */
  static fromCommandline (defaults?: Pick<VrpcAgentOptions, 'domain' | 'agent' | 'username' | 'password' | 'token' | 'broker' | 'version'>): VrpcAgent
  /** Resolves once the agent serves, or was ended before; never rejects */
  serve (): Promise<void>
  /** Stops the agent; with `unregister` nothing of it stays at the broker */
  end (options?: { unregister?: boolean }): Promise<void>
  /** Creates an instance here and announces it; answers the instance itself */
  create<T = any> (options: { className: string, instance?: string, args?: any[], isIsolated?: boolean }): T
  /**
   * Holds the class infos back while `fn` runs - until its promise settled,
   * when it returns one - and publishes each class's once afterwards: for a
   * program that makes or deletes many instances and waits in between.
   * Answers what `fn` returns.
   */
  batch<T> (fn: () => T): T
}
export interface VrpcAgent extends Emitter<VrpcAgentEvents> {}

// ----------------------------------------------------------------- adapter

export interface RegisterOptions {
  /** Publish no function whose name begins with `_`, nor one tagged `@private` (default true) */
  onlyPublic?: boolean
  /** Construct with `new` (default true) */
  withNew?: boolean
  /** A JSON schema the constructor's arguments are validated against */
  schema?: object | null
  /**
   * Node.js only: the source to read the JSDoc from - a `.js` or `.ts` file,
   * relative to the file that registers, or several along the class's
   * prototype chain. Publishes the documentation as meta data, and keeps
   * what the source marks private (`@private`, TypeScript's `private` and
   * `protected`) off the network.
   */
  jsdocPath?: string | string[]
  /** Meta data per function, merged over what the documentation gives */
  meta?: MetaData
  /**
   * The functions the class publishes, and no other: by name, for the
   * static and the member function of a name alike. `@nosideeffects` stands
   * for every function the class declares free of side effects, `@create`
   * for making instances by request - `@createShared` and `@createIsolated`
   * for the one kind alone - and `@delete` for deleting them: without these
   * no request makes or deletes an instance. A call of all instances
   * reaches the member functions the list publishes and needs no name. A
   * name the class has no function for fails the registration.
   */
  include?: string[]
  /**
   * The functions the class keeps, read as `include` is: everything else is
   * published, making and deleting instances by request as well unless the
   * list names them (`exclude: ['@createShared']` serves isolated instances
   * only). A registration takes one of the two.
   */
  exclude?: string[]
}

export interface VrpcAdapterEvents {
  create: (info: { className: string, instance: string, args: any[], isIsolated: boolean }) => void
  beforeDelete: (info: { className: string, instance: string }) => void
  delete: (info: { className: string, instance: string }) => void
  disposeFailed: (info: { className: string, instance: string, error: Error }) => void
  releaseFailed: (info: { context: string, function: string, args: any[], error: Error }) => void
  greetFailed: (info: { context: string, function: string, args: any[], error: Error }) => void
  /** A class was registered, or registered again */
  register: (info: { className: string }) => void
  /** An instance is there, by whichever door: a request, `create`, `registerInstance` */
  instanceNew: (info: { className: string, instance: string, isIsolated: boolean, owner?: string }) => void
  /** An instance is gone, by whichever door: a request, `delete`, its owner's going */
  instanceGone: (info: { className: string, instance: string, isIsolated: boolean, owner?: string }) => void
}

/**
 * Makes existing classes callable: what is registered here, an agent in the
 * same program offers.
 *
 * TypeScript's `private` and `protected` are gone once the code is
 * compiled: a method so marked is published like any other, unless
 * `jsdocPath` names the `.ts` source, its name begins with `_`, or it is a
 * `#private` method of JavaScript itself.
 */
export class VrpcAdapter {
  private constructor ()
  /** Milliseconds a deleted instance's dispose may take (default 10000) */
  static DISPOSE_TIMEOUT: number
  /**
   * Node.js: registers a class, or the class a module exports (by a path
   * relative to the file that registers; its JSDoc is read as well).
   */
  static register (code: (new (...args: any[]) => any) | Function | string, options?: RegisterOptions): void
  /** Browser: registers a class */
  static registerClass (Klass: new (...args: any[]) => any, options?: Omit<RegisterOptions, 'jsdocPath'>): void
  /** Browser: registers a function under a name */
  static registerFunction (functionObject: Function, functionName: string, options?: { meta?: FunctionMeta | null }): void
  /** Registers an object that exists as an instance of a class */
  static registerInstance (obj: object, options: { className: string, instance: string, onlyPublic?: boolean, jsdocPath?: string | string[], meta?: MetaData, include?: string[], exclude?: string[] }): void
  /** Node.js: requires every `.js` file under a directory, for classes that register themselves */
  static addPluginPath (dirPath: string, maxLevel?: number): void
  /** Creates an instance; answers the instance itself (no proxy) */
  static create<T = any> (options: { className: string, instance?: string, args?: any[], isIsolated?: boolean }): T
  /** Deletes an instance, by name or by the object itself */
  static delete (instance: string | object): boolean
  /** The instance itself (no proxy); throws when there is none of that name */
  static getInstance<T = any> (instance: string): T
  static getAvailableClasses (): string[]
  static getAvailableInstances (className: string): string[]
  static on<E extends keyof VrpcAdapterEvents> (eventName: E, listener: VrpcAdapterEvents[E]): void
  static once<E extends keyof VrpcAdapterEvents> (eventName: E, listener: VrpcAdapterEvents[E]): void
  static off<E extends keyof VrpcAdapterEvents> (eventName: E, listener: VrpcAdapterEvents[E]): void
}

// --------------------------------------------------------------- persistor

/**
 * Node.js only: keeps a record of every shared instance of an agent and
 * creates the instances again when the agent starts. Needs the optional
 * peer dependency `@heisenware/storage`.
 */
export class VrpcPersistor {
  constructor (options: {
    agentInstance: VrpcAgent
    /** Where the records live (default: derived from the agent's name) */
    dir?: string
    log?: Pick<Logger, 'info' | 'warn' | 'error'>
    /** How often a record that fails on a fresh restore is retried (default 5) */
    retries?: number
    /** Milliseconds between retries, times the attempt (default 1000) */
    retryDelay?: number
  })
  restore (): Promise<{
    restored: string[]
    quarantined: Array<{ instance: string, className: string, error: string, attempts: number, since: string }>
  }>
  status (): Promise<{
    dir: string
    instances: Array<{ instance: string, className: string, restoreError: object | null }>
  }>
  /** One more attempt to restore a record; `true` when the instance exists afterwards */
  retry (id: string): Promise<boolean>
  /** Removes a record on purpose */
  forget (id: string): Promise<boolean>
}

// ------------------------------------------------------------------ native

/**
 * Node.js only: calls C++ classes compiled into a native addon, in-process
 * and without a broker.
 */
export class VrpcNative {
  constructor (adapter: any)
  /** A proxy class: construct it and call it like the C++ class */
  getClass (className: string): any
  delete (proxy: object): boolean
  callStatic (className: string, functionName: string, ...args: any[]): any
  getAvailableClasses (): string[]
}

// ----------------------------------------------------------- nosideeffects

/**
 * Whether a function's class declares it free of side effects: calling it
 * changes nothing another caller, a device or storage could observe.
 */
export function nosideeffects (classInfo: Partial<ClassInfo> | null | undefined, functionName: string): boolean
