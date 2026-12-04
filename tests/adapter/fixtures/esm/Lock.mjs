// an ES module whose default export is its class
export default class Lock {
  /**
   * Fills the lock chamber
   * @returns {boolean} whether it is full
   */
  fill () {
    return true
  }

  /** @private */
  drain () {
    return false
  }
}
