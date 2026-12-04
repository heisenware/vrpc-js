const os = require('os')
const path = require('path')
const mqtt = require('mqtt')
const { nanoid } = require('nanoid')
const { ArgumentParser, BooleanOptionalAction } = require('argparse')
const EventEmitter = require('events')
const jsonStringifySafe = require('json-stringify-safe')
const VrpcAdapter = require('./VrpcAdapter')
const SubscribeRetrier = require('./SubscribeRetrier')
const ReconnectBackoff = require('./ReconnectBackoff')
const PresenceCheck = require('./PresenceCheck')
const usage = require('./usage')

const VRPC_PROTOCOL_VERSION = 4

/**
 * Agent capable of making existing code available to remote control by clients.
 *
 * @extends EventEmitter
 */
class VrpcAgent extends EventEmitter {
  /**
   * Constructs an agent by parsing command line arguments
   *
   * @param {Object} defaults Allows to specify defaults for the various command line options
   * @param {String} defaults.domain The domain under which the agent-provided code is reachable
   * @param {String} defaults.agent This agent's name
   * @param {String} defaults.username MQTT username (if no token is used)
   * @param {String} defaults.password MQTT password (if no token is provided)
   * @param {String} defaults.token Access token
   * @param {String} defaults.broker Broker url in form: `<scheme>://<host>:<port>`
   * @param {String} defaults.version The (user-defined) version of this agent
   * @returns {Agent} Agent instance
   *
   * @example const agent = VrpcAgent.fromCommandline()
   */
  static fromCommandline ({
    domain,
    agent,
    token,
    broker,
    username,
    password,
    version
  } = {}) {
    const parser = new ArgumentParser({
      add_help: true,
      description: 'VRPC Node.js Agent'
    })
    parser.add_argument('-a', '--agent', {
      help: 'Agent name',
      default: agent || VrpcAgent._generateAgentName()
    })
    parser.add_argument('-d', '--domain', {
      help: 'Domain name',
      default: domain || 'vrpc'
    })
    parser.add_argument('-t', '--token', {
      help: 'access token',
      default: token
    })
    parser.add_argument('-b', '--broker', {
      help: 'Broker url',
      default: broker || 'mqtts://broker.hivemq.com:8883'
    })
    parser.add_argument('-u', '--username', {
      help: 'Username',
      default: username
    })
    parser.add_argument('-P', '--password', {
      help: 'Password',
      default: password
    })
    parser.add_argument('--bestEffort', {
      help: 'Publishes and subscribes at QoS 0 (the default); --no-bestEffort uses QoS 1, which rides out short connection losses at some cost.',
      action: BooleanOptionalAction,
      default: true
    })
    parser.add_argument('-V', '-v', '--userVersion', {
      help: 'User defined agent version. May be checked on the remote side for compatibility checks.',
      required: false,
      default: version,
      dest: 'version'
    })
    parser.add_argument('--version', {
      help: 'Returns the VRPC version this client was built with.',
      action: 'version',
      version: `v${require('../package.json').version}`
    })
    const args = parser.parse_args()
    return new VrpcAgent(args)
  }

