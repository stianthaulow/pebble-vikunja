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
