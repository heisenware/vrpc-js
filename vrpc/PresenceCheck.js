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
 * request the connection sends confirms it, and the agent probes those
 * that stay silent. One that confirms nothing within the window is treated
 * as if its will had arrived - but only one that has answered a probe
 * before. A connection that never did (an older client, a broker that
 * refuses the answer) cannot show that it is there, and is kept, as always.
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
    // connection id -> { clientId }: the connections that answered a probe
    this._answering = new Map()
    // the connections that have yet to show themselves in the open window
    this._unconfirmed = new Set()
    this._timers = []
    // the connections the agent has had to the broker
    this._connections = 0
  }

  /**
   * The agent watches a connection from now on: a probe tells whether it
   * answers probes.
   */
  watch (connectionId) {
    if (this._window > 0) this._probe(connectionId)
  }

  /**
   * A request of a watched connection arrived: it is there. A probe's
   * answer also tells that it answers probes, and whom it belongs to.
   */
  heard (connectionId, { present = false, clientId } = {}) {
    this._unconfirmed.delete(connectionId)
    if (present) this._answering.set(connectionId, { clientId })
  }

  /** The connection is gone: nothing more to check. */
  forget (connectionId) {
    this._unconfirmed.delete(connectionId)
    this._answering.delete(connectionId)
  }

  /**
   * The agent serves on a new connection. After its first, every connection
   * it watches has the window to show that it is there.
   *
   * @param {Iterable.<String>} watched the connection ids the agent watches
   */
  connected (watched) {
    this._connections += 1
    if (this._connections === 1 || !(this._window > 0)) return
    this._clearTimers()
    this._unconfirmed = new Set(watched)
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
      // one that never answered a probe cannot show it is there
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