  /**
   * Constructs an agent instance
   *
   * @constructor
   * @param {Object} obj
   * @param {String} [obj.username] MQTT username
   * @param {String} [obj.password] MQTT password (if no token is provided)
   * @param {String} [obj.token] Access token
   * @param {String} [obj.domain='vrpc'] The domain under which the agent-provided code is reachable
   * @param {String} [obj.agent='<user>-<installationId>@<hostname>-<platform>-js'] This agent's name;
   * the default is stable for the installation (where this vrpc is installed),
   * however and from wherever the agent is started
   * @param {String} [obj.broker='mqtts://broker.hivemq.com:8883'] Broker url in form: `<scheme>://<host>:<port>`
   * @param {Object} [obj.log=console] Log object (must support debug, info, warn, and error level)
   * @param {Boolean} [obj.bestEffort=true] If true, messages are sent at QoS 0 (best effort), else at QoS 1
   * @param {String} [obj.version=''] The (user-defined) version of this agent
   * @param {String} [obj.mqttClientId='<generated()>'] Explicitly set the mqtt client id.
   * @param {Object} [obj.tls] TLS settings for a secure broker: `{ ca, rejectUnauthorized }`. Without it the broker's certificate is not verified (the historical behaviour); with `ca` the broker must present a chain the given certificates anchor.
   * @param {Number} [obj.presenceWindow=90000] After the agent connected anew, the milliseconds a client connection that holds something here has to show that it is still there; one that does not is treated as gone (see the 'clientGone' event). It must fit a client's own reconnect. Only connections whose requests say that they answer probes (vrpc-js clients from 3.20.0) are ever judged so, and nobody is probed while the agent stays connected; 0 checks nothing.
   *
   * @example
   * const agent = new Agent({
   *   domain: 'vrpc'
   *   agent: 'myAgent'
   * })
   */
  constructor ({
    username,
    password,
    token,
    domain = 'vrpc',
    agent = VrpcAgent._generateAgentName(),
    broker = 'mqtts://broker.hivemq.com:8883',
    log = 'console',
    bestEffort = true,
    version = '',
    mqttClientId = null,
    tls = null,
    presenceWindow = 90000
  } = {}) {
    usage.expectOptions('new VrpcAgent({ domain, agent, broker, ... })', arguments[0])
    super()
    this._validateDomain(domain)
    this._validateAgent(agent)
    VrpcAgent._validatePresenceWindow(presenceWindow)
    this._username = username
    this._password = password
    this._token = token
    this._agent = agent
    this._domain = domain
    this._broker = broker
    this._qos = bestEffort ? 0 : 1
    this._version = version
    this._tls = tls
    this._mqttClientId =
      mqttClientId || `va3${VrpcAgent._createHash(this._domain + this._agent)}`
    if (log === 'console') {
      this._log = console
      this._log.debug = () => {}
    } else {
      this._log = log
    }
    // an option nobody reads is named, not ignored in silence
    usage.warnUnknown(this._log, 'VrpcAgent', arguments[0], [
      'domain', 'agent', 'broker', 'token', 'username', 'password', 'log',
      'bestEffort', 'version', 'mqttClientId', 'tls', 'presenceWindow'
    ])
    this._baseTopic = `${this._domain}/${this._agent}`
    VrpcAdapter.onCallback(this._handleVrpcCallback.bind(this))
    // a deleted instance whose dispose failed is gone anyway: say why
    this._handleDisposeFailed = ({ instance, className, error }) =>
      this._log.warn(
        error,
        `Dispose of deleted instance ${className}::${instance} failed: ${error.message}`
      )
    VrpcAdapter.on('disposeFailed', this._handleDisposeFailed)
    // a registration whose release failed is gone from the book anyway
    this._handleReleaseFailed = ({ context, error, ...rest }) =>
      this._log.warn(
        error,
        `Release of registration ${context}::${rest.function} failed: ${error && error.message}`
      )
    VrpcAdapter.on('releaseFailed', this._handleReleaseFailed)
    // a greeting that failed leaves its subscription in place
    this._handleGreetFailed = ({ context, error, ...rest }) =>
      this._log.warn(
        error,
        `Greeting of a subscriber to ${context}::${rest.function} failed: ${error && error.message}`
      )
    VrpcAdapter.on('greetFailed', this._handleGreetFailed)
    // connection id -> Set(isolated instance ids it owns)
    this._isolatedInstances = new Map()
    // connection ids whose presence is watched (see _watch)
    this._watched = new Set()
    // whether they are still there after this agent was away (a will that
    // went out meanwhile never arrives)
    this._presence = new PresenceCheck({
      window: presenceWindow,
      probe: connectionId => this._probe(connectionId),
      gone: (connectionId, { clientId }) =>
        this._dropConnection(connectionId, { clientId }),
      log: this._log
    })
    // refused subscriptions (SUBACK qos=128) are retried until granted
    this._subscribeRetrier = new SubscribeRetrier({
      subscribe: (topics, options) => this._mqttSubscribe(topics, options),
      log: this._log
    })
    // counts the connections: an announcement belongs to the connection
    // that prepared it (see _handleConnect)
    this._connectGeneration = 0
    // connected, request topics subscribed and info announced
    this._serving = false

    // Handle the internal error event in case the user forgot to implement it
    this.on('error', err => {
      this._log.debug(`Encountered an error: ${err.message}`)
    })
  }

  /**
   * Starts the agent
   *
   * The returned promise will only resolve once the agent is connected to the
   * broker. If the connection can't be established it will try connecting
   * forever. You may want to listen to the 'offline' (initial connect attempt
   * failed) or 'reconnect' (any further fail) event and call `agent.end()` to
   * stop trying to connect and resolve the returned promise.
   *
   * If the connection could not be established because of authorization
   * failure, the 'error' event will be emitted.
   *
   * @return {Promise} Resolves once the agent serves - connected, its
   * request topics subscribed and its info announced - or once it was
   * explicitly ended before that, never rejects
   */
  async serve () {
    let username = this._username
    let password = this._password
    if (this._token) {
      username = `${this._domain}/${this._agent}`
      password = this._token
    } else if (!this._password) {
      username = `${this._domain}/${this._agent}`
      password = this._generateToken()
    }
    this._options = {
      username,
      password,
      keepalive: 30,
      connectTimeout: 10 * 1000,
      // a refused CONNACK is retried like any other failed attempt: an
      // authorization service that is briefly away refuses, too, and an
      // agent must come back when it does (mqtt >= 5 stops otherwise)
      reconnectOnConnackError: true,
      // every connection subscribes afresh, here (_handleConnect): mqtt.js
      // would do it by itself after a reconnect, in one packet whose answer
      // nobody hears - a refusal went unnoticed and was never retried
      resubscribe: false,
      clientId: this._mqttClientId,
      ...VrpcAgent._tlsOptions(this._tls),
      will: {
        topic: `${this._baseTopic}/__agentInfo__`,
        payload: this._createAgentInfoPayload({ status: 'offline' }),
        qos: this._qos,
        retain: true
      }
    }
    this._log.info(`Domain : ${this._domain}`)
    this._log.info(`Agent  : ${this._agent}`)
    this._log.info(`Broker : ${this._broker}`)
    this._log.info('Connecting to MQTT server...')
    this._client = mqtt.connect(this._broker, this._options)
    // a refused agent knocks less and less often, not once a second
    this._backoff = new ReconnectBackoff(this._client)
    this._client.on('connect', this._handleConnect.bind(this))
    this._client.on('reconnect', this._handleReconnect.bind(this))
    this._client.on('error', this._handleError.bind(this))
    this._onMessage = this._handleMessage.bind(this)
    this._client.on('message', this._onMessage)
    this._client.on('close', this._handleClose.bind(this))
    this._client.on('offline', this._handleOffline.bind(this))
    this._client.on('end', this._handleEnd.bind(this))
    return this._ensureConnected()
  }

