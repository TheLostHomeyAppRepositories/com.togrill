'use strict';

const Homey = require('homey');

class YabbaApp extends Homey.App {

  async onInit() {
    this.log('YABBA started');
    this.log(`Platform: ${this.homey.platform}`);
    this.log(`Homey:    ${this.homey.version}`);
  }

  async onUninit() {
    this.log('YABBA stopped');
  }

}

module.exports = YabbaApp;
