'use strict'

/**
 * Whether the connections an agent watches are still there after the agent
 * itself was away from the broker (docs/spec/protocol.md, section 8.3).
 *
 * An agent learns that a connection went from its will alone, a single
 * message nobody keeps: a will that goes out while the agent is
 * disconnected is lost, and after a broker restart there may be none at
 * all. So after every connection but its first the agent gives each
 * connection it watches a window to show that it is still there. Any
 * request the connection sends confirms it, and so does its presence
 * `online`, a client's answer to a probe; the agent probes those that stay
 * silent. One that confirms nothing within the window is treated as if its
 * will had arrived - but only one known to answer probes: its requests say
 * so, naming its clientId. A connection that never said so (an older
 * client, a client in another language) cannot show that it is there, and
 * is kept, as always, and so is one whose presence the broker does not let
 * the agent hear. Nothing is probed while the agent stays connected.
 *
 * The window runs only while the agent is connected: an agent that cannot
 * hear judges nothing. Its next connection opens a new window.
 *
 * @private
 */
class PresenceCheck {
  /**
   * @param {Object} options
   * @param {Number} options.window milliseconds a watched connection has,
   * after the agent connected anew, to show that it is there; 0 checks
   * nothing (and probes nothing)
   * @param {Function} options.probe `(connectionId) => void`, asks the
   * connection to answer
   * @param {Function} options.gone `(connectionId, { clientId }) => void`,
   * treats the connection as gone, as its will would
   * @param {Object} options.log
   */
  constructor ({ window, probe, gone, log }) {
    this._window = window
    this._probe = probe
    this._gone = gone
    this._log = log
    // connection id -> { clientId }: the connections that answer probes
    this._answering = new Map()
    // the connections that have yet to show themselves in the open window
    this._unconfirmed = new Set()
    this._timers = []
    // the connections the agent has had to the broker
    this._connections = 0
  }

  /**
   * A watched connection showed itself - a request, or its answer to a
   * probe: it is there. One that answers probes says so and names whom it
   * belongs to (`clientId`, the client's own word in its requests and its
   * answers); a connection that never does is never judged.
   */
  heard (connectionId, { clientId } = {}) {
    this._unconfirmed.delete(connectionId)
    if (typeof clientId === 'string' && clientId !== '') {
      this._answering.set(connectionId, { clientId })
    }
  }

  /** The connection is gone: nothing more to check. */
  forget (connectionId) {
    this._unconfirmed.delete(connectionId)
    this._answering.delete(connectionId)
  }

  /**
   * The agent serves on a new connection. After its first, every connection
   * it watches that answers probes has the window to show that it is
   * there; the others are neither probed nor judged.
   *
   * @param {Iterable.<String>} watched the connection ids the agent watches
   * and whose presence it hears on this connection: one whose answer cannot
   * arrive is not judged
   */
  connected (watched) {
    this._connections += 1
    if (this._connections === 1 || !(this._window > 0)) return
    this._clearTimers()
    this._unconfirmed = new Set(
      Array.from(watched).filter(connectionId => this._answering.has(connectionId))
    )
    if (this._unconfirmed.size === 0) return
    this._log.info(
      `Checking the presence of ${this._unconfirmed.size} connection(s) within ${this._window} ms`
    )
    // three probes: at once, after a third and after two thirds
    this._probeUnconfirmed()
    this._after(this._window / 3, () => this._probeUnconfirmed())
    this._after((2 * this._window) / 3, () => this._probeUnconfirmed())
    this._after(this._window, () => this._judge())
  }

  /** The agent lost its connection: what it cannot hear it does not judge. */
  disconnected () {
    this._clearTimers()
  }

  /** The agent ends. */
  stop () {
    this._clearTimers()
    this._unconfirmed.clear()
  }

  _probeUnconfirmed () {
    for (const connectionId of this._unconfirmed) this._probe(connectionId)
  }

  _judge () {
    this._timers = []
    const silent = Array.from(this._unconfirmed)
    this._unconfirmed.clear()
    for (const connectionId of silent) {
      // a will or a forget may have come meanwhile
      const answering = this._answering.get(connectionId)
      if (!answering) continue
      this._log.info(
        `Connection ${connectionId} did not show itself within ${this._window} ms: it is gone`
      )
      this._gone(connectionId, { clientId: answering.clientId })
    }
  }

  _after (ms, fn) {
    const timer = setTimeout(fn, ms)
    // a window never keeps a process alive on its own
    if (timer && typeof timer.unref === 'function') timer.unref()
    this._timers.push(timer)
  }

  _clearTimers () {
    for (const timer of this._timers) clearTimeout(timer)
    this._timers = []
  }
}

module.exports = PresenceCheck
