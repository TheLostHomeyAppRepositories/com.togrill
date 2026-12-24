'use strict';

const Homey = require('homey');
const { isWt03 } = require('../../lib/typhur-protocol');

class TyphurDriver extends Homey.Driver {

  async onPairListDevices() {
    const ads = await this.homey.ble.discover([], 10000);
    const typhur = ads.filter(ad => /^(Typhur|TM-)/i.test(ad.localName || ''));
    for (const ad of typhur) {
      this.log(`Seen: name=${ad.localName} type=${ad.manufacturerData?.[0]} rssi=${ad.rssi}`);
    }
    const found = typhur.filter(ad => isWt03(ad.localName, ad.manufacturerData));
    this.log(`Scan: ${ads.length} device(s), ${typhur.length} Typhur, ${found.length} Sync Dual`);
    return found.map(ad => ({
      name:  'Typhur Sync Dual',
      data:  { id: ad.uuid },
      store: { peripheralUuid: ad.uuid },
    }));
  }

}

module.exports = TyphurDriver;
