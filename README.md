[![NPM](https://img.shields.io/npm/v/@hernas/homebridge-salus-sq610)](https://npmjs.org/package/@hernas/homebridge-salus-sq610)
[![verified-by-homebridge](https://badgen.net/badge/homebridge/verified/purple)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)

# homebridge-salus-sq610
Salus plugin for [HomeBridge](https://github.com/nfarina/homebridge) using a the Salus UG600 universal gateway on the local network to expose Salus Thermostats to Apple's HomeKit.

**Supported devices:**
* SQ610
* SQ610RF
* VS20WRF
* VS10WRF

![HomeKit Screenshot](.github/statics/homekit-1.png)

## Things to know
* Heating or cooling is selected by the thermostat system (for example by shorting S1 & S2 pins on the board). Apple Home can only switch a thermostat off and back on.
* "Off" is the standby mode of the thermostat, it only keeps the frost protection temperature of 5 °C. **Scenes, automations and Siri ("turn off the heating") can switch thermostats off as well.** When it is switched on again, it returns to its schedule. A permanent hold is restored with its temperature.
* Gateways on newer firmware (late 2025 onwards) use a different encryption, which the plugin detects automatically. Use the real `eu_id` printed on the bottom side of the gateway if possible, the new encryption requires it. `0000000000000000` works as long as the gateway accepts the original encryption, for example a UGE600 with software `021800260717`.
* Thermostats that are offline are shown as "No Response". A thermostat is only removed if it is missing in 10 updates in a row.
* A temperature set in Apple Home is valid until the next switching point of the schedule, unless the thermostat is in permanent hold. It can't be changed while the thermostat is in standby.
* Requires Node.js 22.20, 24 or 26 and Homebridge 2.4 or newer.

## Getting started

### Sample configuration
```
{
  "platform": "SalusSQ610HomebridgePlugin",
  "ip_address": "<UGW ip address like 192.168.0.100>",
  "eu_id": "<Either 0000000000000000 or provide real euid from the bottom side of UGW>",
  "refreshTime": 30
}
```

### Matter

The thermostats are also available with Matter if it is enabled for the bridge of this plugin in the Homebridge settings. Pair the bridge with the code Homebridge shows for it.

* The humidity is shown as a sensor of its own with the name of the thermostat.
* With HomeKit and Matter enabled, every thermostat appears twice. Disable HomeKit (HAP) for the bridge once Matter works for you.
* Matter thermostats are new devices for Apple Home, rooms, scenes and automations have to be set up again.
* Changes that are not possible, like selecting cooling while the system is heating, jump back without an error message.

### Legal
* Licensed under [MIT](LICENSE)
* This is not an official plug-in and is not affiliated with Salus in any way
