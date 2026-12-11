# Publishing checklist

The plugin is published as a standalone plugin listing. Releases go live at once, with no review queue, so check
everything first. Adapted from Webhook Actions' checklist ([akiersky/Pebble-VoiceHook](https://github.com/akiersky/Pebble-VoiceHook), MIT)
and Pebble's [Publishing Plugins](https://developer.repebble.com/guides/plugins/publishing-plugins/) guide.

## Before the first release

- [ ] Check that plugin publishing is open to you. Plugins are a preview, and outside trackers report that publishing
      them is limited to invited developers. The official guide doesn't say so. Find out with one `pebble publish` or
      by asking on the Pebble forum. Sideloading works for everyone either way.
- [ ] Public source repository, used as the listing's source code URL.
- [ ] License: MIT (`LICENSE`), with the Webhook Actions attribution in `README.md`.
- [ ] `version` in `package.json` is `major.minor.0` (`1.0.0` for the first release). Each release needs a new version.
- [ ] `author` and the display name (`Vikunja`) are right in `package.json`. The name must not contain "Pebble".
- [ ] `usesPermissions` declares no `Internet` domains (the host is the user's own), and every permission has a `reason`.
- [ ] `PRIVACY.md` matches what the plugin does.
- [ ] `npm test` passes.
- [ ] `pebble clean && pebble build`, and the pbw has a `plugin` block and no watch binary. If the pbw is empty,
      package with `pack-plugin-pbw.py` (see `README.md`).
- [ ] Sideload the build and test on a real phone and ring:
  - settings page: save address and token, allow the host, Test connection, untick and retick a project;
  - a spoken reminder with a due time and lead time, a list item for a named project, an item for an unknown list;
  - Vikunja unreachable (VPN off): the reminder is pending, then sent with **Send now**;
  - a revoked token and a deleted project: the entry lands in "not added", Retry and Discard work;
  - an `http://` address shows the warning.
- [ ] `pebble login` (opens a browser).

## Publish

```sh
pebble build
pebble publish    # first run creates the listing: name, description, plugin category
```

- Plugins have no screenshots. Pass `--icon-small` and `--icon-large` (render `src/icon.svg` to PNG), or leave them
  out to have the store generate a line icon from the description.
- `--is-published` has no effect. Every release goes live as soon as it is uploaded.
- Publish to Core's Developer Dashboard, never Rebble's dev portal. Apps uploaded there don't show up in the Pebble
  app's default store.
- Or use the Developer Dashboard: **New Plugin**, upload the pbw, enter name and
  description, add icons, **Submit App**. Later releases: open the plugin and click **New Release**.

## After publishing

- Install it from the store and repeat the checks above.
- Keep the UUID in `package.json` forever: it ties future releases to the listing.
- Add the store link to `README.md`.

## Published

- (none yet)
