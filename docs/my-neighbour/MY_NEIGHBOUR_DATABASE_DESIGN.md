# My Neighbour: database design

All changes are additive: new optional fields, two new collections, and one index swap.

## `accountidentities`: new optional `neighbour` sub-document

| Field | Meaning |
| --- | --- |
| `display_name` | The name people see. It starts as the customer's name, or else the delivery worker's, host's or kitchen owner's name. |
| `name_search` | A lower-case copy without accents, used for search. |
| `username` | Optional, unique (`neighbour_username_unique`, partial). Up to 20 of `a-z 0-9 _ .`. |
| `handle` | A random public code (`n` + 10 chars), unique (`neighbour_handle_unique`, partial). |
| `discoverable`, `show_online` | Privacy switches (default on). |
| `last_seen_at` | For "online" (updated at most every 30 s). |
| `restricted_until` | Set by an admin after a report: no new messages until then. |

Index: `neighbour.name_search`. Profiles are created lazily: on first use, at start-up (up to 5000), and during search (up to 200 at a time, at most every 5 s).

## `chatconversations`: direct chats

New optional fields:

- `category` (`'direct'`)
- `participant_key` (the two identity ids, sorted, joined with `:`)
- `last_message_identity_id`
- `members[]`: `{ identity_id, unread_count, read_at, delivered_at, archived_at, typing_until }`

`customer_id` and `vendor_id` are now required only when `category` isn't `'direct'`.

Indexes:

| Index | Change |
| --- | --- |
| `one_kitchen_chat_per_pair_or_request` | Replaces `one_chat_per_pair_or_request`: the same keys `{ customer_id, vendor_id, special_delivery_request_id }`, unique, now with `partialFilterExpression: { customer_id: { $type: 'objectId' } }`. Customer–kitchen chats are exactly as unique as before. |
| `one_direct_chat_per_pair` | `{ participant_key }`, unique, partial. Opening uses an atomic upsert on it, so two people opening the same chat at once get one chat. |
| `{ 'members.identity_id': 1, last_message_at: -1 }` | New, for the inbox. |

## `chatmessages`

New optional fields:

- `author_identity_id`
- `attachment_name`, `attachment_type`, `attachment_size`

Enum values added:

- `kind`: `'file'`
- `author_role`: `'member'`

Direct-chat attachments are `attachment_url: 'private:<file>'`.

## New collections

| Collection | Fields | Indexes |
| --- | --- | --- |
| `neighbourblocks` | `{ blocker_identity_id, blocked_identity_id }` | unique on the pair, plus `blocked_identity_id` |
| `neighbourreports` | reporter and reported identities, optional conversation/message, `reason`, `details`, name copies, `message_snapshot` (the one reported message), `status`, `action`, `restricted_until`, `admin_note`, `resolved_by/at` | `{ status, created_at }`, `{ reported_identity_id, created_at }` |

`adminactionlogs.target_type` gains `'neighbour_report'`.

## PostgreSQL mirror

Chats, identities, blocks and reports are not in the mirror (`postgres/schema.sql` has no chat tables), so the mirror needs no change.

## Account erasure

When a customer erases their account, their identity's My Neighbour `display_name`, `name_search` and `username` are removed. Their direct messages stay, so the other person's history is kept; if the identity is deleted too, they show as "Deleted account".
