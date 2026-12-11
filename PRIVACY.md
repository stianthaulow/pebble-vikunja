# Privacy

The Vikunja plugin sends your Index reminders to the Vikunja server you set up, and nowhere else.

- **Where data goes:** only to the Vikunja address you enter in the settings. The plugin has no server of its own,
  no accounts, no analytics and no tracking. The developer receives nothing.
- **What is sent to Vikunja:** each reminder's title, its due time and task alert if it has one, and the project
  it goes to. To show your projects and check the connection, the plugin also reads your Vikunja user name, your
  default project, your projects and, after a timed-out request, recent tasks in the target project (to avoid
  creating a task twice).
- **What is stored on your phone:**
  - Your API token, in the Pebble app's encrypted plugin storage (`Pebble.secureStorage`). It is never shown again
    after you save it, and it is only sent to the server it was saved for: if you change the address to a different
    server, the saved token is deleted.
  - Your Vikunja address and the projects you chose not to offer.
  - Pending reminders (made while Vikunja could not be reached) and the "not added" list, until they are sent,
    retried or discarded.
- **Voice and the Index agent:** the plugin only receives the reminder the Index agent passes to it, never audio
  or the full transcript. What happens before that is up to the Pebble app and your settings there:
  - With the "Index agent" gesture and a signed-in Pebble account, the transcript goes to Pebble's cloud agent,
    which decides to create the reminder. The on-device model can also do this, without the cloud.
  - With "Cloud only" speech recognition, your audio is sent to Wispr Flow for transcription.
  - See Pebble's own privacy policy for those services.
- **Permissions:** the Pebble app asks you to allow the plugin to connect to your Vikunja host the first time it is
  used. You can withdraw that in the plugin's permissions.
- **Plain http:** if your Vikunja address uses `http://`, the settings page warns you, because your token and
  reminders then travel unencrypted. Prefer `https://`.
- **Logs:** the plugin may log the host name and request outcomes on your phone. It never logs your token.

This policy is adapted from Webhook Actions' privacy policy ([akiersky/Pebble-VoiceHook](https://github.com/akiersky/Pebble-VoiceHook), MIT).
