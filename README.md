# @mulator/agent-device

[Mulator](https://mulator.dev)'s cloud iOS Simulators and Android emulators as an [agent-device](https://agent-device.dev) provider. You connect once, and `install`, `open`, `snapshot`, `press`, `fill`, `screenshot`, `logs` and the other device commands run on a Mulator phone, from any machine, in CI or from a cloud agent. Mulator bills phones per minute from prepaid credit.

Mulator makes and maintains the plugin. For questions and bugs, open an [issue](https://github.com/mulator-dot-dev/agent-device-plugin/issues) or write to support@mulator.dev.

## Install

It is built for and tested with agent-device 0.22.10, whose plugins use its plugin API 3. You also need Node 22.12 or later and a Mulator account.

```bash
agent-device plugins add @mulator/agent-device
```

After you add or update the plugin, close open sessions and run `agent-device daemon stop`; the next device command loads it.

## Connect with your Mulator key

```bash
export MULATOR_API_KEY=mul_...          # an API key from https://mulator.dev/account
export AGENT_DEVICE_SESSION=my-agent
agent-device connect mulator                      # an iPhone
agent-device connect mulator --platform android   # an Android phone
```

`connect` checks the key against Mulator without starting a phone. The phone starts on the first device command, such as `install` or `open`, and stops when you disconnect, or at Mulator's limits for it: 4 hours or 10 idle minutes. A phone Mulator ended ends its agent-device session at the lease's next heartbeat. When the daemon stops, it stops every phone it started and names any it could not stop.

The daemon reads `MULATOR_API_KEY` when it starts, so after you change it, run `agent-device daemon stop`. `MULATOR_API_URL` points the plugin at another Mulator address than `https://api.mulator.dev`: an https address, or plain http only to this machine, for testing. Without a key, the plugin stays inactive and `connect mulator` says which variable to set.

| Phone | Flags |
| --- | --- |
| iPhone 17 Pro, iOS 27.2 Simulator (default) | none, `--platform ios` or `--device iphone` |
| Android 14 emulator | `--platform android` |

`--device` also takes the model's name. `--provider-os-version` takes `27` or `27.2` on an iPhone and `14` on Android. Every other provider flag, such as `--provider-app`, is refused with the flag's name.

## Connect through DeviceRouter

DeviceRouter is Callstack's broker for cloud devices. Mulator is not one of its vendors yet; once it is, DeviceRouter books the phone with Mulator and hands agent-device a token for that one phone:

```bash
agent-device connect cloud --platform ios --vendor mulator
```

You need no Mulator key on your machine for this. The plugin takes everything from the booking: it sends that phone's token only to `https://api.mulator.dev`, never starts or stops a phone, and stops sending when the booking ends. `install` uploads the app to the storage link Mulator answers with, which carries no token. `disconnect` lets go of the phone, and DeviceRouter ends it.

## Install and run an app

An iPhone takes an app built for the Simulator: a `.app` from `xcodebuild -sdk iphonesimulator`, a `.zip` or `.tar.gz` of one (an EAS simulator build), or an `.ipa`. An Android phone takes an `.apk`, an `.aab` or a `.zip` holding one. Uploads are up to 2 GiB.

```bash
agent-device install com.example.app ./build/Build/Products/Debug-iphonesimulator/MyApp.app
agent-device open com.example.app
agent-device logs start
agent-device snapshot -i
agent-device fill 'id="email"' 'me@example.com'
agent-device press 'label="Sign In"'
agent-device screenshot screen.png
agent-device logs read
agent-device disconnect
```

`install` uploads the app to Mulator's storage and installs it on the phone, and answers the bundle id or package name.

## What a Mulator phone supports

With agent-device 0.22.10, on both iOS and Android:

- **Screen and input:** `snapshot` (the elements Mulator reads on the screen), `screenshot` (one pixel per point, or per dp on Android; `--normalize-status-bar` works), `press` and `click` (with `--double-tap`), `longpress`, `fill`, `focus`, `type`, `scroll`, `back`, `home`, `orientation portrait|landscape-left|landscape-right`.
- **Apps:** `install`, `reinstall` (removes the old app and its data first), `uninstall`, `open` (an app, with `--launch-args`, or a URL), `close`, `trigger-app-event`, `push <bundle id> <payload>`.
- **Logs:** `logs start`, `read`, `path`, `mark`, `clear` and `stop`. The plugin reads the app's log lines every 3 seconds.
- **Settings:** `settings appearance light|dark`, `settings location set <lat> <lon>`, `settings location on|off --app <id>`, `settings permission grant|deny|reset <permission> --app <id>`, `settings text-size <size>` and `settings timezone <zone|reset>`.

Some commands work differently or are refused:

- `fill` finds the field at the point, then replaces its text at once, so `fill --delay-ms` is refused; `focus` the field and `type --delay-ms` to type one character at a time. If the screen changes between finding the field and filling it (an app still settling after its launch), `fill` finds the field again and tries again, for about 3 seconds.
- `close` ends the agent-device session, and with it the phone; the next device command starts a new phone.
- `scroll` takes no amount, `--pixels` or `--duration-ms`. `screenshot --pixel-density` is refused.
- `orientation portrait-upside-down` and `orientation auto`, `settings locale`, the clipboard, `apps`, app state, `alert`, `keyboard`, `record`, gestures beyond scroll, network inspection, port reverse, reading a setting, and the settings not listed above are refused. Each refusal says why, so you never get a false success.
- Permissions differ by platform: an iPhone takes `calendar`, `camera`, `contacts`, `contacts-limited`, `location`, `location-always`, `media-library`, `microphone`, `motion`, `photos` (in full), `reminders` and `siri`; Android takes `calendar`, `camera`, `contacts`, `location`, `microphone`, `motion`, `notifications` and `photos`.

## Options

A JavaScript host that loads the plugin itself, or `plugins["@mulator/agent-device"].options` in agent-device's `config.json`, can pass:

| Option | Meaning |
| --- | --- |
| `apiKey` | Used instead of `MULATOR_API_KEY` |
| `baseUrl` | Used instead of `MULATOR_API_URL` |

A DeviceRouter connection ignores both.

## How it is built

agent-device's provider plugins bundle parts of agent-device that are not published on their own. This package is built the same way Callstack builds `@agent-device/revyl`: inside agent-device's repository, at the release in [`AGENT_DEVICE_VERSION`](AGENT_DEVICE_VERSION).

```bash
scripts/build.sh
```

It clones that release, runs the unit tests, the type check and the linter, builds, and runs Callstack's package check against the published agent-device of the same release: an isolated install, then `connect` to a stand-in Mulator. It needs git, Node 22.12 or later, and npm.

## License

MIT. The published package bundles parts of agent-device (MIT, Callstack), pngjs (MIT) and jpeg-js (BSD-3-Clause); their notices are in [LICENSE](LICENSE).
