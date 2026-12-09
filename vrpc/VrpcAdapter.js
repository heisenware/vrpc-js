/*
__/\\\________/\\\____/\\\\\\\\\______/\\\\\\\\\\\\\_________/\\\\\\\\\_
__\/\\\_______\/\\\__/\\\///////\\\___\/\\\/////////\\\____/\\\////////__
 __\//\\\______/\\\__\/\\\_____\/\\\___\/\\\_______\/\\\__/\\\/___________
  ___\//\\\____/\\\___\/\\\\\\\\\\\/____\/\\\\\\\\\\\\\/__/\\\_____________
   ____\//\\\__/\\\____\/\\\//////\\\____\/\\\/////////___\/\\\_____________
    _____\//\\\/\\\_____\/\\\____\//\\\___\/\\\____________\//\\\____________
     ______\//\\\\\______\/\\\_____\//\\\__\/\\\_____________\///\\\__________
      _______\//\\\_______\/\\\______\//\\\_\/\\\_______________\////\\\\\\\\\_
       ________\///________\///________\///__\///___________________\/////////__

Non-intrusively adapts code and provides access in form of asynchronous remote
procedure calls (RPC).
Author: Dr. Burkhard Heisen (https://github.com/heisenware/vrpc)

Licensed under the MIT License <http://opensource.org/licenses/MIT>.
Copyright (c) 2018 Dr. Burkhard Heisen <burkhard.heisen@heisenware.com>.

Permission is hereby  granted, free of charge, to any  person obtaining a copy
of this software and associated  documentation files (the "Software"), to deal
in the Software  without restriction, including without  limitation the rights
to  use, copy,  modify, merge,  publish, distribute,  sublicense, and/or  sell
copies  of  the Software,  and  to  permit persons  to  whom  the Software  is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE  IS PROVIDED "AS  IS", WITHOUT WARRANTY  OF ANY KIND,  EXPRESS OR
IMPLIED,  INCLUDING BUT  NOT  LIMITED TO  THE  WARRANTIES OF  MERCHANTABILITY,
FITNESS FOR  A PARTICULAR PURPOSE AND  NONINFRINGEMENT. IN NO EVENT  SHALL THE
AUTHORS  OR COPYRIGHT  HOLDERS  BE  LIABLE FOR  ANY  CLAIM,  DAMAGES OR  OTHER
LIABILITY, WHETHER IN AN ACTION OF  CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE  OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

const path = require('path')
const fs = require('fs')
const Ajv = require('ajv')
const caller = require('caller')
const { fileURLToPath } = require('url')
const commentParser = require('./comment-parser')
const EventEmitter = require('events')
const { nanoid } = require('nanoid')
const Registrations = require('./Registrations')
const NamePattern = require('./namePattern')
const FunctionList = require('./functionList')
const wireError = require('./wireError')

// Node before 18.18 / 20.4 has no dispose symbols, and a class's
// [Symbol.asyncDispose]() would become a method named 'undefined'. Node's
// own stand-ins live in the symbol registry, so a class file and the adapter
// meet on one symbol whichever of them installs it first.
if (typeof Symbol.dispose !== 'symbol') {
  Symbol.dispose = Symbol.for('nodejs.dispose')
}
if (typeof Symbol.asyncDispose !== 'symbol') {
  Symbol.asyncDispose = Symbol.for('nodejs.asyncDispose')
}

// The file a relative path is meant from. An ES module's stack frames name
// their file as a URL (`file:///app/agent.mjs`), a CommonJS module's as a
// path: a relative `jsdocPath`, or a class registered by path, was looked
// for under `<working directory>/file:/...` when an ES module asked.
function callerFile (file) {
  return typeof file === 'string' && file.startsWith('file:')
    ? fileURLToPath(file)
    : file
}

// What a module registered by path offers: its class. An ES module that
// Node could `require` (22 and later) hands over its namespace, and one
// compiled to CommonJS its `exports`: the class is the default export.
function classOf (loaded) {
  if (typeof loaded === 'function') return loaded
  return loaded && typeof loaded.default === 'function' ? loaded.default : loaded
}

/**
 * Generates an adapter layer for existing code and enables further VRPC-based
 * communication.
 */
class VrpcAdapter {
  /**
   * Automatically requires .js files for auto-registration.
   *
   * @param {String} dirPath Relative path to start the auto-registration from
   * @param {Number} [maxLevel] Maximum search depth (default: unlimited)
   */
  static addPluginPath (
    dirPath,
    maxLevel = Number.MAX_SAFE_INTEGER,
    currentLevel = 0
  ) {
    const absDirPath = path.isAbsolute(dirPath)
      ? dirPath
      : path.join(callerFile(caller()), '../', dirPath)
    fs.readdirSync(absDirPath).forEach(node => {
      const absNodePath = path.join(absDirPath, node)
      const type = fs.lstatSync(absNodePath)
      if (type.isDirectory() && maxLevel > currentLevel) {
        VrpcAdapter.addPluginPath(absNodePath, maxLevel, currentLevel + 1)
      }
      if (type.isFile() && absNodePath.slice(-3) === '.js') {
        // by its absolute path: a path put together from './' makes a
        // bundler take this whole directory for a module to pack
        require(absNodePath)
      }
    })
  }

  /**
   * Registers existing code and makes it (remotely) callable
   *
   * @param {Any} code Existing code to be registered, can be a class
   * or function object or a relative path to a module
   * @param {Object} [options]
   * @param {Boolean} [options.onlyPublic=true] If true, only registers public
   * functions: none whose name begins with an underscore, and - when the
   * JSDoc is read - none tagged `@private` or `@access private`
   * @param {Boolean} [options.withNew=true] If true, class will be constructed
   * using the `new` operator
   * @param {Object} [options.schema=null] If provided is used to validate ctor
   * parameters (only works if registered code reflects a single class)
   * @param {String|String[]} [options.jsdocPath] if provided, parses
   * documentation and provides it as meta information; a code given by path
   * has its JSDoc read without. A TypeScript source (`.ts`) is read as well.
   * Several sources - the class's own and those of the classes it extends -
   * are read along its prototype chain: a member any class of the chain
   * keeps private stays inside, the nearest class's documentation counts
   * @param {Object.<String, Object>} [options.meta] meta data per function,
   * for code whose source cannot carry it: merged over what the
   * documentation gives, function by function, e.g.
   * `{ read: { nosideeffects: true } }`
   * @param {String[]} [options.include] the functions the class publishes,
   * and no other: by name, for the static and the member function of a name
   * alike. `@nosideeffects` stands for every function the class declares
   * free of side effects, `@create` for making instances by request -
   * `@createShared` and `@createIsolated` for the one kind alone - and
   * `@delete` for deleting them: without these in the list no request
   * makes or deletes an instance (this program still does, with `create`
   * and `delete`). A call of all instances reaches the member functions the
   * list publishes and needs no name. What the list leaves out is not in
   * the class info, and a request for it is answered as for a function the
   * class does not have. A name the class has no function for fails the
   * registration
   * @param {String[]} [options.exclude] the functions the class keeps, read
   * as `include` is: everything else is published, making and deleting
   * instances by request as well unless the list names them
   * (`exclude: ['@createShared']` serves isolated instances only). A
   * registration takes one of the two lists. Both take the protocol's own
   * names as well, each for itself (`__createShared__`,
   * `__createIsolated__`, `__delete__`, `__callAll__`, `__callMatching__`)
   *
   * NOTE: This function currently only supports registration of classes (either
   * when provided as object or when exported on the provided module path)
   */
  static register (code, options = {}) {
    if (typeof code === 'string') {
      const absPath = path.resolve(callerFile(caller()), '../', code)
      const absJsdocPath = /\.([cm]?js|ts)$/.test(absPath) ? absPath : `${absPath}.js`
      const Klass = classOf(require(absPath))
      this._registerClass(Klass, absJsdocPath, options)
    } else {
      const { jsdocPath } = options
      if (jsdocPath) {
        // the file that registers: taken here, a callback is a frame deeper
        const from = callerFile(caller())
        const absJsdocPath = []
          .concat(jsdocPath)
          .map(p => path.resolve(from, '../', p))
        this._registerClass(code, absJsdocPath, { ...options, jsdoc: true })
      } else {
        this._registerClass(code, null, options)
      }
    }
  }