  /**
   * Stops the agent. From the call on it executes no request that arrives,
   * then announces itself offline and disconnects.
   *
   * @param {Object} [obj]
   * @param {Boolean} [unregister=false] If true, fully un-registers agent from broker
   * @returns {Promise} Resolves when disconnected and ended
   */
  async end ({ unregister = false } = {}) {
    VrpcAdapter.off('disposeFailed', this._handleDisposeFailed)
    VrpcAdapter.off('releaseFailed', this._handleReleaseFailed)
    VrpcAdapter.off('greetFailed', this._handleGreetFailed)
    this._subscribeRetrier.cancel()
    this._presence.stop()
    // an agent that ends executes nothing more: mqtt.js still delivers what
    // arrives while it disconnects, and only the answers would be refused
    if (this._client) this._client.removeListener('message', this._onMessage)
    try {
      if (!this._client || !this._client.connected) {
        // a client that is still trying (refused, broker away) stops
        // trying: end() is how a refusal becomes final
        // (its 'end' is forwarded as the agent's)
        if (this._client) {
          const client = this._client
          await new Promise(resolve => client.end(true, {}, resolve))
        } else {
          this.emit('end')
        }
        return
      }
      const agentTopic = `${this._baseTopic}/__agentInfo__`
      this._mqttPublish(
        agentTopic,
        this._createAgentInfoPayload({ status: 'offline' }),
        { retain: true }
      )
      if (unregister) {
        // empty retained messages clear what the broker keeps of this agent
        this._mqttPublish(agentTopic, null, { retain: true })
        for (const className of this._getClasses()) {
          for (const info of ['__classInfo__', '__classInfoConcise__']) {
            this._mqttPublish(
              `${this._baseTopic}/${className}/${info}`,
              null,
              { retain: true }
            )
          }
        }
      }
      await new Promise(resolve => this._client.end(false, {}, resolve))
    } catch (err) {
      this._log.error(err, `Problem during disconnecting agent: ${err.message}`)
    }
  }

  /**
   * Creates a new instance locally
   *
   * NOTE: The instance must previously be registered by the local VrpcAdapter
   *
   * @param {Object} options
   * @param {String} options.className Name of the class which should be
   * instantiated
   * @param {String} [options.instance] Name of the created instance. If not
   * provided an id will be generated
   * @param {Array} [options.args] Positional arguments for the constructor call
   * @param {Boolean} [options.isIsolated=false] If true the created instance will
   * be visible only to the client who created it
   * @returns {Object} The real instance (not a proxy!)
   */
  create ({ className, instance = nanoid(8), args = [], isIsolated = false }) {
    const existed = VrpcAdapter._instances.has(instance)
    const obj = VrpcAdapter.create({ className, instance, args, isIsolated })
    // An agent that is not served yet only collects: once the connection
    // stands, the connect handler subscribes every adapter instance and
    // publishes every class info, so a caller may build its full state
    // before going online and "online" then means "complete"
    if (this._client && !existed) {
      this._subscribeToMethodsOfNewInstance(className, instance)
      this._publishClassInfoMessage(className)
      this._publishClassInfoConciseMessage(className)
    }
    return obj
  }

