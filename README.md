# Vikunja for Pebble Index 01

A Pebble plugin that makes a self-hosted [Vikunja](https://vikunja.io) the Reminders and Lists destination for the
Index 01 ring. Say "remind me to call the dentist tomorrow at nine" and you get a Vikunja task with that title and
due date in your default project. Say "add milk to my shopping list" and it goes into your Shopping project.

It has no server of its own: reminders go straight from your phone to your Vikunja.

## Requirements

- A self-hosted Vikunja that your phone can reach (directly, or over your VPN).
- A Vikunja API token with exactly these permissions:
  - `projects` → `read_all`
  - `tasks` → `create`
  - `tasks` → `read_all`
  - `other` → `user`
- A default project set in your Vikunja account (Settings → General). Reminders that don't name a list go there.
- The Pebble app with plugins turned on (Settings → Plugins).

## Set up

1. Install the plugin from the Pebble app store, or sideload it (see [Develop](#develop)).
2. In Vikunja, open **Settings → API tokens** and create a token with the four permissions above.
3. Open the plugin's settings in the Pebble app. Enter your Vikunja address (any link from the web app works) and
   paste the token. Tap **Save**.
4. Allow the plugin to connect to your Vikunja host when the Pebble app asks, or from the settings page's title bar.
   The page shows "Token saved, signed in as <username>" when it works.
5. In the Pebble app, open **Index → Index Agent → Reminders / Lists → Saves to** and choose **Vikunja**.

## How Index reminders map to Vikunja

| Index reminder | Vikunja task |
|---|---|
| Title | Task title, stored as said. Vikunja's quick-add syntax is not applied. |
| No list named ("remind me to …") | Your default project, whether or not it is offered. |
| A list named ("add … to my shopping list") | The offered project whose name matches. If none matches, the default project. |
| Due time | Due date. |
| Due time with a lead time ("… and remind me an hour before") | Due date, plus a task alert that long before it. |
| Due time without a lead time | Due date, plus a task alert at the due time. |

Every non-archived project is offered as a list unless you untick it in the settings. New projects are offered
automatically. Nested projects are named "Parent / Child".

## Pending reminders and the "not added" list

If Vikunja can't be reached or doesn't answer in time, the reminder is kept on the phone as a pending reminder.
"In time" is 8 seconds where the Pebble app gives plugins timers. The Android app doesn't, so there only the app's
own limit on each call applies. The plugin only runs when the Pebble app calls it, so pending reminders are sent the next time you make a
reminder, the Pebble app reads your lists, or you open the settings page. The settings page shows how many are
waiting and has a **Send now** button.

A reminder that fails for good, such as one for a deleted project or with a rejected token, goes to the "not
added" list on the settings page with the reason. Retry or discard each one there. Saving a new token retries the
whole list. Changing to a different server moves the old server's pending reminders to the list.

## Privacy

The token is kept in the Pebble app's encrypted plugin storage and is only sent to the server it was saved for.
See [PRIVACY.md](PRIVACY.md), which also covers how the Pebble app processes your voice before the plugin is called.

## Develop

```sh
npm test                    # unit tests (node --test, with mocked Pebble and fetch)
pebble build                # writes build/<name>.pbw; needs Pebble SDK 4.44+ and pebble-tool 5.1.0+
pebble install --phone <ip> # sideload onto your phone's Pebble app
```

If `pebble build` produces an empty pbw, package it with `pack-plugin-pbw.py` from
[coredevices/pebble-apps](https://github.com/coredevices/pebble-apps) (`scripts/pack-plugin-pbw.py`):

```sh
python3 path/to/pack-plugin-pbw.py .
```

`src/plugin/index.js` is the plugin, `src/config.html` the settings page, `src/icon.svg` the icon. Terms used in
the code and the UI are in [GLOSSARY.md](GLOSSARY.md). To publish, follow [PUBLISHING.md](PUBLISHING.md).

## License

[MIT](LICENSE). Address validation, the origin rule for the token, the permission checks, parts of the settings
page and the privacy and publishing documents are adapted from Webhook Actions
([akiersky/Pebble-VoiceHook](https://github.com/akiersky/Pebble-VoiceHook)), MIT, Copyright (c) 2026 akiersky.
The plugin only calls Vikunja's HTTP API and contains no Vikunja code.