  /**
   * Registers an existing instance and make it (remotely) callable
   *
   * @param {Object} obj The instance to be registered
   * @param {Object} options
   * @param {String} options.className Class name of the instance
   * @param {String} options.instance Name of the instance
   * @param {Boolean} [options.onlyPublic=true] If true, only registers public
   * functions: none whose name begins with an underscore, and - when the
   * JSDoc is read - none tagged `@private` or `@access private`
   * @param {String|String[]} [options.jsdocPath] if provided, parses
   * documentation and provides it as meta information (see `register`)
   * @param {Object.<String, Object>} [options.meta] meta data per function,
   * merged over what the documentation gives (see `register`)
   * @param {String[]} [options.include] the functions the instance
   * publishes, and no other (see `register`). No request makes or deletes a
   * registered instance: `@create`, `@delete` and the like are not for it
   * @param {String[]} [options.exclude] the functions the instance keeps
   * (see `register`)
   */
  static registerInstance (
    obj,
    {
      className,
      instance,
      jsdocPath,
      onlyPublic = true,
      meta: declared = null,
      include,
      exclude
    } = {}
  ) {
    const what = `instance ${JSON.stringify(instance)} of class ${JSON.stringify(className)}`
    const list = FunctionList.of({ include, exclude }, what)
    // the instance's name is no class's, and the class's name no instance's
    VrpcAdapter._assertInstanceName(instance)
    if (!VrpcAdapter._functionRegistry.has(className)) {
      if (className === instance) {
        throw new Error(
          `Invalid instance name: ${JSON.stringify(instance)} is the name of a class`
        )
      }
      VrpcAdapter._assertClassName(className)
    }
    let docs = null
    if (jsdocPath) {
      const from = callerFile(caller())
      const absJsdocPath = []
        .concat(jsdocPath)
        .map(p => path.resolve(from, '../', p))
      docs = VrpcAdapter._readDocsOf(obj.constructor, absJsdocPath)
    }
    let memberFunctions = VrpcAdapter._extractMemberFunctions(obj)
    if (onlyPublic) {
      memberFunctions = VrpcAdapter._onlyPublic(memberFunctions, docs, 'member')
    }
    let meta = VrpcAdapter._composeMeta(obj, docs, declared, memberFunctions)
    if (list) {
      ;({ memberFunctions, meta } = FunctionList.publish(
        list,
        { staticFunctions: [], memberFunctions, meta },
        what
      ))
    }
    const registered = VrpcAdapter._functionRegistry.get(className)
    if (!registered) {
      VrpcAdapter._functionRegistry.set(className, {
        memberFunctions,
        meta,
        Klass: {},
        withNew: false,
        staticFunctions: [],
        schema: null,
        listed: list !== null
      })
      VrpcAdapter._registered(className, null)
    } else if (list) {
      // the class publishes what its registration said: a list that says
      // otherwise would be read by nobody
      const stands = new Set(registered.memberFunctions)
      if (
        stands.size !== memberFunctions.length ||
        memberFunctions.some(name => !stands.has(name))
      ) {
        throw new Error(
          `Cannot register ${what}: the class is registered and publishes other functions than \`${list.option}\` says`
        )
      }
    }
    // a name that was another class's leaves that class
    const replaced = VrpcAdapter._instances.get(instance)
    const moved = !!replaced && replaced.className !== className
    if (moved) VrpcAdapter._instanceGone(instance, replaced)
    VrpcAdapter._instances.set(instance, {
      className,
      instance: obj,
      isIsolated: false,
      told: !!replaced && !moved && replaced.told === true
    })
    VrpcAdapter._instanceNew(instance)
  }

  /*****************************************************
   * convenience interface if used as plug-able factory *
   ******************************************************/

  /**
   * Creates a new instance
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
  static create ({
    className,
    instance = nanoid(8),
    args = [],
    isIsolated = false
  } = {}) {
    const json = { c: className, a: [instance, ...args] }
    const obj = isIsolated
      ? VrpcAdapter._handleCreateIsolated(json)
      : VrpcAdapter._handleCreateShared(json)
    if (json.e) {
      const { message, cause } = json.e
      throw new Error(message, { cause })
    }
    return obj
  }

  /**
   * Deletes an instance: its name is free at once, the adapter takes back
   * every listener it attached, and the object releases what it runs
   * through its `[Symbol.asyncDispose]` or `[Symbol.dispose]` method, which
   * runs in the background here (a remote delete answers once it settled).
   *
   * @param {String|Object} instance Instance (name or object itself) to be deleted
   * @returns {Boolean} True in case of success, false otherwise
   */
  static delete (instance) {
    if (typeof instance === 'string') {
      return VrpcAdapter._delete(instance)
    }
    if (typeof instance === 'object') {
      for (const [k, v] of VrpcAdapter._instances) {
        if (v.instance === instance) return VrpcAdapter._delete(k)
      }
      return false
    }
  }

  /**
   * Retrieves an existing instance by name
   *
   * @param {String} instance Name of the instance to be acquired
   * @returns {Object} The real instance (not a proxy!)
   */
  static getInstance (instance) {
    const entry = VrpcAdapter._instances.get(instance)
    if (entry) return entry.instance
    throw new Error(`Could not find instance: ${instance}`)
  }

  /**
   * Retrieves an array of all available classes (names only)
   *
   * @returns {Array.<String>} Array of class names
   */
  static getAvailableClasses () {
    return VrpcAdapter._getClassesArray()
  }

  /**
   * Provides the names of all currently running instances.
   *
   * @param {String} className Name of class to retrieve the instances for
   * @returns {Array.<String>} Array of instance names
   */
  static getAvailableInstances (className) {
    return VrpcAdapter._getInstancesArray(className)
  }

  static call (jsonString) {
    const json = JSON.parse(jsonString)
    VrpcAdapter._call(json)
    return JSON.stringify(json)
  }

  static onCallback (callback) {
    VrpcAdapter._callback = callback
  }

  /**
   * @typedef {Object.<String, Func>} MetaData Associates meta data to any function
   */

  /**
   * @typedef Func
   * @param {String} description Function description
   * @param {Array.<Param>} params Array of parameter details in order of signature
   * @param {Ret} ret Object associating further information to return value
   */

  /**
   * @typedef {Object} Param
   * @param {String} name Parameter name
   * @param {Boolean} optional Whether parameter is optional
   * @param {String} description Parameter description
   * @param {String} [type] Parameter type
   * @param {Any} [default] The default to be injected when not provided
   * @param {Callback} [callback] The signature of a function-typed
   * parameter, when a `@callback` typedef of that name documents it
   */

  /**
   * @typedef {Object} Callback
   * @param {String} name Typedef name (the parameter's type)
   * @param {String} description Callback description
   * @param {Array.<Param>} params The arguments the function is called with
   */

  /**
   * @typedef {Object} Ret
   * @param {String} description Return value description
   * @param {String} [type] Return value type
   */

  /**
   * Listens to an event of the adapter: `create`, `beforeDelete`,
   * `delete`, `disposeFailed`, `releaseFailed` or `greetFailed` - and what
   * an agent announces by: `register` (`{ className }`: a class was
   * registered, or registered again), `instanceNew` and `instanceGone`
   * (`{ instance, className, isIsolated, owner }`: an instance is there or
   * gone, by whichever door - a request, `create`, `registerInstance`,
   * `delete`)
   *
   * @param {String} eventName The event
   * @param {Function} listener Called with the event's payload
   */
  static on (eventName, listener) {
    VrpcAdapter._emitter.on(eventName, listener)
  }

