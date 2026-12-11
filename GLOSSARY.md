# Pebble Vikunja

A Pebble plugin that turns requests spoken to the Index 01 ring into tasks in a self-hosted Vikunja.

## Language

**Index reminder**:
A request from Index to record a reminder or a list item, with a title and optionally a due time, lead time and offered project.
_Avoid_: Reminder (alone), capture

**Task alert**:
A Vikunja notification attached to a task, firing at or before its due date.
_Avoid_: Reminder (alone), notification

**Offered project**:
A Vikunja project that Index can name as a list to add items to. Every project is offered unless the user has excluded it.
_Avoid_: Destination, list

**Pending reminder**:
An Index reminder kept on the phone because Vikunja could not be reached, waiting to become a task.
_Avoid_: Queued task, offline task

**Default project**:
The project set as default in the user's Vikunja account, which receives Index reminders that name no project, whether or not it is offered.
_Avoid_: Inbox, fallback project

**Not-added reminder**:
An Index reminder that could not become a task (no API token, token rejected, project gone, no default project, or saved for a previous address), kept on the phone until the user retries or discards it. Listed under "Not added" in the settings page.
_Avoid_: Failed reminder, rejected reminder

**Reminder outbox**:
Everything the plugin keeps about Index reminders that are not yet tasks, the pending reminders and the not-added reminders, and the rules for sending them: oldest first, never twice, never to another address.
_Avoid_: Queue, retry list
