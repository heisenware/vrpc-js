'use strict'

// a class in a CommonJS file, registered from an ES module beside it
class Sluice {
  /**
   * Opens the sluice
   * @param {number} percent - how far, 0 to 100
   * @returns {number} how far it is open
   */
  open (percent) {
    return percent
  }

  /** @private */
  flush () {
    return 'flushed'
  }
}

module.exports = Sluice