  static once (eventName, listener) {
    VrpcAdapter._emitter.once(eventName, listener)
  }

  static off (eventName, listener) {
    VrpcAdapter._emitter.off(eventName, listener)
  }

  static removeAllListeners (eventName) {
    VrpcAdapter._emitter.removeAllListeners(eventName)
  }

  // private:

  static _registerClass (
    Klass,
    absJsdocPath = null,
    {
      onlyPublic = true,
      withNew = true,
      schema = null,
      jsdoc = true,
      meta: declared = null,
      include,
      exclude
    } = {}
  ) {
    const what = `class ${JSON.stringify(Klass.name)}`
    const list = FunctionList.of({ include, exclude }, what)
    const previous = VrpcAdapter._functionRegistry.get(Klass.name) || null
    VrpcAdapter._assertSameCode(Klass, previous, what)
    // Get all static static functions
    const docs =
      jsdoc && absJsdocPath
        ? VrpcAdapter._readDocsOf(Klass, [].concat(absJsdocPath))
        : null
    let staticFunctions = VrpcAdapter._extractStaticFunctions(Klass)
    if (onlyPublic) {
      staticFunctions = VrpcAdapter._onlyPublic(staticFunctions, docs, 'static')
    }
    // Inject constructor and destructor
    staticFunctions.push(...FunctionList.PROTOCOL)
    let memberFunctions = VrpcAdapter._extractMemberFunctions(Klass)
    if (onlyPublic) {
      memberFunctions = VrpcAdapter._onlyPublic(memberFunctions, docs, 'member')
    }
    let meta = VrpcAdapter._composeMeta(Klass, docs, declared, [
      ...staticFunctions,
      ...memberFunctions
    ])
    // a list says what of all this the class publishes
    if (list) {
      ;({ staticFunctions, memberFunctions, meta } = FunctionList.publish(
        list,
        { staticFunctions, memberFunctions, meta },
        what
      ))
    }
    VrpcAdapter._assertClassName(Klass.name)
    VrpcAdapter._functionRegistry.set(Klass.name, {
      Klass,
      withNew,
      staticFunctions,
      memberFunctions,
      schema,
      meta,
      listed: list !== null
    })
    VrpcAdapter._registered(Klass.name, previous)
  }

  /**
   * A class that has instances is registered again as the code it is, with
   * other options at most: its instances are objects of the class that was
   * registered, and other code under their name would judge them by
   * functions they do not have. Who changes a class's code deletes its
   * instances first, or restarts the agent. A name that only instances
   * were registered under (`registerInstance`) has no code to compare.
   */
  static _assertSameCode (Klass, previous, what) {
    if (!previous || typeof previous.Klass !== 'function') return
    if (previous.Klass === Klass) return
    const instances = []
    for (const [id, { className }] of VrpcAdapter._instances) {
      if (className === Klass.name) instances.push(id)
    }
    if (instances.length === 0) return
    throw new Error(
      `Cannot register ${what} again with other code while it has instances (${instances
        .slice(0, 5)
        .join(', ')}${instances.length > 5 ? ', ...' : ''}): delete them first`
    )
  }

  /**
   * A class was registered, or registered again: whoever serves this
   * adapter is told (`register`), so that a serving agent offers what the
   * class publishes now. A registration of a function the class published
   * before and no longer does is ended, and its subscribers are told
   * (EV-18): what a class leaves out is not there, for a subscription made
   * earlier either.
   */
  static _registered (className, previous) {
    if (previous) {
      const entry = VrpcAdapter._functionRegistry.get(className)
      const end = { reason: 'no longer offered', by: 'agent' }
      VrpcAdapter._registrations.endFunctions(
        VrpcAdapter._contextKey(className, true),
        func => !entry.staticFunctions.includes(func),
        end
      )
      for (const [id, instance] of VrpcAdapter._instances) {
        if (instance.className !== className) continue
        VrpcAdapter._registrations.endFunctions(
          VrpcAdapter._contextKey(id, false),
          func => !entry.memberFunctions.includes(func),
          end
        )
      }
    }
    VrpcAdapter._emitter.emit('register', { className })
  }

  /**
   * An instance is there, by whichever door it came: whoever serves this
   * adapter is told once (`instanceNew`), so that a serving agent
   * subscribes its requests and lists it.
   */
  static _instanceNew (instanceId) {
    const entry = VrpcAdapter._instances.get(instanceId)
    if (!entry || entry.told) return
    entry.told = true
    VrpcAdapter._emitter.emit('instanceNew', {
      instance: instanceId,
      className: entry.className,
      isIsolated: entry.isIsolated,
      owner: entry.owner
    })
  }

  // an instance that was told of is gone, by whichever door it went
  static _instanceGone (instanceId, entry) {
    if (!entry.told) return
    entry.told = false
    VrpcAdapter._emitter.emit('instanceGone', {
      instance: instanceId,
      className: entry.className,
      isIsolated: entry.isIsolated,
      owner: entry.owner
    })
  }

  /**
   * The public of some functions: none beginning with an underscore, and
   * none the class's JSDoc tags `@private` (when it was read)
   */
  static _onlyPublic (functions, docs, kind) {
    return functions.filter(
      f => !f.startsWith('_') && !(docs && docs.privates[kind].has(f))
    )
  }

  /**
   * The meta data a class publishes: `nosideeffects` on the EventEmitter
   * functions the class publishes as Node made them - they act on the
   * caller's own subscriptions only (the agent never runs the emitter's
   * own `removeAllListeners`) -, what its documentation gives over it, and
   * the meta data declared at registration over both, function by
   * function: `{ on: { nosideeffects: false } }` withdraws a declaration.
   * Of `nosideeffects` only `true` is published. Null when there is none.
   */
  static _composeMeta (code, docs, declared, published) {
    const merged = {}
    // a registered class, or a registered instance
    const proto = code instanceof EventEmitter ? code : code && code.prototype
    if (proto instanceof EventEmitter) {
      for (const name of VrpcAdapter._emitterPublic) {
        if (proto[name] === EventEmitter.prototype[name]) {
          merged[name] = { nosideeffects: true }
        }
      }
    }
    for (const layer of [docs ? docs.meta : {}, declared || {}]) {
      for (const [name, fields] of Object.entries(layer)) {
        merged[name] = { ...merged[name], ...fields }
        if (merged[name].nosideeffects !== true) {
          delete merged[name].nosideeffects
        }
        if (Object.keys(merged[name]).length === 0) delete merged[name]
      }
    }
    const meta = VrpcAdapter._metaOf(merged, published)
    return docs || Object.keys(meta).length > 0 ? meta : null
  }

  /**
   * The meta data of the published functions only: a hidden function's
   * documentation stays inside the agent as well
   */
  static _metaOf (meta, published) {
    return Object.fromEntries(
      Object.entries(meta).filter(
        ([name]) => name === '__createShared__' || published.includes(name)
      )
    )
  }