  static _createHash (str, length = 20) {
    // Extended DJB2 hash with two accumulators
    let hash1 = 5381
    let hash2 = 52711 // different seed

    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i)
      hash1 = (hash1 * 33) ^ char
      hash2 = (hash2 * 33) ^ char
    }

    // Combine into longer hex string
    const token =
      (hash1 >>> 0).toString(16).padStart(8, '0') +
      (hash2 >>> 0).toString(16).padStart(8, '0')

    return token.slice(0, length)
  }

  /**
   * The TLS part of the MQTT options: verification off when nothing was
   * given (as it always was), the given anchors otherwise.
   */
  static _tlsOptions (tls) {
    if (!tls) return { rejectUnauthorized: false }
    const options = { rejectUnauthorized: tls.rejectUnauthorized !== false }
    if (tls.ca) options.ca = tls.ca
    return options
  }

  /**
   * The name of an agent nobody named:
   * `<user>-<installationId>@<hostname>-<platform>-js`. The installation id
   * stands for where this vrpc is installed (the app's own
   * `node_modules/vrpc`): the same however and from wherever the agent is
   * started, different for every installation of a user on a host.
   */
  static _generateAgentName () {
    const { username } = os.userInfo()
    const installationId = VrpcAgent._installationId(path.resolve(__dirname, '..'))
    return `${username}-${installationId}@${os.hostname()}-${os.platform()}-js`
  }

  // four hex characters standing for an installation directory
  static _installationId (directory) {
    return VrpcAgent._createHash(directory, 4)
  }

  _generateToken () {
    const uid =
      this._domain +
      this._agent +
      os.userInfo().username +
      path.resolve() +
      os.arch() +
      os.homedir() +
      os.hostname() +
      os.platform() +
      os.release() +
      os.totalmem() +
      os.type() +
      JSON.stringify(os.networkInterfaces()) +
      JSON.stringify(os.cpus().map(({ model }) => model))
    return VrpcAgent._createHash(uid)
  }

  _validateDomain (domain) {
    if (!domain) throw new Error('The domain must be specified')
    if (domain.match(/[+/#*]/)) {
      throw new Error(
        'The domain must NOT contain any of those characters: "+", "/", "#", "*"'
      )
    }
  }

  _validateAgent (agent) {
    if (!agent) throw new Error('The agent must be specified')
    if (agent.match(/[+/#*]/)) {
      throw new Error(
        'The agent must NOT contain any of those characters: "+", "/", "#", "*"'
      )
    }
  }

  static _validatePresenceWindow (ms) {
    if (typeof ms !== 'number' || !(ms >= 0)) {
      throw new Error('The presence window must be a number of milliseconds, 0 or more')
    }
  }

  _createAgentInfoPayload ({ status }) {
    return JSON.stringify({
      status,
      hostname: os.hostname(),
      version: this._version,
      v: VRPC_PROTOCOL_VERSION
    })
  }

  _mqttPublish (topic, message, options) {
    this._client.publish(
      topic,
      message,
      { qos: this._qos, ...options },
      err => {
        if (err) {
          this._log.warn(
            `Could not publish MQTT message because: ${err.message}`
          )
        }
      }
    )
  }

  /**
   * Subscribes topic(s); `onSettled` is called once the broker has
   * answered (granted, refused or failed alike), with the topics it
   * granted.
   *
   * @private
   */
  _mqttSubscribe (topic, options, onSettled) {
    this._client.subscribe(
      topic,
      { qos: this._qos, ...options },
      (subscribeError, subs) => {
        const { refused, granted, error } = SubscribeRetrier.outcome(
          subscribeError,
          subs
        )
        if (error) {
          this._log.warn(
            `Could not subscribe to topic(s) '${topic}', because: ${error.message}`
          )
        } else {
          let err
          const topicArray = Array.isArray(topic) ? topic : [topic]
          const erroneousGranted = refused
          if (erroneousGranted.length > 0) {
            err = new Error(
              `Could not subscribe all ${topicArray.length} topic(s) but got error qos=128 on following ${erroneousGranted.length} topic(s): ${erroneousGranted}`
            )
            err.code = 'SUBSCRIBE_FAILED'
            err.subscribeOptions = options
            this._log.error(err)
            this.emit('error', err)
            this._subscribeRetrier.schedule(erroneousGranted, options)
          }
          this._subscribeRetrier.granted(granted.map(x => x.topic))
          const reducedQos = granted.filter(x => x.qos < this._qos)
          if (reducedQos.length > 0) {
            err = new Error(
              `Could not subscribe all ${
                topicArray.length
              } topic(s) at desired qos=${
                this._qos
              } but got reduced qos on following ${
                reducedQos.length
              } topic(s): ${JSON.stringify(reducedQos)}`
            )
            err.code = 'SUBSCRIBE_REDUCED_QOS'
            err.subscribeOptions = options
            this._log.warn(err)
            this.emit('error', err)
          }
          if (granted.length === 0 && refused.length === 0) {
            this._log.debug(`Already subscribed to topic '${topic}'`)
          }
        }
        if (onSettled) onSettled(granted.map(x => x.topic))
      }
    )
  }

  _mqttUnsubscribe (topic, options) {
    this._client.unsubscribe(topic, options, err => {
      if (err) {
        this._log.warn(
          `Could not unsubscribe from topic: ${topic} because: ${err.message}`
        )
      }
    })
  }

  _getClasses () {
    return VrpcAdapter._getClassesArray()
  }

  _getInstances (className) {
    return VrpcAdapter._getInstancesArray(className)
  }

  _getMemberFunctions (className) {
    return VrpcAdapter._getMemberFunctionsArray(className)
  }

  _getStaticFunctions (className) {
    return VrpcAdapter._getStaticFunctionsArray(className)
  }

  _getMetaData (className) {
    return VrpcAdapter._getMetaData(className)
  }

  /**
   * Resolves once the agent serves (its own 'connect' event: connected,
   * request topics subscribed, info announced), or once it was ended.
   *
   * @private
   */
  async _ensureConnected () {
    return new Promise(resolve => {
      if (this._serving) {
        resolve()
      } else {
        this.once('connect', resolve)
        // Will be triggered if the user called 'agent.end()'
        this.once('end', resolve)
      }
    })
  }

  /**
   * Publishes what the adapter sends on its own: a callback or an event
   * `{ a, i, v }`, the second answer of a promise `{ r | e, i, v }`, an
   * ended notice `{ i, end, v }`. Events and notices go to the topic their
   * subscription id names, everything else to the sender.
   *
   * An event or a callback whose arguments JSON cannot carry (a BigInt) is
   * not dropped silently: a receiver of protocol 4 gets `{ i, e, v }`
   * instead (EV-22, CALL-10). An older one would call its handler without
   * arguments, so it gets nothing, and the agent logs a warning.
   */
  _handleVrpcCallback (json) {
    const { s, i, r, e, a, end, receiverVersion } = json
    const topic = i.startsWith('__e__') ? i.slice(5) : s
    const v = VRPC_PROTOCOL_VERSION
    let message
    if (end) message = { i, end, v }
    else if (a !== undefined) message = { a, i, v }
    else message = VrpcAgent._answer({ r, e, i })
    let payload
    try {
      payload = VrpcAgent._stringifySafely(message)
    } catch (err) {
      const what = i.startsWith('__e__') ? 'event' : 'callback'
      this._log.warn(
        `The arguments of ${what === 'event' ? 'an' : 'a'} ${what} to ${topic} cannot be encoded as JSON: ${err.message}`
      )
      if (!(receiverVersion >= 4)) return
      payload = JSON.stringify({
        i,
        e: { message: `The arguments of this ${what} cannot be encoded as JSON: ${err.message}` },
        v
      })
    }
    try {
      this._log.debug(`Forwarding callback to: ${topic} with payload:`, json)
      this._mqttPublish(topic, payload)
    } catch (err) {
      this._log.warn(
        err,
        `Problem publishing vrpc callback to ${topic} because of: ${err.message}`
      )
    }
  }

  /**
   * A message as JSON. Circular structures are cut (json-stringify-safe); a
   * result JSON cannot carry at all (a BigInt) is answered as an error, and
   * an event or a callback that cannot travel is dropped (thrown).
   */
  static _stringifySafely (message) {
    try {
      return jsonStringifySafe(message)
    } catch (err) {
      if (message.a !== undefined || message.end) throw err
      return JSON.stringify({
        e: { message: `The result cannot be encoded as JSON: ${err.message}` },
        i: message.i,
        v: message.v
      })
    }
  }


  /**
   * Serve first, announce second. The request topics - the statics and
   * the methods of every instance that exists already - are subscribed
   * before the agent publishes its agent and class info, and the
   * announcement waits until the broker has answered every subscription.
   * A client acts on the announcement at once; a request it publishes
   * before the broker routes the topic is lost (QoS 0) and only times out
   * on the caller's side. That was the fate of the first call into an
   * agent that came online after the client waiting for it. A refused
   * subscription is the retrier's business and delays nothing.
   *
   * @private
   */
  _handleConnect () {
    this._log.info('[OK]')
    // everything is subscribed afresh: pending retries are moot
    this._subscribeRetrier.cancel()
    const generation = ++this._connectGeneration
    const batches = []
    try {
      const statics = this._generateTopics()
      if (statics.length > 0) batches.push(statics)
    } catch (err) {
      this._log.error(
        err,
        `Problem during initial topic subscription: ${err.message}`
      )
    }
    // all pre-existing instances, in one packet: an agent that connects
    // anew has as many of them as it served before
    const instances = []
    for (const [
      instanceId,
      { className }
    ] of VrpcAdapter._instances.entries()) {
      instances.push(this._methodsTopic(className, instanceId))
    }
    if (instances.length > 0) batches.push(instances)
    // what the broker retains of this agent's classes: an earlier run's
    // class that is no longer offered is cleared (_sweepClassInfo)
    batches.push(`${this._baseTopic}/+/__classInfoConcise__`)
    // the presence of every connection it watches: a will, or the answer to
    // a probe (section 8.3), arrives there
    const presence = Array.from(
      this._watched,
      connectionId => `${connectionId}/__clientInfo__`
    )
    if (presence.length > 0) batches.push(presence)
    // the connections whose presence the broker lets this connection hear
    const audible = new Set()
    let pending = batches.length
    const announce = () => {
      // a connection that ended meanwhile announces nothing: the next
      // one prepares and announces itself
      if (generation !== this._connectGeneration) return
      this._publishAgentInfoMessage()
      for (const className of this._getClasses()) {
        this._publishClassInfoMessage(className)
        this._publishClassInfoConciseMessage(className)
      }
      this._serving = true
      // a will that went out while this agent was away never arrives:
      // whoever it watches shows that it is still there - but only who can:
      // an answer the broker does not let this agent hear proves nothing
      this._presence.connected(
        Array.from(this._watched).filter(connectionId => audible.has(connectionId))
      )
      this.emit('connect')
    }
    for (const topic of batches) {
      this._mqttSubscribe(topic, undefined, granted => {
        if (topic === presence) {
          // /__clientInfo__ = 15
          for (const one of granted) audible.add(one.slice(0, -15))
        }
        pending -= 1
        if (pending === 0) announce()
      })
    }
  }

  _publishAgentInfoMessage () {
    this._mqttPublish(
      `${this._baseTopic}/__agentInfo__`,
      this._createAgentInfoPayload({ status: 'online' }),
      { retain: true }
    )
  }

  _publishClassInfoMessage (className) {
    const json = {
      className,
      instances: this._getInstances(className),
      memberFunctions: this._getMemberFunctions(className),
      staticFunctions: this._getStaticFunctions(className),
      meta: this._getMetaData(className),
      v: VRPC_PROTOCOL_VERSION
    }
    try {
      this._mqttPublish(
        `${this._baseTopic}/${className}/__classInfo__`,
        JSON.stringify(json),
        { retain: true }
      )
    } catch (err) {
      this._log.error(err, `Problem during publishing schema: ${err.message}`)
    }
  }

  _publishClassInfoConciseMessage (className) {
    const json = {
      className,
      instances: this._getInstances(className),
      memberFunctions: this._getMemberFunctions(className),
      staticFunctions: this._getStaticFunctions(className),
      v: VRPC_PROTOCOL_VERSION
    }
    try {
      this._mqttPublish(
        `${this._baseTopic}/${className}/__classInfoConcise__`,
        JSON.stringify(json),
        { retain: true }
      )
    } catch (err) {
      this._log.error(
        err,
        `Problem during publishing class info: ${err.message}`
      )
    }
  }

  _generateTopics () {
    const topics = []
    const classes = this._getClasses()
    if (classes.length > 0) {
      this._log.info(`Registering classes: ${classes.join(', ')}`)
    } else {
      this._log.warn('No classes are registered')
    }
    classes.forEach(className => {
      const staticFunctions = this._getStaticFunctions(className)
      staticFunctions.forEach(func => {
        topics.push(`${this._baseTopic}/${className}/__static__/${func}`)
      })
    })
    // the subscription protocol (version 4) answers on the static topic of
    // any class: withdraw by id, list and end registrations - and so does a
    // connection's answer to a probe (section 8.3)
    for (const func of ['__unsubscribe__', '__registrations__', '__end__', '__present__']) {
      topics.push(`${this._baseTopic}/+/__static__/${func}`)
    }
    return topics
  }

  /**
   * A class info under this agent's own name. What the broker retained of
   * a class this agent does not offer is a ghost of an earlier run - a
   * class info only `end({ unregister: true })` would have cleared - and
   * clients would list the class forever: it is cleared, in full and
   * concise. Everything else on the topic - the agent's own announcements
   * and clears, routed back live - passes without a word.
   *
   * @returns {Boolean} whether the message was a class info
   * @private
   */
  _sweepClassInfo (topic, data, packet) {
    const prefix = `${this._baseTopic}/`
    if (!topic.startsWith(prefix)) return false
    const tokens = topic.slice(prefix.length).split('/')
    if (tokens.length !== 2) return false
    const [className, info] = tokens
    if (info !== '__classInfoConcise__' && info !== '__classInfo__') {
      return false
    }
    const retained = !!packet && packet.retain
    if (!retained || data.length === 0) return true
    if (this._getClasses().includes(className)) return true
    this._log.info(`Clearing the class info of ${className}, no longer offered`)
    for (const name of ['__classInfo__', '__classInfoConcise__']) {
      this._mqttPublish(`${prefix}${className}/${name}`, null, { retain: true })
    }
    return true
  }

  _handleMessage (topic, data, packet) {
    if (this._sweepClassInfo(topic, data, packet)) return
    let json
    try {
      json = JSON.parse(data.toString())
    } catch (err) {
      this._log.warn(`Ignoring a message that is no JSON on: ${topic}`)
      return
    }
    try {
      this._log.debug(`Message arrived with topic: ${topic} and payload:`, json)
      const tokens = topic.split('/')
      const [, , className, instance, method] = tokens

      // Special case: clientInfo message
      if (tokens.length === 4 && tokens[3] === '__clientInfo__') {
        if (VrpcAgent._isObject(json)) this._handleClientInfoMessage(topic, json)
        return
      }

      // Anything else must follow RPC protocol
      if (tokens.length !== 5) {
        this._log.warn(`Ignoring message with invalid topic: ${topic}`)
        return
      }

      // the sender names where answers, callbacks and events go: without a
      // connection id of this domain there is nowhere safe to answer
      if (!VrpcAgent._isObject(json) || !this._isConnectionId(json.s)) {
        this._log.warn(`Ignoring a request without a valid sender on: ${topic}`)
        return
      }

      // Prepare RPC json
      // SECURITY: take as much as possible params from topic structure as this
      // can be authorized by the broker. Content can't be checked...
      json.c = instance === '__static__' ? className : instance
      json.f = method

      // a client of 3.19.0 answers a probe with a request (section 8.3)
      if (method === '__present__' && instance === '__static__') {
        this._handlePresent(json)
        return
      }

      // what a lifecycle call works on, as it was before the call
      const named = Array.isArray(json.a) ? json.a[0] : undefined
      const before = VrpcAdapter._instances.get(named)

      // Mutates json and adds return value
      const mustTrack = VrpcAdapter._call(json)
      if (mustTrack) this._watch(json.s)

      if (json.e) {
        if (method === '__createIsolated__' || method === '__createShared__') {
          // a constructor that threw leaves nothing behind: no instance, no
          // subscription, no lifetime bookkeeping
          this._log.warn(
            `Instantiation of ${className} failed: ${json.e.message}`
          )
        }
      } else {
        switch (method) {
          case '__createIsolated__':
            if (!before) this._subscribeToMethodsOfNewInstance(className, json.r)
            this._registerIsolatedInstance(json.r, json.s)
            break
          case '__createShared__':
            if (!before) {
              this._subscribeToMethodsOfNewInstance(className, json.r)
              this._publishClassInfoMessage(className)
              this._publishClassInfoConciseMessage(className)
            }
            // its creator's going is told (clientGone)
            this._watch(json.s)
            break
          case '__delete__':
            if (before) this._forgetInstance(named, before)
            break
        }
      }
      // whoever sends a request is there, and one that answers probes says
      // so in every request, naming its clientId (section 8.3)
      if (this._watched.has(json.s)) this._presence.heard(json.s, { clientId: json.p })
      this._mqttPublish(json.s, VrpcAgent._stringifySafely(VrpcAgent._answer(json)))
    } catch (err) {
      this._log.error(
        err,
        `Problem while handling incoming message: ${err.message}`
      )
    }
  }

  /**
   * The answer to a request: its result `r` or its error `e`, the request's
   * correlation id `i` and this agent's protocol version - nothing of the
   * request is echoed.
   */
  static _answer ({ r, e, i }) {
    return e
      ? { e, i, v: VRPC_PROTOCOL_VERSION }
      : { r, i, v: VRPC_PROTOCOL_VERSION }
  }

  static _isObject (json) {
    return !!json && typeof json === 'object' && !Array.isArray(json)
  }

  /**
   * Whether a request's sender is a connection id of this domain:
   * `<domain>/<mqttClientId>/<secret>`, three levels, none empty or a
   * wildcard - and never an agent's info topic, the one other topic of
   * three levels.
   */
  _isConnectionId (s) {
    if (typeof s !== 'string') return false
    const levels = s.split('/')
    return (
      levels.length === 3 &&
      levels[0] === this._domain &&
      levels[2] !== '__agentInfo__' &&
      levels.every(level => level.length > 0 && !/[+#]/.test(level))
    )
  }

  /**
   * Watches a connection's presence while it holds anything here: isolated
   * instances, subscriptions, shared instances it created. The watch ends
   * when the connection goes.
   */
  _watch (connectionId) {
    if (this._watched.has(connectionId)) return
    this._watched.add(connectionId)
    this._mqttSubscribe(`${connectionId}/__clientInfo__`)
    this._log.debug(`Tracking lifetime of client: ${connectionId}`)
  }

  // asks a connection to show that it is there (protocol, section 8.3)
  _probe (connectionId) {
    this._mqttPublish(
      `${connectionId}/__probe__`,
      JSON.stringify({ agent: this._agent, v: VRPC_PROTOCOL_VERSION })
    )
  }

  // a client of 3.19.0 answers a probe with a request: it is there. Such a
  // client never says in its requests that it answers probes, so it is
  // neither probed nor judged (section 8.3)
  _handlePresent (json) {
    if (this._watched.has(json.s)) this._presence.heard(json.s)
    json.r = true
    this._mqttPublish(json.s, VrpcAgent._stringifySafely(VrpcAgent._answer(json)))
  }

  _handleClientInfoMessage (topic, json) {
    // A client connection went offline. The topic carries the connection
    // id (unique per VrpcClient instance) - the key of all bookkeeping -
    // so ending one connection never touches others sharing its identity.
    const connectionId = topic.slice(0, -15) // /__clientInfo__ = 15
    if (json.status === 'offline') {
      this._dropConnection(connectionId, { clientId: json.clientId })
    } else if (json.status === 'online' && this._watched.has(connectionId)) {
      // its answer to a probe (section 8.3)
      this._presence.heard(connectionId, { clientId: json.clientId })
    }
  }

  /**
   * A connection is gone, as its will says or, after this agent was away,
   * its silence (section 8.3): its subscriptions end, its isolated
   * instances go, and so does the watch.
   */
  _dropConnection (connectionId, { clientId }) {
    VrpcAdapter._unregisterClient(connectionId)
    const entry = this._isolatedInstances.get(connectionId)
    this._isolatedInstances.delete(connectionId)
    if (entry) {
      entry.forEach(instanceId => {
        const known = VrpcAdapter._instances.get(instanceId)
        const json = {
          c: known && known.className,
          f: '__delete__',
          a: [instanceId],
          s: VrpcAdapter.LOCAL_SENDER
        }
        VrpcAdapter._call(json)
        if (json.r) {
          // gone like a remote delete: no request topic outlives it
          this._unsubscribeMethodsOfDeletedInstance(known.className, instanceId)
          this._log.debug(`Auto-deleted isolated instance: ${instanceId}`)
        }
      })
    }
    // a connection id is kept across reconnects: whatever the connection
    // holds after it comes back is watched afresh
    this._watched.delete(connectionId)
    this._presence.forget(connectionId)
    this._mqttUnsubscribe(`${connectionId}/__clientInfo__`)
    // clientId: the identity-derived id shared by all connections of one
    // identity (undefined for clients < 3.8.0)
    this.emit('clientGone', connectionId, { clientId })
  }

  _registerIsolatedInstance (instanceId, connectionId) {
    const entry = this._isolatedInstances.get(connectionId)
    if (entry) entry.add(instanceId)
    else this._isolatedInstances.set(connectionId, new Set([instanceId]))
    this._watch(connectionId)
  }

  /**
   * A deleted instance leaves the agent: no request topic outlives it, an
   * isolated one leaves its owner's bookkeeping, a shared one leaves its
   * class info.
   */
  _forgetInstance (instanceId, { className, isIsolated, owner }) {
    this._unsubscribeMethodsOfDeletedInstance(className, instanceId)
    if (isIsolated) {
      const entry = this._isolatedInstances.get(owner)
      if (entry) {
        entry.delete(instanceId)
        if (entry.size === 0) this._isolatedInstances.delete(owner)
      }
    } else {
      this._publishClassInfoMessage(className)
      this._publishClassInfoConciseMessage(className)
    }
  }

  /**
   * The request topics of one instance: every method of it.
   *
   * @private
   */
  _methodsTopic (className, instance) {
    return `${this._baseTopic}/${className}/${instance}/+`
  }

  _subscribeToMethodsOfNewInstance (className, instance) {
    const topic = this._methodsTopic(className, instance)
    this._mqttSubscribe(topic)
    this._log.debug(`Subscribed to new topic after instantiation: ${topic}`)
  }

  _unsubscribeMethodsOfDeletedInstance (className, instance) {
    const topic = this._methodsTopic(className, instance)
    this._mqttUnsubscribe(topic)
    this._log.debug(`Unsubscribed from topic after deletion: ${topic}`)
  }

  _handleReconnect () {
    this._log.warn(`Reconnecting to ${this._broker}`)
    this.emit('reconnect')
  }

  _handleError (err) {
    this.emit('error', err)
  }

  _handleClose () {
    // the next connection prepares and announces itself afresh
    this._serving = false
    // an agent that cannot hear judges no one's presence
    this._presence.disconnected()
    this.emit('close')
  }

  _handleOffline () {
    this.emit('offline')
  }

  _handleEnd () {
    this.emit('end')
  }
}

/**
 * Event 'connect'
 *
 * Emitted on successful (re)connection (i.e. connack rc=0).
 *
 * @event VrpcAgent#connect
 * @type {Object}
 * @property {Boolean} sessionPresent - A session from a previous connection is already present
 */

/**
 * Event 'reconnect'
 *
 * Emitted when a reconnect starts.
 *
 * @event VrpcAgent#reconnect
 */

/**
 * Event 'close'
 *
 * Emitted after a disconnection.
 *
 * @event VrpcAgent#close
 */

/**
 * Event 'offline'
 *
 * Emitted when the client goes offline.
 *
 * @event VrpcAgent#offline
 */

/**
 * Event 'error'
 *
 * Emitted when the client cannot connect (i.e. connack rc != 0) or when a
 * parsing error occurs. The following TLS errors will be emitted as an error
 * event:
 *
 * - ECONNREFUSED
 * - ECONNRESET
 * - EADDRINUSE
 * - ENOTFOUND
 *
 * @event VrpcAgent#error
 * @type {Object} Error
 */

/**
 * Event 'end'
 *
 * Emitted when mqtt.Client#end() is called. If a callback was passed to
 * mqtt.Client#end(), this event is emitted once the callback returns.
 *
 * @event VrpcAgent#end
 */

/**
 * Event 'clientGone'
 *
 * Emitted when a tracked VRPC client connection ended: its will arrived,
 * or, after the agent was away from the broker, it did not show itself
 * within the presence window (see the `presenceWindow` option). Listeners
 * receive the connection id (unique per VrpcClient instance) and an info
 * object whose `clientId` is the identity-derived id shared by all
 * connections of one identity (undefined for clients < 3.8.0).
 *
 * @event VrpcAgent#clientGone
 * @type {String} connectionId
 * @type {Object} info
 */

module.exports = VrpcAgent