  /**
   * The documentation of a class read from its sources, along its
   * prototype chain: the class's own comments and those of every class it
   * extends. A function follows the nearest class that defines it: that
   * class's source tells whether it stays inside - TypeScript lets a
   * subclass publish what its base keeps protected -, and when that class
   * does not document it, the documentation of the function it overrides
   * counts, without `nosideeffects`: that promise was made for other code.
   * A function no class of the chain defines, or whose class no source
   * declares, stays inside when any class keeps it private. The
   * constructor's documentation is the class's own.
   *
   * @param {Function} Klass the class
   * @param {String[]} files absolute paths of the sources to read
   * @returns {{ meta: Object, privates: { member: Set, static: Set } }}
   */
  static _readDocsOf (Klass, files) {
    const sources = files.map(file =>
      VrpcAdapter._parseSource(fs.readFileSync(file).toString('utf8'))
    )
    const chain = []
    for (
      let k = Klass;
      typeof k === 'function' && k !== Function.prototype && k !== EventEmitter;
      k = Object.getPrototypeOf(k)
    ) {
      if (k.name) chain.push(k)
    }
    // an anonymous class: every comment counts
    if (chain.length === 0) {
      return VrpcAdapter._mergeDocs(sources.map(s => VrpcAdapter._docsOf(s)))
    }
    // the nearest class first: what its sources document and keep private
    const own = chain.map(k => ({
      ...VrpcAdapter._mergeDocs(sources.map(s => VrpcAdapter._docsOf(s, k.name))),
      declared: sources.some(({ classes }) => classes.has(k.name))
    }))
    // the nearest class defining a function, -1 for none
    const definer = (name, isStatic) =>
      chain.findIndex(k =>
        Object.prototype.hasOwnProperty.call(isStatic ? k : k.prototype, name)
      )
    const privates = { member: new Set(), static: new Set() }
    for (const kind of ['member', 'static']) {
      for (const { privates: hidden } of own) {
        for (const name of hidden[kind]) {
          const at = definer(name, kind === 'static')
          // what a class overrides it no longer decides
          const deciding = at === -1 || !own[at].declared ? own : own.slice(0, at + 1)
          if (deciding.some(o => o.privates[kind].has(name))) {
            privates[kind].add(name)
          }
        }
      }
    }
    const meta = {}
    for (const name of new Set(own.flatMap(o => Object.keys(o.meta)))) {
      if (name === '__createShared__') {
        if (own[0].meta[name]) meta[name] = own[0].meta[name]
        continue
      }
      const documented = own.findIndex(o => o.meta[name])
      const defined = [definer(name, false), definer(name, true)].filter(i => i !== -1)
      const at = defined.length > 0 ? Math.min(...defined) : -1
      const { nosideeffects, ...entry } = own[documented].meta[name]
      meta[name] = at === -1 || at === documented ? own[documented].meta[name] : entry
    }
    return { meta, privates }
  }

  /** The documentation of several sources of one class, the later counting */
  static _mergeDocs (list) {
    const docs = { meta: {}, privates: { member: new Set(), static: new Set() } }
    for (const { meta, privates } of list) {
      Object.assign(docs.meta, meta)
      privates.member.forEach(name => docs.privates.member.add(name))
      privates.static.forEach(name => docs.privates.static.add(name))
    }
    return docs
  }

  /**
   * The meta data of the functions a source documents (see `_readDocs`)
   */
  static _parseComments (content, className) {
    return VrpcAdapter._readDocs(content, className).meta
  }

  /** A source parsed once: its comments, and the classes it declares */
  static _parseSource (content) {
    const classes = new Set()
    for (const line of content.split('\n')) {
      const declared = line.match(commentParser.CLASS_DECLARATION)
      if (declared) classes.add(declared[2])
    }
    return {
      comments: commentParser(content, { assocFunctions: true }),
      classes
    }
  }

  /**
   * Reads the JSDoc of a class's source: the meta data of its functions, and
   * the functions tagged `@private` (or `@access private`) or, in a
   * TypeScript source, declared `private` or `protected` - documented or
   * not -, which stay off its class info and so cannot be called. A
   * function tagged `@nosideeffects` carries `nosideeffects: true` in its
   * meta data, one tagged `@deprecated` carries `deprecated`: the tag's
   * text, or `true` when it has none. A comment counts for the class whose body it is in; in a
   * source that declares no class, and when no class name is given, every
   * comment counts.
   *
   * @param {String} content the source
   * @param {String} [className] the class to read the documentation of
   * @returns {{ meta: Object, privates: { member: Set, static: Set } }}
   */
  static _readDocs (content, className) {
    return VrpcAdapter._docsOf(VrpcAdapter._parseSource(content), className)
  }

  /**
   * What `@deprecated` says of a function: its text, on one line, or `true`
   * for the bare tag; undefined without the tag.
   */
  static _deprecationOf (tags) {
    const tag = tags.find(({ tag }) => tag === 'deprecated')
    if (!tag) return undefined
    const text = (tag.source || '')
      .replace(/^@deprecated/, '')
      .replace(/\s+/g, ' ')
      .trim()
    return text || true
  }

  /** The documentation of a class in a parsed source (see `_readDocs`) */
  static _docsOf ({ comments: parsed, classes }, className) {
    const comments = parsed.filter(
      ({ functionName, className: owner }) =>
        !functionName ||
        className === undefined ||
        owner === className ||
        (!owner && classes.size === 0)
    )
    const privates = { member: new Set(), static: new Set() }
    comments.forEach(({ tags, functionName, isStatic, className: owner, access }) => {
      if (!functionName || functionName === 'constructor' || !tags) return
      const hidden =
        access === 'private' ||
        access === 'protected' ||
        tags.some(
          ({ tag, name }) =>
            tag === 'private' || (tag === 'access' && name === 'private')
        )
      if (!hidden) return
      if (owner) {
        privates[isStatic ? 'static' : 'member'].add(functionName)
      } else {
        privates.member.add(functionName)
        privates.static.add(functionName)
      }
    })
    const meta = {}
    const paramsOf = tags =>
      tags
        .filter(
          ({ tag }) => tag === 'param' || tag === 'arg' || tag === 'argument'
        )
        .map(({ name, optional, description, type, default: defaultValue }) => {
          return { name, optional, description, type, defaultValue }
        })
    // `@callback Name` blocks document the signature of a function-typed
    // parameter; a parameter whose type names one carries it as `callback`
    const callbacks = {}
    comments.forEach(({ tags, description }) => {
      const typedef = tags && tags.find(({ tag }) => tag === 'callback')
      if (!typedef || !typedef.name) return
      callbacks[typedef.name] = {
        name: typedef.name,
        description,
        params: paramsOf(tags)
      }
    })
    comments.forEach(({ tags, description, functionName, declaration }) => {
      // a member TypeScript declares private without a doc comment
      // documents nothing
      if (declaration) return
      if (tags && tags.some(({ tag }) => tag === 'callback')) return
      if (functionName) {
        if (tags) {
          const params = paramsOf(tags).map(param =>
            callbacks[param.type]
              ? { ...param, callback: callbacks[param.type] }
              : param
          )
          let ret = tags.filter(
            ({ tag }) => tag === 'returns' || tag === 'return'
          )
          if (ret.length === 1) {
            const { source, type } = ret[0]
            const description = source.split(' ').splice(2).join(' ')
            ret = { description, type }
          } else {
            ret = null
          }
          if (functionName === 'constructor') {
            const modified = [
              {
                name: 'instanceName',
                optional: false,
                description: 'Name of the instance to be created',
                type: 'string',
                defaultValue: undefined
              },
              ...params
            ]
            meta.__createShared__ = { description, params: modified, ret }
          } else {
            meta[functionName] = { description, params, ret }
            // JSDoc's own tag for a function whose call changes nothing
            // another caller, a device or storage could observe
            if (tags.some(({ tag }) => tag === 'nosideeffects')) {
              meta[functionName].nosideeffects = true
            }
          }
          // a function on its way out says so, and what to use instead
          const deprecated = VrpcAdapter._deprecationOf(tags)
          if (deprecated !== undefined) {
            meta[functionName === 'constructor' ? '__createShared__' : functionName]
              .deprecated = deprecated
          }
        }
      }
    })
    return { meta, privates }
  }

  /**
   * Handles one request in place: the answer lands on `json` as `r` or `e`.
   * Every request is answered - a malformed one, an unknown context or
   * function with an error - so no caller waits for its timeout.
   *
   * @returns {Boolean} Whether the call took subscriptions of its sender,
   * whose presence the agent then watches
   */
  static _call (json) {
    this._mustTrackClient = false // reset client tracking flag
    // the answer is what the call yields, never what the request brought
    delete json.r
    delete json.e
    try {
      // a request without arguments has none
      if (json.a === undefined) json.a = []
      if (!Array.isArray(json.a)) {
        throw new Error('The arguments of a request must be an array')
      }
      VrpcAdapter._dispatch(json)
    } catch (err) {
      json.e = VrpcAdapter._error(err)
    }
    // if we took a listener on board we must tell our caller such that
    // things can be cleaned up later.
    return this._mustTrackClient
  }

  static _dispatch (json) {
    VrpcAdapter._assertListed(json)
    switch (json.f) {
      case '__createIsolated__':
        VrpcAdapter._handleCreateIsolated(json)
        break
      case '__createShared__':
        VrpcAdapter._handleCreateShared(json)
        break
      case '__callAll__':
        VrpcAdapter._handleCallAll(json)
        break
      case '__callMatching__':
        VrpcAdapter._handleCallMatching(json)
        break
      case '__delete__':
        VrpcAdapter._handleDelete(json)
        break
      case '__unsubscribe__':
        VrpcAdapter._handleUnsubscribe(json)
        break
      case '__registrations__':
        VrpcAdapter._handleRegistrations(json)
        break
      case '__end__':
        VrpcAdapter._handleEnd(json)
        break
      default:
        // this call may have the side-effect of taking a listener on board
        VrpcAdapter._handleCall(json)
    }
  }

  /**
   * Refuses a request for one of the protocol's own functions that the
   * class's list leaves out (CALL-1): it is answered as for a function the
   * class does not have. A class registered without a list publishes them
   * all. The agent's own housekeeping passes as VrpcAdapter.LOCAL_SENDER,
   * and `create` and `delete` of this program never come here: a call
   * inside the process is no request.
   */
  static _assertListed (json) {
    if (!FunctionList.PROTOCOL.includes(json.f)) return
    if (json.s === VrpcAdapter.LOCAL_SENDER) return
    const entry = VrpcAdapter._functionRegistry.get(json.c)
    if (!entry || !entry.listed || entry.staticFunctions.includes(json.f)) return
    throw new Error(`Could not find function: ${json.f}`)
  }

  // an error as it travels: `{ message, cause? }`, whatever was thrown
  static _error (err) {
    return wireError(err)
  }

  /**
   * Whether a request may call a function: only what the class info lists
   * is reachable - a member function of the instance's class, or a static
   * function of the class. Anything else an object happens to have (an
   * EventEmitter's `emit`, a private helper) stays inside the agent.
   */
  static _isPublished (className, func, isStatic) {
    const entry = VrpcAdapter._functionRegistry.get(className)
    if (!entry) return false
    const published = isStatic ? entry.staticFunctions : entry.memberFunctions
    return published.includes(func)
  }

  /**
   * Refuses a request on an isolated instance that belongs to another
   * connection. An isolated instance created over the wire remembers the
   * connection that created it (the request's sender) and answers that
   * connection alone; one the agent created itself has no owner and is
   * open. The agent's own housekeeping passes as VrpcAdapter.LOCAL_SENDER,
   * which no wire message can carry.
   */
  static _assertOwner (entry, json, instanceId) {
    if (!entry || !entry.isIsolated || entry.owner === undefined) return
    if (json.s === VrpcAdapter.LOCAL_SENDER || json.s === entry.owner) return
    throw new Error(
      `Instance '${instanceId}' is isolated to another connection`
    )
  }

  /**
   * An instance name is one topic level of its own: a non-empty string
   * without `/`, `+`, `#` or `*` (which would read as a pattern), and never
   * `__static__`, which stands for the class in a request topic.
   *
   * Nor is it the name of a class: a request names its context by one level
   * of its topic, and a class of that name would take every request meant
   * for the instance - one on `<agent>/Other/Auth/<function>` would call a
   * static function of `Auth`, though a broker authorized class `Other`.
   */
  static _assertInstanceName (name) {
    if (
      typeof name !== 'string' ||
      name.length === 0 ||
      /[/+#*]/.test(name) ||
      name === '__static__'
    ) {
      throw new Error(`Invalid instance name: ${JSON.stringify(name)}`)
    }
    if (VrpcAdapter._functionRegistry.has(name)) {
      throw new Error(
        `Invalid instance name: ${JSON.stringify(name)} is the name of a class`
      )
    }
  }

  // a class never takes the name of an instance (see _assertInstanceName)
  static _assertClassName (name) {
    if (VrpcAdapter._instances.has(name)) {
      throw new Error(
        `Cannot register class ${JSON.stringify(name)}: an instance has that name`
      )
    }
  }

  static _handleCreateIsolated (json) {
    let instance
    try {
      const className = json.c
      const [instanceId, ...args] = json.a
      VrpcAdapter._assertInstanceName(instanceId)
      const existing = VrpcAdapter._instances.get(instanceId)
      if (existing) {
        // an id is never re-homed: a shared instance stays shared, an
        // isolated one keeps its owner
        if (!existing.isIsolated) {
          throw new Error(`Instance '${instanceId}' exists as a shared instance`)
        }
        VrpcAdapter._assertOwner(existing, json, instanceId)
        json.r = instanceId
        return existing.instance
      }
      instance = VrpcAdapter._create(className, instanceId, ...args)
      VrpcAdapter._instances.set(instanceId, {
        instance,
        className,
        isIsolated: true,
        // undefined for instances the agent creates itself (open)
        owner: typeof json.s === 'string' ? json.s : undefined
      })
      VrpcAdapter._emitter.emit('create', {
        args,
        className,
        isIsolated: true,
        instance: instanceId
      })
      // a listener of 'create' may refuse the instance: told is what stays
      VrpcAdapter._instanceNew(instanceId)
      json.r = instanceId
    } catch (err) {
      json.e = VrpcAdapter._error(err)
    }
    return instance
  }

  static _handleCreateShared (json) {
    let instance
    try {
      const className = json.c
      const [instanceId, ...args] = json.a
      VrpcAdapter._assertInstanceName(instanceId)
      const existing = VrpcAdapter._instances.get(instanceId)
      if (existing) {
        // an id is never re-homed: an isolated instance stays isolated
        if (existing.isIsolated) {
          throw new Error(`Instance '${instanceId}' exists as an isolated instance`)
        }
        // a create of a name that exists returns it unchanged: its class
        // and arguments stay, and nothing announces it (no 'create' event)
        json.r = instanceId
        return existing.instance
      }
      instance = VrpcAdapter._create(className, instanceId, ...args)
      VrpcAdapter._instances.set(instanceId, {
        instance,
        className,
        isIsolated: false
      })
      json.r = instanceId
      VrpcAdapter._emitter.emit('create', {
        args,
        className,
        isIsolated: false,
        instance: instanceId
      })
      // a listener of 'create' may refuse the instance: told is what stays
      VrpcAdapter._instanceNew(instanceId)
    } catch (err) {
      json.e = VrpcAdapter._error(err)
    }
    return instance
  }

  // `a` = [function, ...arguments]: every shared instance of the class (ALL-1)
  static _handleCallAll (json) {
    const [func, ...args] = json.a
    VrpcAdapter._callAll(json, func, args, () => true)
  }

  // `a` = [selection, function, ...arguments]: the shared instances whose
  // name the selection matches, a pattern or a list of them (ALL-4, ALL-5)
  static _handleCallMatching (json) {
    const [selection, func, ...args] = json.a
    if (!NamePattern.isSelection(selection)) {
      json.e = {
        message: `Invalid selection: ${JSON.stringify(selection)} (a pattern or a list of them)`
      }
      return
    }
    VrpcAdapter._callAll(json, func, args, id =>
      NamePattern.selects(selection, id)
    )
  }

  // calls a function on the shared instances of a class `chosen` takes, and
  // answers one entry per instance (ALL-2)
  static _callAll (json, func, args, chosen) {
    try {
      const calls = []
      const subscribes = Registrations.carriesEventIds(args)
      // a remover carrying ids never reaches the class (see Registrations)
      const withdraws = subscribes && Registrations.isRemover(func, json.v)
      if (!withdraws && !VrpcAdapter._isPublished(json.c, func, false)) {
        throw new Error(`Could not find function: ${func}`)
      }
      // what the instance's callbacks unwrap from: the function and its
      // arguments, as a __callAll__ request carries them
      const asCallAll = { ...json, a: [func, ...args] }
      for (const [
        id,
        { className, instance, isIsolated }
      ] of VrpcAdapter._instances) {
        // isolated instances never take part
        if (className !== json.c || isIsolated || !chosen(id)) continue
        // one answer per instance: `{ id, val }`, or `{ id, err }` with the
        // error as it travels
        try {
          let val
          if (subscribes) {
            val = VrpcAdapter._subscribe(json, {
              contextKey: id,
              contextName: id,
              target: instance,
              func,
              args,
              isCallAll: true
            }).value
          } else {
            const unwrapped = VrpcAdapter._unwrapArguments(asCallAll, id)
            val = instance[func].apply(instance, unwrapped.slice(1))
            val = VrpcAdapter.sanitizeEventListenerReturnValues(val)
          }
          calls.push(
            VrpcAdapter._isPromise(val)
              ? val.then(
                x => ({ id, val: x }),
                err => ({ id, err: VrpcAdapter._error(err) })
              )
              : { id, val }
          )
        } catch (err) {
          calls.push({ id, err: VrpcAdapter._error(err) })
        }
      }
      this._handlePromise(
        json,
        Promise.allSettled(calls).then(result =>
          result.filter(x => x.status === 'fulfilled').map(x => x.value)
        )
      )
    } catch (err) {
      json.e = VrpcAdapter._error(err)
    }
  }

  static sanitizeEventListenerReturnValues (ret) {
    return Registrations.sanitize(ret)
  }

  /**
   * The book key of a request's context: an instance id, or the class for
   * static functions (kept apart from an instance of the same name).
   */
  static _contextKey (context, isStatic) {
    return isStatic ? `\u0000${context}` : context
  }

  // a class name addresses the class, as in _handleCall
  static _isStaticContext (context) {
    return VrpcAdapter._functionRegistry.has(context)
  }

  /**
   * A call carrying subscription ids: one registration per context,
   * function and arguments, shared by every subscription (see
   * Registrations).
   */
  static _subscribe (
    json,
    { contextKey, contextName, target, func, args, isCallAll = false }
  ) {
    const result = VrpcAdapter._registrations.call({
      json,
      contextKey,
      contextName,
      target,
      func,
      args,
      isCallAll,
      speaks: VrpcAdapter._speaksFor(contextName),
      makeCallback: eventId =>
        VrpcAdapter._generateCallback({
          clientId: json.s,
          isCallAll,
          instanceId: contextName,
          eventId,
          receiverVersion: json.v
        })
    })
    // a subscriber is tracked: its going withdraws what it holds
    if (result.ids.length > 0) VrpcAdapter._mustTrackClient = true
    return result
  }

  /**
   * `__unsubscribe__ [id, ...]`: withdraws the sender's subscriptions
   * wherever they are held; an entry `{ id, context }` withdraws that id
   * on that instance only (one instance of a callAll subscription).
   * Answers true.
   */
  static _handleUnsubscribe (json) {
    VrpcAdapter._registrations.unsubscribe(json.a || [], json.s)
    json.r = true
  }

  /**
   * `__registrations__`: lists the registrations of an instance or (on the
   * static topic) a class.
   */
  static _handleRegistrations (json) {
    try {
      const isStatic = VrpcAdapter._isStaticContext(json.c)
      if (!isStatic) {
        VrpcAdapter._assertOwner(VrpcAdapter._instances.get(json.c), json, json.c)
      }
      json.r = VrpcAdapter._registrations.list(
        VrpcAdapter._contextKey(json.c, isStatic)
      )
    } catch (err) {
      json.e = VrpcAdapter._error(err)
    }
  }

  /**
   * `__end__ [function, args, by]`: ends one registration for all its
   * subscriptions, which are told who ended it. Answers whether it existed.
   */
  static _handleEnd (json) {
    try {
      const isStatic = VrpcAdapter._isStaticContext(json.c)
      if (!isStatic) {
        VrpcAdapter._assertOwner(VrpcAdapter._instances.get(json.c), json, json.c)
      }
      const [func, args = [], by = null] = json.a || []
      json.r = VrpcAdapter._registrations.end(
        VrpcAdapter._contextKey(json.c, isStatic),
        func,
        args,
        by
      )
    } catch (err) {
      json.e = VrpcAdapter._error(err)
    }
  }

  static _handleDelete (json) {
    try {
      const instance = json.a[0] // first arg is instance to be deleted
      const entry = VrpcAdapter._instances.get(instance)
      // a delete names the instance's own class: the class info of that
      // class is what announces it gone
      if (entry && entry.className !== json.c && json.s !== VrpcAdapter.LOCAL_SENDER) {
        throw new Error(`Instance '${instance}' is not of class '${json.c}'`)
      }
      VrpcAdapter._assertOwner(entry, json, instance)
      VrpcAdapter._emitter.emit('beforeDelete', {
        instance,
        className: json.c
      })
      const { ended, disposed } = VrpcAdapter._end(instance)
      VrpcAdapter._emitter.emit('delete', {
        instance,
        className: json.c
      })
      // a delete answers once the object released what it runs, so that a
      // constructor right after it never meets a port or a session the old
      // object still holds; the agent's own housekeeping awaits no answer
      if (disposed && json.s !== VrpcAdapter.LOCAL_SENDER) {
        VrpcAdapter._handlePromise(json, disposed.then(() => ended))
      } else json.r = ended
    } catch (err) {
      json.e = VrpcAdapter._error(err)
    }
  }

  static _handleCall (json) {
    // an isolated instance answers its creating connection only
    try {
      VrpcAdapter._assertOwner(VrpcAdapter._instances.get(json.c), json, json.c)
    } catch (err) {
      json.e = VrpcAdapter._error(err)
      return
    }
    // special case: removeAllListeners withdraws the caller's subscriptions
    // of that event - the emitter itself is never touched, it holds other
    // clients' and its own listeners
    if (json.f === 'removeAllListeners') {
      const isStatic = VrpcAdapter._isStaticContext(json.c)
      VrpcAdapter._registrations.withdrawEvent(
        VrpcAdapter._contextKey(json.c, isStatic),
        json.a[0],
        json.s
      )
      json.r = true
      return
    }
    // an unknown context fails before its arguments are unwrapped: a
    // listener registered for a name that does not exist would outlive the
    // failed call and pass for attached once the name is created
    if (
      !VrpcAdapter._functionRegistry.has(json.c) &&
      !VrpcAdapter._instances.has(json.c)
    ) {
      throw new Error(`Could not find context: ${json.c}`)
    }
    // Check whether context is a registered class (function is static)
    const classEntry = VrpcAdapter._functionRegistry.get(json.c)
    const isStatic = classEntry !== undefined
    let target
    let className = json.c
    if (isStatic) {
      target = classEntry.Klass
    } else {
      const entry = VrpcAdapter._instances.get(json.c)
      if (entry === undefined) {
        throw new Error(`Could not find context: ${json.c}`)
      }
      target = entry.instance
      className = entry.className
    }
    const carriesIds = Registrations.carriesEventIds(json.a)
    // only what the class info lists is called; a remover carrying ids never
    // reaches the class (see Registrations)
    if (
      !(carriesIds && Registrations.isRemover(json.f, json.v)) &&
      !VrpcAdapter._isPublished(className, json.f, isStatic)
    ) {
      throw new Error(`Could not find function: ${json.f}`)
    }
    // a call carrying subscription ids subscribes (or withdraws)
    if (carriesIds) {
      try {
        const { value } = VrpcAdapter._subscribe(json, {
          contextKey: VrpcAdapter._contextKey(json.c, isStatic),
          contextName: json.c,
          target,
          func: json.f,
          args: json.a
        })
        if (VrpcAdapter._isPromise(value)) {
          this._handlePromise(json, value)
        } else json.r = value
      } catch (err) {
        json.e = VrpcAdapter._error(err)
      }
      return
    }
    const unwrapped = VrpcAdapter._unwrapArguments(json)
    // special case: removing a listener the adapter does not hold (the
    // client's subscription outlived a restart of this agent, or it sent
    // no listener at all) - nothing to remove, and the instance's
    // EventEmitter would throw on a listener that is not a function. Only
    // a call with a listener slot is such a remover: a class's own off()
    // (a lamp, a relay) takes no event and no listener and is called
    if (
      (json.f === 'off' || json.f === 'removeListener') &&
      unwrapped.length >= 2 &&
      typeof unwrapped[1] !== 'function'
    ) {
      json.r = true
      return
    }
    // TODO Think about whether to do live checking (like here) or
    // rather sticking to those functions registered before...
    if (!VrpcAdapter._isFunction(target[json.f])) {
      throw new Error(`Could not find function: ${json.f}`)
    }
    try {
      let ret = isStatic
        ? target[json.f].apply(null, unwrapped)
        : target[json.f].apply(target, unwrapped)
      if (!isStatic) ret = VrpcAdapter.sanitizeEventListenerReturnValues(ret)
      // check if function returns promise
      if (VrpcAdapter._isPromise(ret)) {
        this._handlePromise(json, ret)
      } else json.r = ret
    } catch (err) {
      json.e = VrpcAdapter._error(err)
    }
  }

  static _create (className, instanceId, ...args) {
    const entry = VrpcAdapter._instances.get(instanceId)
    if (entry) return entry.instance
    const { Klass, withNew, schema } = VrpcAdapter._getClassEntry(className)
    if (schema !== null) {
      VrpcAdapter._validate(schema, ...args)
    }
    if (withNew) return new Klass(...args)
    return Klass(...args)
  }

  static _delete (instanceId) {
    return VrpcAdapter._end(instanceId).ended
  }

  /**
   * Ends an instance - the one teardown behind every door (a remote delete,
   * the auto-delete of an isolated instance whose client went, an
   * in-process delete). Node has no destructor, so an object that runs a
   * clock or holds a connection lives on as long as anything reaches it;
   * ending it takes three steps:
   * 1. its name is free at once: no call reaches the object any more;
   * 2. the adapter forgets the instance's registrations (their listeners
   *    are silent from now on, see Registrations); it releases them itself
   *    only for an object without a dispose method (legacy), and always
   *    takes back what it attached through Node's own `on`;
   * 3. the object releases what it runs through the ECMAScript dispose
   *    protocol, `[Symbol.asyncDispose]` or else `[Symbol.dispose]`.
   * Its subscribers learn the loss from the class info (instance gone),
   * which a serving agent publishes for every door alike (`instanceGone`).
   *
   * @returns {Object} `{ ended, disposed }`: whether the name was known, and
   * a promise when an asynchronous dispose is under way (it never rejects)
   */
  static _end (instanceId) {
    const entry = VrpcAdapter._instances.get(instanceId)
    if (!entry) return { ended: false, disposed: null }
    VrpcAdapter._instances.delete(instanceId)
    VrpcAdapter._instanceGone(instanceId, entry)
    const { instance } = entry
    VrpcAdapter._registrations.forgetContext(instanceId, {
      release: !(
        VrpcAdapter._isFunction(instance[Symbol.asyncDispose]) ||
        VrpcAdapter._isFunction(instance[Symbol.dispose])
      )
    })
    return { ended: true, disposed: VrpcAdapter._dispose(instanceId, entry) }
  }

  /**
   * Runs the object's dispose method. A dispose that fails or outlasts
   * VrpcAdapter.DISPOSE_TIMEOUT is reported (event 'disposeFailed') and
   * never thrown: the instance is gone either way.
   *
   * @returns {Promise|null} Settles when an asynchronous dispose is done
   */
  static _dispose (instanceId, { instance, className }) {
    const fail = error =>
      VrpcAdapter._emitter.emit('disposeFailed', {
        instance: instanceId,
        className,
        error
      })
    let result
    try {
      if (VrpcAdapter._isFunction(instance[Symbol.asyncDispose])) {
        result = instance[Symbol.asyncDispose]()
      } else if (VrpcAdapter._isFunction(instance[Symbol.dispose])) {
        result = instance[Symbol.dispose]()
      }
    } catch (err) {
      fail(err)
      return null
    }
    if (!VrpcAdapter._isPromise(result)) return null
    let timer
    const bound = new Promise(resolve => {
      timer = setTimeout(() => {
        fail(
          new Error(
            `dispose did not settle within ${VrpcAdapter.DISPOSE_TIMEOUT} ms`
          )
        )
        resolve()
      }, VrpcAdapter.DISPOSE_TIMEOUT)
    })
    const settled = result.then(
      () => {},
      err => fail(err)
    )
    return Promise.race([settled, bound]).then(() => clearTimeout(timer))
  }

  /**
   * A client connection went: every subscription it held is withdrawn, and
   * a registration whose last subscription that was is released.
   */
  static _unregisterClient (clientId) {
    VrpcAdapter._registrations.withdrawClient(clientId)
  }

  static _validate (schema, params) {
    if (!VrpcAdapter._ajv) {
      VrpcAdapter._ajv = new Ajv({ useDefaults: true })
    }
    const valid = VrpcAdapter._ajv.validate(schema, params)
    if (!valid) throw new Error(VrpcAdapter._ajv.errorsText())
  }

  // the arguments of a plain call: `__f__` ids become one-shot callbacks
  static _unwrapArguments (json, instanceId) {
    const clientId = json.s
    // if we came from a "callAll" we will have an instanceId defined
    // things are different for callAll as we have to dispatch the instanceIds
    const isCallAll = instanceId !== undefined
    const context = isCallAll ? instanceId : json.c
    const args = isCallAll ? json.a.slice(1) : json.a
    const func = isCallAll ? json.a[0] : json.f
    const unwrapped = isCallAll ? [func] : []
    for (const arg of args) {
      if (typeof arg === 'string' && arg.startsWith('__f__')) {
        unwrapped.push(
          this._generateCallback({
            clientId,
            isCallAll,
            instanceId: context,
            eventId: arg,
            receiverVersion: json.v
          })
        )
      } else {
        unwrapped.push(arg)
      }
    }
    return unwrapped
  }

  /**
   * Whether the object under `instanceId` is still the one the adapter saw
   * when it built a listener or a callback for it: a deleted instance never
   * speaks on the bus again, even when its class kept the listener
   * or its clock kept running. A static context (a class name) has no
   * object and always speaks.
   */
  static _speaksFor (instanceId) {
    const entry = VrpcAdapter._instances.get(instanceId)
    if (!entry) return () => true
    const { instance } = entry
    return () => {
      const live = VrpcAdapter._instances.get(instanceId)
      return live !== undefined && live.instance === instance
    }
  }

  static _generateCallback ({
    eventId,
    clientId,
    instanceId,
    isCallAll,
    receiverVersion
  }) {
    const speaks = VrpcAdapter._speaksFor(instanceId)
    return (...innerArgs) => {
      if (!speaks()) return
      // "callAll" event notifications expect the instanceId as first argument
      const a = isCallAll ? [instanceId, ...innerArgs] : [...innerArgs]
      // the receiver's protocol version: whether it can be told of a
      // callback that cannot travel (CALL-10)
      VrpcAdapter._callback({ a, s: clientId, i: eventId, receiverVersion })
    }
  }

  /**
   * Answers a promise twice: at once with `r: '__p__<f>-<nonce>-<n>'`, and
   * once it settled with a second answer under that id, `{ s, i, r }` or
   * `{ s, i, e }`. A client waits for the second answer under the bare id,
   * whichever agent sends it: the nonce keeps the ids of two agents apart,
   * whose counters may well stand at the same value.
   */
  static _handlePromise (json, promise) {
    const cid = VrpcAdapter._correlationId++ % Number.MAX_SAFE_INTEGER
    const id = `__p__${json.f}-${VrpcAdapter._promiseNonce}-${cid}`
    const { s } = json
    json.r = id
    promise.then(
      r => VrpcAdapter._callback({ s, i: id, r }),
      err => VrpcAdapter._callback({ s, i: id, e: VrpcAdapter._error(err) })
    )
  }

  static _getClassEntry (className) {
    const entry = VrpcAdapter._functionRegistry.get(className)
    if (!entry) {
      throw new Error(`"${className}" is not a registered class`)
    }
    return entry
  }

  static _isFunction (obj) {
    if (obj) {
      const ident = {}.toString.call(obj)
      return ident === '[object Function]' || ident === '[object AsyncFunction]'
    }
    return false
  }

  static _isClass (obj) {
    return (
      !!obj && typeof obj === 'function' && /^\s*class\s+/.test(obj.toString())
    )
  }

  static _isPromise (obj) {
    return (
      !!obj &&
      (typeof obj === 'object' || typeof obj === 'function') &&
      typeof obj.then === 'function'
    )
  }

  static _extractMemberFunctions (klass) {
    let klass_ = klass
    let fs = []
    // Node's EventEmitter offers subscribing, withdrawing and once to
    // clients; emit (anyone could fake an event to every subscriber, or emit
    // 'error' and end the agent) and its internals stay inside the class
    const isEmitter =
      klass instanceof EventEmitter ||
      (!!klass.prototype && klass.prototype instanceof EventEmitter)
    const published = (names, level) => {
      if (level === EventEmitter.prototype) {
        return names.filter(x => VrpcAdapter._emitterPublic.has(x))
      }
      return isEmitter ? names.filter(x => x !== 'emit') : names
    }
    do {
      if (klass_.prototype) {
        const funcs = Object.getOwnPropertyNames(klass_.prototype).filter(
          x =>
            !VrpcAdapter._blackList.has(x) &&
            this._isFunction(klass_.prototype[x])
        )
        fs = [...fs, ...published(funcs, klass_.prototype)]
      } else {
        const funcs = Object.getOwnPropertyNames(klass_).filter(
          x => !VrpcAdapter._blackList.has(x) && this._isFunction(klass_[x])
        )
        fs = [...fs, ...published(funcs, klass_)]
      }
      klass_ = Object.getPrototypeOf(klass_)
    } while (klass_)
    // Filter out all duplicates
    return Array.from(new Set(fs))
  }

  static _extractStaticFunctions (klass) {
    let klass_ = klass
    let fs = []
    do {
      // EventEmitter's own statics are Node helpers, not the class's API
      if (klass_ !== EventEmitter) {
        fs = [
          ...fs,
          ...Object.getOwnPropertyNames(klass_).filter(prop => {
            const desc = Object.getOwnPropertyDescriptor(klass_, prop)
            return !!desc && typeof desc.value === 'function'
          })
        ]
      }
      klass_ = Object.getPrototypeOf(klass_)
    } while (klass_ && klass_.name)
    // Filter out all duplicates
    return Array.from(new Set(fs))
  }

  static _getClassesArray () {
    return Array.from(VrpcAdapter._functionRegistry.keys())
  }

  static _getInstancesArray (className) {
    const instances = []
    VrpcAdapter._instances.forEach((v, k) => {
      if (v.className === className && !v.isIsolated) instances.push(k)
    })
    return instances
  }

  static _getMemberFunctionsArray (className) {
    const entry = VrpcAdapter._functionRegistry.get(className)
    if (entry) return entry.memberFunctions
    return []
  }

  static _getStaticFunctionsArray (className) {
    const entry = VrpcAdapter._functionRegistry.get(className)
    if (entry) return entry.staticFunctions
    return []
  }

  static _getMetaData (className) {
    const entry = VrpcAdapter._functionRegistry.get(className)
    if (entry && entry.meta) return entry.meta
    return {}
  }
}

/**
 * Event 'create'
 *
 * Emitted once an instance was created. A create of a name that exists
 * returns that instance and emits nothing.
 *
 * @event VrpcAdapter#create
 * @type {Object}
 * @property {String} className The class name of the create instance
 * @property {String} instance The instance name
 * @property {Array.<Any>} args The constructor arguments
 */

/**
 * Event 'beforeDelete'
 *
 * Emitted when a deletion through the agent begins, while the instance can
 * still be reached
 *
 * @event VrpcAdapter#beforeDelete
 * @type {Object}
 * @property {String} className The class name of the instance
 * @property {String} instance The instance name
 */

/**
 * Event 'delete'
 *
 * Emitted once an instance was deleted through the agent (a client's delete,
 * or an isolated instance whose owner went)
 *
 * @event VrpcAdapter#delete
 * @type {Object}
 * @property {String} className The class name of the deleted instance
 * @property {String} instance The instance name
 */

/**
 * Event 'disposeFailed'
 *
 * Emitted when the dispose method of a deleted instance throws, rejects or
 * does not settle within VrpcAdapter.DISPOSE_TIMEOUT. The instance is gone
 * regardless.
 *
 * @event VrpcAdapter#disposeFailed
 * @type {Object}
 * @property {String} className The class name of the deleted instance
 * @property {String} instance The instance name
 * @property {Error} error What went wrong
 */

/**
 * Event 'releaseFailed'
 *
 * Emitted when the release of an event registration threw or rejected; the
 * registration is gone anyway
 *
 * @event VrpcAdapter#releaseFailed
 * @type {Object}
 * @property {String} context The instance (or class) of the registration
 * @property {String} function The event function
 * @property {Array.<Any>} args Its arguments, without handlers
 * @property {Error} error What went wrong
 */

/**
 * Event 'greetFailed'
 *
 * Emitted when a registration's greeting threw or rejected; the subscriber
 * stays subscribed
 *
 * @event VrpcAdapter#greetFailed
 * @type {Object}
 * @property {String} context The instance (or class) of the registration
 * @property {String} function The event function
 * @property {Array.<Any>} args Its arguments, without handlers
 * @property {Error} error What went wrong
 */

// Initialize static members
VrpcAdapter._functionRegistry = new Map()
VrpcAdapter._instances = new Map()
VrpcAdapter._emitter = new EventEmitter()
VrpcAdapter._correlationId = 0
// tells this process's promise ids from those of every other agent
VrpcAdapter._promiseNonce = nanoid(8)
// the event registrations of every context and their subscriptions
VrpcAdapter._registrations = new Registrations({
  publish: message => VrpcAdapter._callback(message),
  emit: (event, payload) => VrpcAdapter._emitter.emit(event, payload)
})
// the longest a delete waits for the dispose method of its instance
VrpcAdapter.DISPOSE_TIMEOUT = 10000
// the EventEmitter functions published to clients
VrpcAdapter._emitterPublic = new Set([
  'on',
  'addListener',
  'off',
  'removeListener',
  'once',
  'removeAllListeners'
])
VrpcAdapter._blackList = new Set([
  // a class's constructor is reached through __createShared__ and
  // __createIsolated__, never as a member function
  'constructor',
  'caller',
  'callee',
  'arguments',
  'apply',
  'bind',
  'call',
  'toString',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'valueOf',
  'toLocaleString',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__'
])

/**
 * The sender the agent uses for its own housekeeping calls (deleting the
 * isolated instances of a departed connection). A Symbol: no message from
 * the wire can carry it, so it can never be claimed remotely.
 *
 * @private
 */
VrpcAdapter.LOCAL_SENDER = Symbol('vrpc.local-sender')

module.exports = VrpcAdapter
